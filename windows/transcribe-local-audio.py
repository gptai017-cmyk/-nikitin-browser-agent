"""Transcribe the locally queued mono PCM WAV and publish only a state enum."""
import importlib
import json
import os
from pathlib import Path
import stat
import tempfile
import time
import wave


BASE = Path(os.environ["LOCALAPPDATA"]) / "NikitinAgent"
STATE = BASE / "chat-readiness-state"
ROOT = BASE / "chat-diagnostics" / "audio"
MODEL = ROOT.parent / "audio-model"


def safe_path(path):
    for entry in (path, *path.parents):
        try:
            attributes = entry.lstat().st_file_attributes
        except FileNotFoundError:
            continue
        if attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("Reparse point in audio path")
    return path


def require_running():
    if (STATE / "STOP").exists():
        raise InterruptedError


def publish(status):
    path = safe_path(STATE / "audio-status.json")
    temporary = path.with_suffix(".tmp")
    with safe_path(temporary).open("x", encoding="utf-8") as file:
        json.dump({"audio_status": status}, file)
    os.replace(temporary, path)


def timestamp(seconds):
    whole, milliseconds = divmod(round(seconds * 1000), 1000)
    minutes, second = divmod(whole, 60)
    hours, minute = divmod(minutes, 60)
    return f"{hours:02}:{minute:02}:{second:02},{milliseconds:03}"


def transcribe(source=None, output=None, check=require_running, commit=None):
    from faster_whisper import WhisperModel

    source = safe_path(source or ROOT / "input.wav")
    if not source.is_file() or source.stat().st_size > 20_000_000:
        raise ValueError("Input file missing or too large")
    with wave.open(str(source), "rb") as audio:
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 16000):
            raise ValueError("Expected 16 kHz mono PCM WAV")
        samples = audio.readframes(16_000 * 601)
        if not 0 < len(samples) <= 16_000 * 600 * 2:
            raise ValueError("Audio duration outside limit")
    import numpy as np

    check()
    model = WhisperModel(str(safe_path(MODEL)), device="cpu", compute_type="int8",
                         cpu_threads=2, num_workers=1, local_files_only=True)
    check()
    segments, _ = model.transcribe(np.frombuffer(samples, dtype="<i2").astype("float32") / 32768,
                                   language="ru", beam_size=3)
    texts, captions = [], []
    for index, segment in enumerate(segments, 1):
        check()
        text = segment.text.strip()
        texts.append(text)
        captions.append(f"{index}\n{timestamp(segment.start)} --> {timestamp(segment.end)}\n{text}\n")
    output = safe_path(output or ROOT / "result")
    check()
    if output.exists():
        raise FileExistsError("Previous result still exists")
    with tempfile.TemporaryDirectory(dir=output.parent) as staging:
        payload = Path(staging) / "result"
        payload.mkdir()
        (payload / "transcript.txt").write_text("\n".join(texts) + "\n", encoding="utf-8")
        (payload / "transcript.srt").write_text("\n".join(captions), encoding="utf-8")
        check()
        if commit is None:
            payload.rename(output)
        else:
            commit(payload, output)



def main():
    require_running()
    with importlib.import_module("audio-queue").worker_lock():
        publish("running")
        wall, cpu = time.perf_counter(), time.process_time()
        try:
            transcribe()
        except InterruptedError:
            publish("stopped")
            return 1
        except Exception:
            publish("failed")
            return 1
        publish("completed")
        print(f"wall_seconds={time.perf_counter()-wall:.2f} cpu_seconds={time.process_time()-cpu:.2f}")
        return 0


if __name__ == "__main__":
    raise SystemExit(main())

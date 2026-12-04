"""Local audio queue. GitHub has read-only access to the state enum."""
import argparse
from contextlib import contextmanager, closing
import hashlib
import importlib
import msvcrt
from pathlib import Path
import re
import sqlite3
import time
import uuid

audio = importlib.import_module("transcribe-local-audio")
ROOT = audio.ROOT / "queue"
DATABASE = audio.STATE / "audio-queue.sqlite"
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.wav\Z", re.ASCII)


@contextmanager
def worker_lock():
    # Windows releases the byte-range lock even when the process is killed.
    with audio.safe_path(audio.STATE / "audio-worker.lock").open("a+b") as lock:
        lock.seek(0)
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        try:
            yield
        finally:
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)


def connect():
    db = sqlite3.connect(audio.safe_path(DATABASE), timeout=10)
    db.execute("""CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled'))
    )""")
    db.executescript("""
        CREATE TABLE IF NOT EXISTS job_audit (
            job_id TEXT NOT NULL, status TEXT NOT NULL, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TRIGGER IF NOT EXISTS audit_enqueue AFTER INSERT ON jobs
        BEGIN INSERT INTO job_audit(job_id,status) VALUES (NEW.id,NEW.status); END;
        CREATE TRIGGER IF NOT EXISTS audit_transition AFTER UPDATE OF status ON jobs
        WHEN OLD.status <> NEW.status
        BEGIN INSERT INTO job_audit(job_id,status) VALUES (NEW.id,NEW.status); END;
    """)
    return db


def enqueue(db, name):
    if not NAME.fullmatch(name):
        raise ValueError("Expected a WAV basename inside inbox")
    audio.require_running()
    source = audio.safe_path(ROOT / "inbox" / name)
    if not source.is_file():
        raise ValueError("Input must be a regular file")
    with source.open("rb") as file:
        data = file.read(20_000_001)
    if not 0 < len(data) <= 20_000_000:
        raise ValueError("Input size outside limit")
    digest = hashlib.sha256(data).hexdigest()
    with db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT id FROM jobs WHERE digest = ?", (digest,)).fetchone()
        if row:
            return row[0]
        job_id = uuid.uuid4().hex
        job = ROOT / job_id
        job.mkdir()
        (job / "input.wav").write_bytes(data)
        db.execute("INSERT INTO jobs VALUES (?, ?, 'queued')", (job_id, digest))
    return job_id


class Cancelled(Exception):
    pass


def run(db, selected=None):
    with worker_lock():
        with db:
            running = db.execute("SELECT id FROM jobs WHERE status = 'running'").fetchall()
            for (job_id,) in running:
                if selected is not None and job_id != selected:
                    continue
                result = audio.safe_path(ROOT / job_id / "result")
                db.execute("UPDATE jobs SET status = ? WHERE id = ?",
                           ("completed" if result.is_dir() else "queued", job_id))
        while True:
            audio.require_running()
            with db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("""SELECT id FROM jobs WHERE status = 'queued'
                    AND (? IS NULL OR id = ?) ORDER BY rowid LIMIT 1""", (selected, selected)).fetchone()
                if not row:
                    return
                job_id = row[0]
                db.execute("UPDATE jobs SET status = 'running' WHERE id = ?", (job_id,))
            job = audio.safe_path(ROOT / job_id)

            deadline = time.monotonic() + 900

            def check():
                audio.require_running()
                if time.monotonic() >= deadline:
                    raise TimeoutError
                if db.execute("SELECT status FROM jobs WHERE id = ?", (job_id,)).fetchone()[0] == "cancelled":
                    raise Cancelled

            def commit(staging, output):
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    check()
                    if output.exists():
                        raise FileExistsError
                    staging.rename(output)
                    db.execute("UPDATE jobs SET status = 'completed' WHERE id = ?", (job_id,))

            started = time.perf_counter()
            try:
                check()
                audio.transcribe(job / "input.wav", job / "result", check, commit)
                print(f"{job_id} completed {time.perf_counter() - started:.2f}s", flush=True)
            except Cancelled:
                continue
            except InterruptedError:
                with db:
                    db.execute("UPDATE jobs SET status = 'queued' WHERE id = ? AND status = 'running'", (job_id,))
                return
            except Exception:
                if (job / "result").is_dir():
                    raise
                with db:
                    db.execute("UPDATE jobs SET status = 'failed' WHERE id = ? AND status = 'running'", (job_id,))
                print(f"{job_id} failed", flush=True)
            if selected is not None:
                return


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("enqueue").add_argument("wav")
    commands.add_parser("run").add_argument("--job")
    commands.add_parser("cancel").add_argument("id")
    commands.add_parser("status").add_argument("id")
    args = parser.parse_args()
    audio.safe_path(ROOT / "inbox").mkdir(parents=True, exist_ok=True)
    with closing(connect()) as db:
        if args.command == "enqueue":
            print(enqueue(db, args.wav))
        elif args.command == "run":
            try:
                if args.job is not None and not re.fullmatch(r"[a-f0-9]{32}", args.job):
                    parser.error("Invalid job ID")
                run(db, args.job)
            except InterruptedError:
                return
        elif not re.fullmatch(r"[a-f0-9]{32}", args.id):
            parser.error("Invalid job ID")
        elif args.command == "cancel":
            with db:
                db.execute("BEGIN IMMEDIATE")
                result = audio.safe_path(ROOT / args.id / "result")
                if result.is_dir():
                    db.execute("UPDATE jobs SET status = 'completed' WHERE id = ? AND status = 'running'", (args.id,))
                updated = db.execute("""UPDATE jobs SET status = 'cancelled'
                    WHERE id = ? AND status IN ('queued','running')""", (args.id,))
                print("cancelled" if updated.rowcount else "unchanged")
        else:
            row = db.execute("SELECT status FROM jobs WHERE id = ?", (args.id,)).fetchone()
            print(row[0] if row else "unavailable")


if __name__ == "__main__":
    main()

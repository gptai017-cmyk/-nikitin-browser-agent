"""Windows-only job-object supervisor for the existing single-job worker."""
import _winapi
import base64
from contextlib import closing
import hashlib
import sqlite3
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import re
import subprocess
import sys
import time


class BasicLimits(ctypes.Structure):
    _fields_ = [
        ("process_time", ctypes.c_longlong), ("job_time", ctypes.c_longlong),
        ("flags", wintypes.DWORD), ("min_ws", ctypes.c_size_t), ("max_ws", ctypes.c_size_t),
        ("active", wintypes.DWORD), ("affinity", ctypes.c_size_t),
        ("priority", wintypes.DWORD), ("scheduling", wintypes.DWORD),
    ]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [("basic", BasicLimits), ("io", ctypes.c_ulonglong * 6),
                ("memory_limits", ctypes.c_size_t * 4)]


kernel = ctypes.WinDLL("kernel32", use_last_error=True)
kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
kernel.CreateJobObjectW.restype = wintypes.HANDLE
kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
kernel.ResumeThread.argtypes = [wintypes.HANDLE]
kernel.ResumeThread.restype = wintypes.DWORD


def checked(success):
    if not success:
        raise ctypes.WinError(ctypes.get_last_error())


def supervise(argv, timeout, stop, start=None):
    job = kernel.CreateJobObjectW(None, None)
    checked(job)
    process = thread = None
    assigned = False
    try:
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        checked(kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
        deadline = time.monotonic() + timeout
        process, thread, _, _ = _winapi.CreateProcess(
            argv[0], subprocess.list2cmdline(argv), None, None, False,
            0x00000004 | subprocess.CREATE_NO_WINDOW, None, None, subprocess.STARTUPINFO(),
        )
        checked(kernel.AssignProcessToJobObject(job, process))
        assigned = True
        if stop():
            return 125
        if start is None:
            checked(kernel.ResumeThread(thread) != 0xFFFFFFFF)
        elif not start(thread):
            return 126
        while True:
            if stop():
                return 125
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return 124
            if _winapi.WaitForSingleObject(process, min(250, max(1, int(remaining * 1000)))) == 0:
                return _winapi.GetExitCodeProcess(process)
    finally:
        if process and not assigned:
            _winapi.TerminateProcess(process, 1)
        _winapi.CloseHandle(job)
        if thread:
            _winapi.CloseHandle(thread)
        if process:
            try:
                _winapi.WaitForSingleObject(process, 5000)
            finally:
                _winapi.CloseHandle(process)


def main():
    job_id, expected_state, controller, fingerprint, expires = sys.argv[1:]
    if not re.fullmatch(r"[a-f0-9]{32}", job_id):
        return 2
    state = Path(os.environ["LOCALAPPDATA"]) / "NikitinAgent/chat-readiness-state"
    if state.resolve() != Path(expected_state).resolve():
        return 2
    queue = Path(__file__).with_name("audio-queue.py")
    def start(thread):
        # Serialize the last authorization check and thread resume with local revocation.
        with closing(sqlite3.connect(state / "audio-run-policy.sqlite", timeout=5)) as registry, registry:
            registry.execute("BEGIN IMMEDIATE")
            row = registry.execute("""SELECT key FROM controllers JOIN allowed_jobs
                ON controllers.id = allowed_jobs.controller WHERE controllers.id = ? AND job = ?""",
                                   (controller, job_id)).fetchone()
            if not row:
                return False
            der = base64.b64decode("".join(row[0].splitlines()[1:-1]), validate=True)
            if hashlib.sha256(der).hexdigest() != fingerprint:
                return False
            with closing(sqlite3.connect((state / "audio-queue.sqlite").as_uri() + "?mode=ro", uri=True)) as queue_db:
                queued = queue_db.execute("SELECT status FROM jobs WHERE id = ?", (job_id,)).fetchone()
            if queued != ("queued",) or os.path.lexists(state / "STOP") or time.time_ns() // 1_000_000 >= int(expires):
                return False
            checked(kernel.ResumeThread(thread) != 0xFFFFFFFF)
            return True

    return supervise([sys.executable, str(queue), "run", "--job", job_id],
                     900, lambda: os.path.lexists(state / "STOP"))


if __name__ == "__main__":
    raise SystemExit(main())

import importlib
from pathlib import Path
import sys
import tempfile
import time
import unittest

supervisor = importlib.import_module("supervise-audio-run")


class JobObjectTests(unittest.TestCase):
    def test_timeout_terminates_process_tree(self):
        with tempfile.TemporaryDirectory() as root:
            ready = str(Path(root) / "ready")
            late = Path(root) / "late"
            grandchild = ("import pathlib,sys,time; pathlib.Path(sys.argv[1]).touch(); "
                          "time.sleep(2); pathlib.Path(sys.argv[2]).touch()")
            child = ("import subprocess,sys,time; "
                     "subprocess.Popen([sys.executable,'-c',*sys.argv[1:]]); time.sleep(20)")
            started = time.monotonic()
            result = supervisor.supervise([sys.executable, "-c", child, grandchild, ready, str(late)],
                                          1, lambda: False)
            self.assertEqual(result, 124)
            self.assertLess(time.monotonic() - started, 3)
            self.assertTrue(Path(ready).exists(), "grandchild must have started before the timeout")
            time.sleep(2)
            self.assertFalse(late.exists(), "grandchild must die before its delayed write")

    def test_denial_and_stop_prevent_thread_resume(self):
        with tempfile.TemporaryDirectory() as root:
            marker = Path(root) / "ran"
            command = [sys.executable, "-c", "import pathlib,sys; pathlib.Path(sys.argv[1]).touch()", str(marker)]
            self.assertEqual(supervisor.supervise(command, 3, lambda: True), 125)
            self.assertEqual(supervisor.supervise(command, 3, lambda: False, lambda thread: False), 126)
            self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()

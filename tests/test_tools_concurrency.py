"""Concurrent invocations of stateful tool scripts."""

from __future__ import annotations

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent


class ToolConcurrencyTest(unittest.TestCase):
    def test_ci_tool_concurrent_builds_do_not_lose_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            env = {
                **os.environ,
                "ALLCHAT_DATA_DIR": tmp,
                "ALLCHAT_COMMAND": "build main",
                "ALLCHAT_MESSAGE": "@ci build main",
            }
            processes = [
                subprocess.Popen(
                    [sys.executable, str(PROJECT_ROOT / "tools" / "ci_tool.py")],
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                for _ in range(8)
            ]
            results = [process.communicate(timeout=20) for process in processes]
            self.assertTrue(all(process.returncode == 0 for process in processes), results)
            state = json.loads((pathlib.Path(tmp) / "ci-state.json").read_text(encoding="utf-8"))
            self.assertEqual(state["nextBuild"], 490)
            self.assertEqual(sorted(build["id"] for build in state["builds"]), list(range(480, 490)))

    def test_files_tool_concurrent_writes_stay_independent(self):
        with tempfile.TemporaryDirectory() as tmp:
            processes = []
            for index in range(6):
                env = {
                    **os.environ,
                    "ALLCHAT_COMMAND": f"write --mkdir file{index}.txt",
                    "ALLCHAT_MESSAGE": f"@files write --mkdir file{index}.txt\ncontent-{index}",
                }
                processes.append(
                    subprocess.Popen(
                        [sys.executable, str(PROJECT_ROOT / "tools" / "files_tool.py")],
                        cwd=tmp,
                        env=env,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.PIPE,
                        text=True,
                    )
                )
            results = [process.communicate(timeout=20) for process in processes]
            self.assertTrue(all(process.returncode == 0 for process in processes), results)
            for index in range(6):
                self.assertEqual(
                    (pathlib.Path(tmp) / f"file{index}.txt").read_text(encoding="utf-8"),
                    f"content-{index}",
                )

    def test_ci_tool_handles_empty_or_partial_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_file = pathlib.Path(tmp) / "ci-state.json"
            for state in (
                {"builds": [], "deployments": [], "queue": []},
                {"nextBuild": 7, "builds": [], "deployments": [], "queue": []},
            ):
                state_file.write_text(json.dumps(state), encoding="utf-8")
                result = subprocess.run(
                    [sys.executable, str(PROJECT_ROOT / "tools" / "ci_tool.py")],
                    env={
                        **os.environ,
                        "ALLCHAT_DATA_DIR": tmp,
                        "ALLCHAT_COMMAND": "deploy staging",
                        "ALLCHAT_MESSAGE": "@ci deploy staging",
                    },
                    capture_output=True,
                    text=True,
                    timeout=10,
                )
                self.assertEqual(result.returncode, 1, result)
                self.assertIn("No build is available", result.stderr)
                self.assertNotIn("Traceback", result.stderr)


if __name__ == "__main__":
    unittest.main()

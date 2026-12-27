"""Tests for the confined filesystem tool participant."""

from __future__ import annotations

import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPT = PROJECT_ROOT / "tools" / "files_tool.py"


class FilesToolTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = pathlib.Path(self.tmp.name).resolve()
        self.outside = pathlib.Path(tempfile.mkdtemp()).resolve()
        (self.outside / "secret.txt").write_text("outside secret", encoding="utf-8")

    def tearDown(self):
        self.tmp.cleanup()
        import shutil

        shutil.rmtree(self.outside, ignore_errors=True)

    def run_tool(self, command: str, message: str | None = None, cwd: pathlib.Path | None = None):
        env = {
            **os.environ,
            "ALLCHAT_COMMAND": command,
            "ALLCHAT_MESSAGE": command if message is None else message,
        }
        return subprocess.run(
            [sys.executable, str(SCRIPT)],
            cwd=str(cwd or self.root),
            env=env,
            capture_output=True,
            text=True,
            timeout=10,
        )

    def test_help_and_pwd(self):
        result = self.run_tool("help")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Filesystem tool", result.stdout)
        self.assertIn(str(self.root), result.stdout)

        result = self.run_tool("pwd")
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout.strip(), str(self.root))

    def test_write_read_list_and_append(self):
        result = self.run_tool(
            "write --mkdir notes/a.txt",
            "@files write --mkdir notes/a.txt\n```\nhello\nworld\n```",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "notes/a.txt").read_text(), "hello\nworld")

        result = self.run_tool("read notes/a.txt")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("hello", result.stdout)
        self.assertIn("````text", result.stdout)

        result = self.run_tool("ls notes")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("a.txt", result.stdout)

        result = self.run_tool("append notes/a.txt", "@files append notes/a.txt\nmore")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "notes/a.txt").read_text(), "hello\nworld\nmore")

    def test_mkdir_stat_move_copy_remove(self):
        self.assertEqual(self.run_tool("mkdir -p src/deep").returncode, 0)
        (self.root / "src/deep/file.txt").write_text("data", encoding="utf-8")

        result = self.run_tool("stat src/deep/file.txt")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("type: file", result.stdout)
        self.assertIn("4 bytes", result.stdout)

        self.assertEqual(self.run_tool("cp src/deep/file.txt copy.txt").returncode, 0)
        self.assertTrue((self.root / "copy.txt").is_file())

        self.assertEqual(self.run_tool("mv copy.txt moved.txt").returncode, 0)
        self.assertFalse((self.root / "copy.txt").exists())
        self.assertTrue((self.root / "moved.txt").is_file())

        self.assertEqual(self.run_tool("rm moved.txt").returncode, 0)
        self.assertFalse((self.root / "moved.txt").exists())

        self.assertEqual(self.run_tool("rm src").returncode, 1)
        self.assertEqual(self.run_tool("rm -r src").returncode, 0)
        self.assertFalse((self.root / "src").exists())

    def test_path_traversal_and_absolute_paths_are_refused(self):
        result = self.run_tool("read ../secret.txt")
        self.assertEqual(result.returncode, 1)
        self.assertIn("escapes", result.stderr)

        result = self.run_tool("read /etc/passwd")
        self.assertEqual(result.returncode, 1)
        self.assertIn("escapes", result.stderr)

        result = self.run_tool("write ../outside.txt", "@files write ../outside.txt\nnope")
        self.assertEqual(result.returncode, 1)
        self.assertFalse((self.root.parent / "outside.txt").exists())

    def test_symlink_escape_is_refused(self):
        (self.root / "escape").symlink_to(self.outside, target_is_directory=True)
        result = self.run_tool("read escape/secret.txt")
        self.assertEqual(result.returncode, 1)
        self.assertIn("escapes", result.stderr)

        result = self.run_tool("rm escape")
        self.assertEqual(result.returncode, 1)
        self.assertIn("escapes", result.stderr)

        (self.root / "target.txt").write_text("x", encoding="utf-8")
        (self.root / "inside-link").symlink_to(self.root / "target.txt")
        result = self.run_tool("rm inside-link")
        self.assertEqual(result.returncode, 1)
        self.assertIn("symlink", result.stderr)

    def test_binary_read_and_missing_content(self):
        (self.root / "bin.dat").write_bytes(b"a\x00b")
        result = self.run_tool("read bin.dat")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Binary", result.stderr)

        result = self.run_tool("write missing.txt", "@files write missing.txt")
        self.assertEqual(result.returncode, 1)
        self.assertIn("No content", result.stderr)

    def test_write_needs_parent_or_mkdir(self):
        result = self.run_tool("write deep/file.txt", "@files write deep/file.txt\nbody")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Parent directory", result.stderr)

        result = self.run_tool(
            "write --mkdir deep/file.txt", "@files write --mkdir deep/file.txt\nbody"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.root / "deep/file.txt").read_text(), "body")

    def test_grep_finds_text_and_skips_binary(self):
        (self.root / "src").mkdir()
        (self.root / "src/a.py").write_text("one\nTODO: fix\n", encoding="utf-8")
        (self.root / "src/b.dat").write_bytes(b"TODO\x00")
        result = self.run_tool("grep TODO src")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("src/a.py:2", result.stdout)
        self.assertNotIn("b.dat", result.stdout)

        result = self.run_tool("grep nomatch src")
        self.assertIn("No matches", result.stdout)

    def test_grep_on_a_single_file(self):
        (self.root / "one.txt").write_text("first\nsecond TODO\n", encoding="utf-8")
        result = self.run_tool("grep TODO one.txt")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("one.txt:2: second TODO", result.stdout)
        self.assertNotIn("No matches", result.stdout)

    def test_unknown_command(self):
        result = self.run_tool("frobnicate")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Unknown command", result.stderr)


if __name__ == "__main__":
    unittest.main()

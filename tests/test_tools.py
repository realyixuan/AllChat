"""Tests for the tool executor: quoting, environment, timeout and truncation."""

from __future__ import annotations

import asyncio
import unittest

from allchat.config import MAX_TOOL_OUTPUT
from allchat.tools import format_tool_output, run_tool_script
from allchat.util import shell_quote, truncate


def tool_user(command: str, *, timeout_ms: int | None = None) -> dict:
    return {
        "id": "t_x",
        "handle": "x",
        "displayName": "X",
        "kind": "tool",
        "tool": {
            "command": command,
            "timeoutMs": timeout_ms,
            "cwd": "/tmp",
            "description": "",
        },
    }


async def run(command: str, *, command_text: str = "ping", timeout_ms: int | None = None) -> dict:
    return await run_tool_script(
        tool_user=tool_user(command, timeout_ms=timeout_ms),
        command_text=command_text,
        full_message=f"@x {command_text}",
        room={"id": "r1", "name": "dev"},
        from_user={"id": "u_a", "handle": "alice"},
        project_root="/tmp",
    )


class ShellQuoteTest(unittest.TestCase):
    def test_quotes_spaces_and_metacharacters(self):
        quoted = shell_quote("a b; rm -rf /")
        self.assertEqual(quoted, "'a b; rm -rf /'")

    def test_escapes_single_quotes(self):
        self.assertEqual(shell_quote("it's"), "'it'\\''s'")

    def test_empty_string(self):
        self.assertEqual(shell_quote(""), "''")


class RunToolScriptTest(unittest.TestCase):
    def test_passes_command_through_environment(self):
        result = asyncio.run(run('printf "%s" "$ALLCHAT_COMMAND"', command_text="GET deploy:version"))
        self.assertEqual(result["stdout"], "GET deploy:version")
        self.assertEqual(result["exitCode"], 0)

    def test_template_placeholders_are_quoted(self):
        result = asyncio.run(run('printf "%s" {command}', command_text='a; echo injected'))
        self.assertEqual(result["stdout"], "a; echo injected")
        self.assertEqual(result["exitCode"], 0)

    def test_captures_exit_code(self):
        result = asyncio.run(run("exit 3"))
        self.assertEqual(result["exitCode"], 3)

    def test_timeout_kills_the_process_group(self):
        import time

        started = time.monotonic()
        result = asyncio.run(run("sleep 5", timeout_ms=300))
        elapsed = time.monotonic() - started
        self.assertTrue(result["timedOut"])
        self.assertEqual(result["exitCode"], 124)
        self.assertLess(elapsed, 4.0)
        self.assertIn("timed out", result["stderr"])

    def test_output_is_truncated(self):
        result = asyncio.run(run("head -c 40000 /dev/zero | tr '\\0' 'x'"))
        self.assertTrue(result["stdout"].endswith("characters]"))
        self.assertLessEqual(len(result["stdout"]), MAX_TOOL_OUTPUT + 100)

    def test_ansi_is_stripped(self):
        result = asyncio.run(run("printf '\\033[31mred\\033[0m'"))
        self.assertEqual(result["stdout"], "red")

    def test_missing_command_reports_127(self):
        result = asyncio.run(
            run_tool_script(
                tool_user={"id": "t_x", "handle": "x", "tool": {}},
                command_text="",
                full_message="",
                room={"id": "r", "name": "r"},
                from_user={},
                project_root="/tmp",
            )
        )
        self.assertEqual(result["exitCode"], 127)
        self.assertIn("no command", result["stderr"])


class FormatToolOutputTest(unittest.TestCase):
    def test_prefers_stdout(self):
        self.assertEqual(format_tool_output({"stdout": "ok", "stderr": "", "exitCode": 0}), "ok")

    def test_includes_stderr_after_stdout(self):
        # A blank line separates stdout from stderr, matching the old renderer.
        self.assertEqual(
            format_tool_output({"stdout": "out", "stderr": "err", "exitCode": 1}), "out\n\nerr"
        )

    def test_empty_success(self):
        self.assertEqual(format_tool_output({"stdout": "", "stderr": "", "exitCode": 0}), "(no output)")

    def test_empty_failure(self):
        self.assertEqual(
            format_tool_output({"stdout": "", "stderr": "", "exitCode": 2}), "(failed with no output)"
        )


class TruncateTest(unittest.TestCase):
    def test_short_text_is_untouched(self):
        text, truncated = truncate("abc", 10)
        self.assertEqual(text, "abc")
        self.assertFalse(truncated)

    def test_long_text_is_marked(self):
        text, truncated = truncate("x" * 20, 10)
        self.assertTrue(truncated)
        self.assertIn("[truncated 10 characters]", text)


if __name__ == "__main__":
    unittest.main()

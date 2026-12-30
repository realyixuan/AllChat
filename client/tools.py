"""Execute a tool participant's configured script."""

from __future__ import annotations

import asyncio
import os
import signal
import time
from typing import Any

from shared.config import DEFAULT_TOOL_TIMEOUT, MAX_TOOL_OUTPUT
from shared.util import shell_quote, strip_ansi, truncate

TEMPLATE_VARS = ("command", "message", "room", "roomId", "from", "fromId")
TEMPLATE_RE = __import__("re").compile(r"\{(command|message|room|roomId|from|fromId)\}")


async def run_tool_script(
    *,
    tool_user: dict,
    command_text: str,
    full_message: str,
    room: dict,
    from_user: dict,
    project_root: str,
) -> dict:
    """Run the tool's template with the command in env vars and shell-quoted templates."""
    tool = (tool_user or {}).get("tool") or {}
    template = str(tool.get("command") or "").strip()
    if not template:
        return {
            "command": command_text,
            "stdout": "",
            "stderr": "This tool has no command configured.",
            "exitCode": 127,
            "durationMs": 0,
            "timedOut": False,
        }

    variables = {
        "command": command_text or "",
        "message": full_message or "",
        "room": (room or {}).get("name") or "",
        "roomId": (room or {}).get("id") or "",
        "from": (from_user or {}).get("handle") or "",
        "fromId": (from_user or {}).get("id") or "",
    }

    if any(f"{{{key}}}" in template for key in TEMPLATE_VARS):
        shell_command = TEMPLATE_RE.sub(lambda match: shell_quote(variables[match.group(1)]), template)
    else:
        shell_command = template

    cwd = tool.get("cwd") or project_root
    timeout_ms = int(tool.get("timeoutMs") or 0) or DEFAULT_TOOL_TIMEOUT
    started = time.monotonic()

    env = dict(os.environ)
    env.update(
        {
            "ALLCHAT_COMMAND": variables["command"],
            "ALLCHAT_MESSAGE": variables["message"],
            "ALLCHAT_ROOM": variables["room"],
            "ALLCHAT_ROOM_ID": variables["roomId"],
            "ALLCHAT_FROM": variables["from"],
            "ALLCHAT_FROM_ID": variables["fromId"],
        }
    )
    configured_env = tool.get("env")
    if isinstance(configured_env, dict):
        for key, value in configured_env.items():
            if not isinstance(key, str) or not key or key.upper().startswith("ALLCHAT_"):
                continue
            env[key] = str(value)

    try:
        process = await asyncio.create_subprocess_shell(
            shell_command,
            executable="/bin/bash",
            cwd=cwd,
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
        )
    except (OSError, ValueError) as error:
        return {
            "command": command_text,
            "stdout": "",
            "stderr": str(error),
            "exitCode": 127,
            "durationMs": int((time.monotonic() - started) * 1000),
            "timedOut": False,
        }

    output_cap = MAX_TOOL_OUTPUT * 4 + 1

    async def drain(stream: asyncio.StreamReader) -> bytes:
        """Read a stream, keeping only a bounded prefix so huge output cannot OOM us."""
        kept = bytearray()
        while True:
            chunk = await stream.read(65536)
            if not chunk:
                break
            if len(kept) < output_cap:
                kept.extend(chunk[: output_cap - len(kept)])
        return bytes(kept)

    timed_out = False
    stdout_task = asyncio.create_task(drain(process.stdout))
    stderr_task = asyncio.create_task(drain(process.stderr))
    try:
        await asyncio.wait_for(process.wait(), timeout=timeout_ms / 1000)
    except asyncio.TimeoutError:
        timed_out = True
        _kill_group(process)
        await process.wait()
    stdout = await stdout_task
    stderr = await stderr_task

    duration_ms = int((time.monotonic() - started) * 1000)
    out = truncate(strip_ansi(stdout.decode("utf-8", "replace")).strip(), MAX_TOOL_OUTPUT)[0]
    err = truncate(strip_ansi(stderr.decode("utf-8", "replace")).strip(), MAX_TOOL_OUTPUT)[0]

    if timed_out:
        exit_code = 124
        err = f"Tool timed out after {timeout_ms} ms."
    elif process.returncode is not None and process.returncode < 0:
        exit_code = 137
        err = f"Tool killed by {signal.Signals(-process.returncode).name}."
    else:
        exit_code = process.returncode or 0

    return {
        "command": command_text,
        "stdout": out,
        "stderr": err,
        "exitCode": exit_code,
        "durationMs": duration_ms,
        "timedOut": timed_out,
    }


def _kill_group(process: asyncio.subprocess.Process) -> None:
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        try:
            process.kill()
        except ProcessLookupError:
            pass


def format_tool_output(result: dict) -> str:
    """Render the tool result as the message text posted into the room."""
    parts: list[str] = []
    if result.get("stdout"):
        parts.append(result["stdout"])
    if result.get("stderr"):
        prefix = "\n" if result.get("stdout") else ""
        parts.append(f"{prefix}{result['stderr']}")
    if not parts:
        parts.append("(no output)" if result.get("exitCode", 0) == 0 else "(failed with no output)")
    return "\n".join(parts)

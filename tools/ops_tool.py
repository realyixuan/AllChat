#!/usr/bin/env python3
"""Host operations tool participant (read-only)."""

from __future__ import annotations

import datetime
import os
import platform
import shutil
import socket
import subprocess

HELP = """### Ops tool
Read-only host checks. Usage: `@ops <command>`.

| Command | What it returns |
|---|---|
| `uptime` | uptime + load average |
| `disk [path]` | filesystem usage |
| `mem` | memory usage |
| `load` | load average |
| `ports` | listening TCP ports |
| `ps` | top processes by CPU |
| `services [name]` | active systemd services |
| `ping <host>` | 2 ICMP probes |
| `date` / `hostname` / `whoami` | basics |"""


def tokenize(text: str) -> list[str]:
    import re

    return [token.strip("'\"") for token in re.findall(r'(?:[^\s"\']+|"[^"]*"|\'[^\']*\')+', text)]


def run(argv: list[str], timeout: float = 8.0) -> str:
    try:
        completed = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
        return (completed.stdout or completed.stderr or "").strip()
    except (OSError, subprocess.TimeoutExpired) as error:
        return str(error).strip()


def mem_report() -> str:
    total = free = used = 0
    with open("/proc/meminfo", encoding="utf-8") as handle:
        info = {line.split(":")[0]: line.split(":")[1].strip() for line in handle if ":" in line}
    total = int(info.get("MemTotal", "0 kB").split()[0]) * 1024
    available = int(info.get("MemAvailable", "0 kB").split()[0]) * 1024
    used = total - available
    percent = round((used / total) * 100) if total else 0

    def gb(value: int) -> str:
        return f"{value / 1024 ** 3:.1f} GB"

    return "\n".join(
        [
            f"Memory **{percent}%** used",
            "",
            "| | |",
            "|---|---|",
            f"| total | {gb(total)} |",
            f"| used | {gb(used)} |",
            f"| free | {gb(available)} |",
        ]
    )


def uptime_report() -> str:
    with open("/proc/uptime", encoding="utf-8") as handle:
        seconds = int(float(handle.read().split()[0]))
    days, remainder = divmod(seconds, 86400)
    hours, remainder = divmod(remainder, 3600)
    minutes = remainder // 60
    load = ", ".join(f"{value:.2f}" for value in os.getloadavg())
    return "\n".join(
        [
            f"**{days}d {hours}h {minutes}m** uptime on `{socket.gethostname()}`",
            "",
            f"Load average: **{load}** · {os.cpu_count()} vCPU · {platform.system()} {platform.release()}",
        ]
    )


def main() -> int:
    raw = (os.environ.get("ALLCHAT_COMMAND") or "").strip()
    tokens = tokenize(raw)
    command = (tokens[0] if tokens else "help").lower()
    arg = tokens[1] if len(tokens) > 1 else None

    if command == "help":
        print(HELP)
    elif command == "uptime":
        print(uptime_report())
    elif command in ("mem", "memory"):
        print(mem_report())
    elif command == "load":
        load = ", ".join(f"{value:.2f}" for value in os.getloadavg())
        print(f"Load average **{load}** across {os.cpu_count()} vCPU.")
    elif command == "disk":
        target = arg if arg and arg.startswith("/") else "/"
        out = run(["df", "-h", target])
        print(f"```\n{out}\n```")
    elif command == "ports":
        out = run(["ss", "-ltn"]) if shutil.which("ss") else run(["netstat", "-ltn"])
        print("```\n" + "\n".join(out.split("\n")[:16]) + "\n```")
    elif command == "ps":
        out = run(["ps", "-eo", "pid,comm,%cpu,%mem", "--sort=-%cpu"])
        lines = out.split("\n")
        print("```\n" + "\n".join([lines[0], *lines[1:9]]) + "\n```")
    elif command == "services":
        if not arg:
            out = run(
                ["systemctl", "list-units", "--type=service", "--state=running", "--no-pager", "--no-legend"]
            )
            print("```\n" + "\n".join(out.split("\n")[:12]) + "\n```")
        else:
            import re

            if not re.fullmatch(r"[a-zA-Z0-9_.@-]+", arg):
                print("Invalid service name.", file=__import__("sys").stderr)
                return 1
            state = run(["systemctl", "is-active", arg])
            print(f"`{arg}` is **{state or 'unknown'}**.")
    elif command == "ping":
        import re

        if not arg or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9.-]*", arg):
            print("Usage: @ops ping <hostname-or-ip>", file=__import__("sys").stderr)
            return 1
        out = run(["ping", "-c", "2", "-W", "2", arg], timeout=9)
        print(f"```\n{out}\n```")
    elif command == "date":
        print(f"Host time: **{datetime.datetime.now().astimezone()}**")
    elif command == "hostname":
        print(f"`{socket.gethostname()}`")
    elif command == "whoami":
        print(f"`{os.environ.get('USER') or os.getlogin()}`")
    else:
        print(f'Unknown ops command "{command}". Try `@ops help`.', file=__import__("sys").stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

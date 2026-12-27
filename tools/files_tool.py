#!/usr/bin/env python3
"""Filesystem tool participant, confined to the tool's working directory.

Configure a tool user with:

    command: python3 tools/files_tool.py
    cwd:     /absolute/path/to/the/allowed/directory

The agent can then ask for work with mentions such as::

    @files ls src
    @files read README.md
    @files write --mkdir notes/todo.md

Writes and appends take their body from the lines after the call line (a single
fenced block is unwrapped). Every path is resolved inside ``cwd``; absolute
paths, ``..`` escapes and symlinks that leave the root are refused.
"""

from __future__ import annotations

import contextlib
import os
import re
import shlex
import shutil
import sys
from datetime import datetime
from pathlib import Path

MAX_TEXT = 256 * 1024
MAX_WRITE = 256 * 1024
MAX_LS = 500
MAX_GREP_FILES = 500
MAX_GREP_MATCHES = 200
MAX_GREP_BYTES = 512 * 1024
SKIP_DIRS = {".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache"}

ROOT = Path.cwd().resolve()


class ToolError(Exception):
    """A user-facing command error; printed on stderr and exits non-zero."""


def help_text() -> str:
    return f"""### Filesystem tool
Root: `{ROOT}`

Usage: `@files <command>`. Paths are relative to the root; absolute paths,
`..` escapes and symlinks that leave the root are refused.

| Command | Example |
|---|---|
| ls [path] | `@files ls src` |
| read <path> | `@files read README.md` |
| write [--mkdir] <path> | `@files write --mkdir notes/todo.md` + body on the following lines |
| append <path> | `@files append notes/todo.md` + body |
| mkdir [-p] <path> | `@files mkdir -p build/assets` |
| rm [-r] <path> | `@files rm old.txt` |
| mv <src> <dst> | `@files mv draft.md docs/draft.md` |
| cp [-r] <src> <dst> | `@files cp -r assets backup/assets` |
| grep [-i] <pattern> [path] | `@files grep TODO src` |
| stat <path> | `@files stat package.json` |
| pwd | `@files pwd` |

Files are capped at 256 KB for reads and writes. `grep` skips binaries and
common dependency/cache directories."""


def check_path(raw: str) -> tuple[Path, Path]:
    """Return (unresolved, resolved) after checking the path stays in ROOT."""
    if not raw:
        return ROOT, ROOT
    path = Path(raw)
    unresolved = path if path.is_absolute() else ROOT / path
    try:
        resolved = unresolved.resolve()
    except OSError as error:
        raise ToolError(f"Cannot resolve {raw}: {error}") from error
    if resolved != ROOT and ROOT not in resolved.parents:
        raise ToolError(f"Path escapes the configured root: {raw}")
    return unresolved, resolved


def rel(path: Path) -> str:
    try:
        return path.relative_to(ROOT).as_posix() or "."
    except ValueError:
        return str(path)


def size_label(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / (1024 * 1024):.1f} MB"


CALL_RE = re.compile(r"^\s*(?:[-*+>]\s*)*@[A-Za-z0-9][A-Za-z0-9_-]*\b(.*)$")


def message_body(command_text: str) -> str:
    """The text after the call line, with a single fenced block unwrapped."""
    full = os.environ.get("ALLCHAT_MESSAGE") or ""
    lines = full.splitlines()
    first = (command_text.splitlines()[0] if command_text else "").strip()
    subcommand = first.split()[0].lower() if first else ""
    body = ""
    for index, line in enumerate(lines):
        match = CALL_RE.match(line)
        if match and match.group(1).strip().lower().startswith(subcommand):
            body = "\n".join(lines[index + 1 :])
            break
    else:
        body = "\n".join(lines[1:]) if len(lines) > 1 else ""
    body = body.strip("\n")
    stripped = body.strip()
    if stripped.startswith("```") and stripped.endswith("```") and len(stripped) >= 6:
        first_newline = stripped.find("\n")
        if first_newline != -1:
            body = stripped[first_newline + 1 : -3].strip("\n")
    return body


def read_command(args: list[str]) -> None:
    if not args:
        raise ToolError("Usage: read <path>")
    _, target = check_path(args[0])
    if not target.exists():
        raise ToolError(f"No such file: {args[0]}")
    if not target.is_file():
        raise ToolError(f"Not a file: {args[0]}")
    size = target.stat().st_size
    data = target.read_bytes()[:MAX_TEXT]
    if b"\x00" in data:
        raise ToolError(f"Binary file, refusing to print: {args[0]}")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ToolError(f"Not UTF-8 text: {args[0]}") from error
    suffix = " (truncated)" if size > MAX_TEXT else ""
    print(f"### `{rel(target)}` · {size_label(size)}{suffix}")
    print("````text")
    print(text.rstrip("\n"))
    print("````")


def ls_command(args: list[str]) -> None:
    _, target = check_path(args[0] if args else ".")
    if not target.exists():
        raise ToolError(f"No such path: {args[0] if args else '.'}")
    if target.is_file():
        info = target.stat()
        print(f"f {size_label(info.st_size):>9} {rel(target)}")
        return
    entries = sorted(target.iterdir(), key=lambda item: (not item.is_dir(), item.name.lower()))
    shown = entries[:MAX_LS]
    print(f"### `{rel(target)}` · {len(entries)} entries")
    print("````text")
    for entry in shown:
        try:
            if entry.is_symlink():
                kind, size = "l", "-"
            elif entry.is_dir():
                kind, size = "d", "-"
            else:
                kind, size = "f", size_label(entry.stat().st_size)
        except OSError:
            kind, size = "?", "-"
        print(f"{kind} {size:>9} {entry.name}{'/' if kind == 'd' else ''}")
    if len(entries) > MAX_LS:
        print(f"... {len(entries) - MAX_LS} more")
    print("````")


def write_command(args: list[str], *, append: bool) -> None:
    mkdir = False
    if args and args[0] == "--mkdir":
        mkdir = True
        args = args[1:]
    if not args:
        raise ToolError(f"Usage: {'append' if append else 'write'} [--mkdir] <path>")
    raw = args[0]
    _, target = check_path(raw)
    if target.is_dir():
        raise ToolError(f"Is a directory: {raw}")
    body = message_body(os.environ.get("ALLCHAT_COMMAND") or "")
    if not body:
        raise ToolError(
            "No content. Put the text on the lines after the call "
            "(a fenced code block is fine)."
        )
    encoded = body.encode("utf-8")
    if len(encoded) > MAX_WRITE:
        raise ToolError(f"Content is {size_label(len(encoded))}; the limit is 256 KB.")
    if not target.parent.exists():
        if mkdir:
            target.parent.mkdir(parents=True, exist_ok=True)
        else:
            raise ToolError(
                f"Parent directory does not exist: {rel(target.parent)} "
                "(use --mkdir to create it)."
            )
    if append:
        with target.open("a", encoding="utf-8") as handle:
            if target.exists() and target.stat().st_size:
                handle.write("\n")
            handle.write(body)
    else:
        # Atomic replace so a concurrent read never sees a half-written file.
        tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
        try:
            tmp.write_text(body, encoding="utf-8")
            os.replace(tmp, target)
        finally:
            with contextlib.suppress(OSError):
                if tmp.exists():
                    tmp.unlink()
    verb = "Appended" if append else "Wrote"
    print(f"{verb} {size_label(len(encoded))} to `{rel(target)}`.")


def mkdir_command(args: list[str]) -> None:
    parents = False
    if args and args[0] in ("-p", "--parents"):
        parents = True
        args = args[1:]
    if not args:
        raise ToolError("Usage: mkdir [-p] <path>")
    _, target = check_path(args[0])
    if target.exists():
        if parents and target.is_dir():
            print(f"Directory already exists: `{rel(target)}`.")
            return
        raise ToolError(f"Already exists: {args[0]}")
    target.mkdir(parents=parents, exist_ok=parents)
    print(f"Created `{rel(target)}`.")


def rm_command(args: list[str]) -> None:
    recursive = False
    if args and args[0] in ("-r", "-R", "--recursive"):
        recursive = True
        args = args[1:]
    if not args:
        raise ToolError("Usage: rm [-r] <path>")
    unresolved, target = check_path(args[0])
    if target == ROOT:
        raise ToolError("Refusing to remove the configured root.")
    if not target.exists() and not unresolved.is_symlink():
        raise ToolError(f"No such path: {args[0]}")
    if unresolved.is_symlink():
        raise ToolError("Refusing to remove a symlink; remove its target explicitly.")
    if target.is_dir():
        if not recursive:
            raise ToolError("Is a directory (use -r).")
        shutil.rmtree(target)
    else:
        target.unlink()
    print(f"Removed `{rel(target)}`.")


def move_command(args: list[str]) -> None:
    if len(args) < 2:
        raise ToolError("Usage: mv <src> <dst>")
    _, source = check_path(args[0])
    _, destination = check_path(args[1])
    if not source.exists():
        raise ToolError(f"No such path: {args[0]}")
    if destination.is_dir():
        destination = destination / source.name
    if not destination.parent.exists():
        raise ToolError(f"Parent directory does not exist: {rel(destination.parent)}")
    shutil.move(str(source), str(destination))
    print(f"Moved `{rel(source)}` → `{rel(destination)}`.")


def copy_command(args: list[str]) -> None:
    recursive = False
    if args and args[0] in ("-r", "-R", "--recursive"):
        recursive = True
        args = args[1:]
    if len(args) < 2:
        raise ToolError("Usage: cp [-r] <src> <dst>")
    _, source = check_path(args[0])
    _, destination = check_path(args[1])
    if not source.exists():
        raise ToolError(f"No such path: {args[0]}")
    if destination.is_dir():
        destination = destination / source.name
    if not destination.parent.exists():
        raise ToolError(f"Parent directory does not exist: {rel(destination.parent)}")
    if source.is_dir():
        if not recursive:
            raise ToolError("Source is a directory (use -r).")
        shutil.copytree(source, destination, dirs_exist_ok=True)
    else:
        shutil.copy2(source, destination)
    print(f"Copied `{rel(source)}` → `{rel(destination)}`.")


def grep_command(args: list[str]) -> None:
    ignore_case = False
    if args and args[0] == "-i":
        ignore_case = True
        args = args[1:]
    if not args:
        raise ToolError("Usage: grep [-i] <pattern> [path]")
    pattern_text = args[0]
    try:
        pattern = re.compile(pattern_text, re.IGNORECASE if ignore_case else 0)
    except re.error as error:
        raise ToolError(f"Bad pattern: {error}") from error
    _, target = check_path(args[1] if len(args) > 1 else ".")
    if not target.exists():
        raise ToolError(f"No such path: {args[1] if len(args) > 1 else '.'}")
    matches = 0
    files_seen = 0

    def scan(candidate: Path) -> None:
        nonlocal matches, files_seen
        files_seen += 1
        try:
            if candidate.stat().st_size > MAX_GREP_BYTES:
                return
            raw = candidate.read_bytes()
            if b"\x00" in raw:
                return
            text = raw.decode("utf-8", "replace")
        except OSError:
            return
        for number, line in enumerate(text.splitlines(), 1):
            if pattern.search(line):
                print(f"{rel(candidate)}:{number}: {line[:300]}")
                matches += 1
                if matches >= MAX_GREP_MATCHES:
                    return

    print(f"### `/{pattern_text}/`")
    print("````text")
    if target.is_file():
        scan(target)
    else:
        for root, dirs, names in os.walk(target):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not (Path(root) / d).is_symlink())
            for name in sorted(names):
                candidate = Path(root) / name
                if candidate.is_symlink() or not candidate.is_file():
                    continue
                if files_seen >= MAX_GREP_FILES or matches >= MAX_GREP_MATCHES:
                    break
                scan(candidate)
            if files_seen >= MAX_GREP_FILES or matches >= MAX_GREP_MATCHES:
                break
    if not matches:
        print("No matches.")
    print("````")


def stat_command(args: list[str]) -> None:
    if not args:
        raise ToolError("Usage: stat <path>")
    _, target = check_path(args[0])
    if not target.exists() and not target.is_symlink():
        raise ToolError(f"No such path: {args[0]}")
    info = target.stat()
    kind = "directory" if target.is_dir() else "symlink" if target.is_symlink() else "file"
    stamp = datetime.fromtimestamp(info.st_mtime).astimezone().isoformat(timespec="seconds")
    print(f"`{rel(target)}`")
    print(f"- type: {kind}")
    print(f"- size: {size_label(info.st_size)} ({info.st_size} bytes)")
    print(f"- modified: {stamp}")


COMMANDS = {
    "ls": ls_command,
    "read": read_command,
    "cat": read_command,
    "mkdir": mkdir_command,
    "rm": rm_command,
    "mv": move_command,
    "cp": copy_command,
    "grep": grep_command,
    "stat": stat_command,
}


def main() -> int:
    raw = (os.environ.get("ALLCHAT_COMMAND") or "").strip()
    first_line = raw.splitlines()[0] if raw else ""
    try:
        args = shlex.split(first_line)
    except ValueError as error:
        print(f"Cannot parse command: {error}", file=sys.stderr)
        return 1
    if not args or args[0].lower() in ("help", "-h", "--help"):
        print(help_text())
        return 0
    command = args[0].lower()
    rest = args[1:]
    try:
        if command in ("write", "append"):
            write_command(rest, append=command == "append")
        elif command == "pwd":
            print(ROOT)
        elif command in COMMANDS:
            COMMANDS[command](rest)
        else:
            raise ToolError(f'Unknown command "{command}". Try `@files help`.')
    except ToolError as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

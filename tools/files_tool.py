#!/usr/bin/env python3
"""Filesystem tool participant, confined to the tool's working directory.

Configure a tool user with:

    command: python3 tools/files_tool.py
    cwd:     /absolute/path/to/the/allowed/directory

The agent can then ask for work with shell-like commands such as::

    @files ls -la src
    @files cat README.md
    @files head -n 20 notes.md
    @files grep -rn TODO src
    @files write --mkdir notes/todo.md
    @files tail -n 5 log.txt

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
import stat as stat_module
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
| ls [-a] [-l] [-h] [-R] [path...] | `@files ls -la src` |
| cat [-n] <file...> | `@files cat README.md` |
| read <path> | `@files read README.md` (Markdown viewer) |
| head / tail [-n N] <file...> | `@files head -n 20 README.md` |
| grep [-i] [-n] [-v] [-l] [-c] [-r] [-F] <pattern> [path...] | `@files grep -rn TODO src` |
| write [--mkdir] <path> | `@files write --mkdir notes/todo.md` + body on the following lines |
| append <path> | `@files append notes/todo.md` + body |
| mkdir [-p] <path...> | `@files mkdir -p build/assets` |
| rm [-r] [-f] <path...> | `@files rm -rf build` |
| mv <src...> <dst> | `@files mv draft.md docs/draft.md` |
| cp [-r] [-p] <src...> <dst> | `@files cp -r assets backup/assets` |
| stat <path...> | `@files stat package.json` |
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


def split_options(
    args: list[str],
    short_allowed: str,
    long_map: dict[str, str] | None = None,
) -> tuple[set[str], list[str]]:
    """Parse leading-style short/long flags like getopt (``-rf``, ``--all``)."""
    long_map = long_map or {}
    flags: set[str] = set()
    rest: list[str] = []
    ended = False
    for arg in args:
        if ended:
            rest.append(arg)
            continue
        if arg == "--":
            ended = True
            continue
        if arg.startswith("--") and len(arg) > 2:
            name = arg[2:]
            if "=" in name:
                rest.append(arg)
                continue
            if name not in long_map:
                raise ToolError(f"Unknown option: {arg}")
            flags.add(long_map[name])
            continue
        if arg.startswith("-") and arg != "-":
            for char in arg[1:]:
                if char not in short_allowed:
                    raise ToolError(f"Unknown option: -{char}")
                flags.add(char)
            continue
        rest.append(arg)
    return flags, rest


def parse_count(args: list[str]) -> tuple[int, list[str]]:
    """Parse ``-n N`` / ``-nN`` / ``--lines=N`` for head/tail."""
    count = 10
    rest: list[str] = []
    index = 0
    ended = False
    while index < len(args):
        arg = args[index]
        if ended:
            rest.append(arg)
            index += 1
            continue
        if arg == "--":
            ended = True
            index += 1
            continue
        if arg == "-n" or arg == "--lines":
            if index + 1 >= len(args):
                raise ToolError(f"Option {arg} requires an argument")
            try:
                count = int(args[index + 1])
            except ValueError:
                raise ToolError(f"Invalid line count: {args[index + 1]}") from None
            index += 2
            continue
        if arg.startswith("-n") and len(arg) > 2:
            try:
                count = int(arg[2:])
            except ValueError:
                raise ToolError(f"Invalid line count: {arg[2:]}") from None
            index += 1
            continue
        if arg.startswith("--lines="):
            try:
                count = int(arg.split("=", 1)[1])
            except ValueError:
                raise ToolError(f"Invalid line count: {arg.split('=', 1)[1]}") from None
            index += 1
            continue
        rest.append(arg)
        index += 1
    if count < 0:
        raise ToolError("Line count must not be negative")
    return count, rest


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


def read_text_file(raw: str) -> tuple[Path, str, int]:
    _, target = check_path(raw)
    if not target.exists():
        raise ToolError(f"No such file: {raw}")
    if not target.is_file():
        raise ToolError(f"Not a file: {raw}")
    size = target.stat().st_size
    data = target.read_bytes()[:MAX_TEXT]
    if b"\x00" in data:
        raise ToolError(f"Binary file, refusing to print: {raw}")
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as error:
        raise ToolError(f"Not UTF-8 text: {raw}") from error
    return target, text, size


def read_command(args: list[str]) -> None:
    if not args:
        raise ToolError("Usage: read <path>")
    target, text, size = read_text_file(args[0])
    suffix = " (truncated)" if size > MAX_TEXT else ""
    print(f"### `{rel(target)}` · {size_label(size)}{suffix}")
    print("````text")
    print(text.rstrip("\n"))
    print("````")


def cat_command(args: list[str]) -> None:
    flags, rest = split_options(args, "n", {"number": "n"})
    if not rest:
        raise ToolError("Usage: cat [-n] <file...>")
    number = "n" in flags
    line_no = 1
    for raw in rest:
        _, text, size = read_text_file(raw)
        if size > MAX_TEXT:
            print(f"cat: {raw}: truncated to 256 KB", file=sys.stderr)
        if number:
            for line in text.splitlines(keepends=True):
                sys.stdout.write(f"{line_no:6d}\t{line}")
                line_no += 1
        else:
            sys.stdout.write(text)
            if text and not text.endswith("\n"):
                sys.stdout.write("\n")


def ls_long_line(entry: Path, name: str, human: bool) -> str:
    try:
        info = entry.lstat()
    except OSError as error:
        return f"?--------- ? {name} ({error})"
    mode = stat_module.filemode(info.st_mode)
    size = size_label(info.st_size) if human else str(info.st_size)
    stamp = datetime.fromtimestamp(info.st_mtime).strftime("%b %e %H:%M")
    suffix = ""
    if stat_module.S_ISLNK(info.st_mode):
        with contextlib.suppress(OSError):
            suffix = f" -> {os.readlink(entry)}"
    return f"{mode} {size:>9} {stamp} {name}{suffix}"


def ls_entry_name(entry: Path) -> str:
    try:
        if entry.is_dir() and not entry.is_symlink():
            return f"{entry.name}/"
    except OSError:
        pass
    return entry.name


def ls_print_dir(target: Path, rel_target: str, *, all_files: bool, long_format: bool, human: bool, recursive: bool, header: bool) -> None:
    try:
        entries = list(target.iterdir())
    except OSError as error:
        raise ToolError(f"Cannot list {rel_target}: {error}") from error
    if not all_files:
        entries = [entry for entry in entries if not entry.name.startswith(".")]
    entries.sort(key=lambda item: item.name.lower())
    if header:
        print(f"{rel_target}:")
    if long_format:
        total = 0
        for entry in entries:
            with contextlib.suppress(OSError):
                total += entry.lstat().st_blocks // 2
        print(f"total {total}")
        for entry in entries[:MAX_LS]:
            print(ls_long_line(entry, entry.name, human))
    else:
        columns = []
        for entry in entries[:MAX_LS]:
            columns.append(ls_entry_name(entry))
        if columns:
            print(" ".join(columns))
    if len(entries) > MAX_LS:
        print(f"... {len(entries) - MAX_LS} more")
    if recursive:
        for entry in entries[:MAX_LS]:
            if entry.is_dir() and not entry.is_symlink() and entry.name not in SKIP_DIRS:
                print()
                ls_print_dir(
                    entry,
                    rel(entry),
                    all_files=all_files,
                    long_format=long_format,
                    human=human,
                    recursive=recursive,
                    header=True,
                )


def ls_command(args: list[str]) -> None:
    flags, rest = split_options(
        args,
        "alhRr",
        {"all": "a", "long": "l", "human-readable": "h", "recursive": "R"},
    )
    all_files = "a" in flags
    long_format = "l" in flags
    human = "h" in flags
    recursive = "R" in flags or "r" in flags
    targets = rest or ["."]
    multiple = len(targets) > 1
    for index, raw in enumerate(targets):
        if index and multiple:
            print()
        _, target = check_path(raw)
        if not target.exists() and not target.is_symlink():
            print(f"ls: cannot access '{raw}': No such file or directory", file=sys.stderr)
            raise ToolError(f"No such path: {raw}")
        if target.is_file() or target.is_symlink():
            if long_format:
                print(ls_long_line(target, raw, human))
            else:
                print(raw)
            continue
        ls_print_dir(
            target,
            rel(target),
            all_files=all_files,
            long_format=long_format,
            human=human,
            recursive=recursive,
            header=multiple or recursive,
        )


def write_command(args: list[str], *, append: bool) -> None:
    mkdir = False
    if args and args[0] in ("--mkdir", "-p"):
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
    flags, rest = split_options(args, "p", {"parents": "p"})
    parents = "p" in flags
    if not rest:
        raise ToolError("Usage: mkdir [-p] <path...>")
    for raw in rest:
        _, target = check_path(raw)
        if target.exists():
            if parents and target.is_dir():
                continue
            raise ToolError(f"Already exists: {raw}")
        try:
            target.mkdir(parents=parents, exist_ok=parents)
        except OSError as error:
            raise ToolError(f"Cannot create {raw}: {error}") from error
        print(f"Created `{rel(target)}`.")


def rm_command(args: list[str]) -> None:
    flags, rest = split_options(
        args, "rRf", {"recursive": "r", "force": "f"}
    )
    recursive = bool({"r", "R"} & flags)
    force = "f" in flags
    if not rest:
        if force:
            return
        raise ToolError("Usage: rm [-r] [-f] <path...>")
    for raw in rest:
        unresolved, target = check_path(raw)
        if target == ROOT:
            raise ToolError("Refusing to remove the configured root.")
        if not target.exists() and not unresolved.is_symlink():
            if force:
                continue
            raise ToolError(f"No such path: {raw}")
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
    flags, rest = split_options(args, "", {"force": "f"})
    if len(rest) < 2:
        raise ToolError("Usage: mv <src...> <dst>")
    sources, destination_raw = rest[:-1], rest[-1]
    _, destination = check_path(destination_raw)
    if len(sources) > 1 and not destination.is_dir():
        raise ToolError(f"Target is not a directory: {destination_raw}")
    for raw in sources:
        _, source = check_path(raw)
        if not source.exists() and not source.is_symlink():
            raise ToolError(f"No such path: {raw}")
        dest = destination / source.name if destination.is_dir() else destination
        if not dest.parent.exists():
            raise ToolError(f"Parent directory does not exist: {rel(dest.parent)}")
        if dest.exists() and "f" not in flags and dest.is_dir():
            raise ToolError(f"Target directory already exists: {rel(dest)}")
        shutil.move(str(source), str(dest))
        print(f"Moved `{rel(source)}` → `{rel(dest)}`.")


def copy_command(args: list[str]) -> None:
    flags, rest = split_options(
        args, "rRpP", {"recursive": "r", "archive": "p"}
    )
    recursive = bool({"r", "R"} & flags)
    if len(rest) < 2:
        raise ToolError("Usage: cp [-r] [-p] <src...> <dst>")
    sources, destination_raw = rest[:-1], rest[-1]
    _, destination = check_path(destination_raw)
    if len(sources) > 1 and not destination.is_dir():
        raise ToolError(f"Target is not a directory: {destination_raw}")
    for raw in sources:
        _, source = check_path(raw)
        if not source.exists():
            raise ToolError(f"No such path: {raw}")
        dest = destination / source.name if destination.is_dir() else destination
        if not dest.parent.exists():
            raise ToolError(f"Parent directory does not exist: {rel(dest.parent)}")
        if source.is_dir():
            if not recursive:
                raise ToolError("Source is a directory (use -r).")
            shutil.copytree(source, dest, dirs_exist_ok=True)
        else:
            shutil.copy2(source, dest)
        print(f"Copied `{rel(source)}` → `{rel(dest)}`.")


def head_tail_command(args: list[str], *, tail: bool) -> None:
    count, rest = parse_count(args)
    if not rest or rest == ["-"]:
        raise ToolError("Usage: head/tail [-n N] <file...>")
    multiple = len(rest) > 1
    for index, raw in enumerate(rest):
        if index:
            print()
        _, text, size = read_text_file(raw)
        lines = text.splitlines()
        if multiple:
            print(f"==> {raw} <==")
        selected = lines[-count:] if tail and count else ([] if tail else lines[:count])
        if count == 0:
            selected = []
        for line in selected:
            print(line)


def grep_command(args: list[str]) -> None:
    flags, rest = split_options(
        args,
        "invlcrFE",
        {"ignore-case": "i", "line-number": "n", "invert-match": "v", "files-with-matches": "l", "count": "c", "recursive": "r", "fixed-strings": "F", "extended-regexp": "E"},
    )
    ignore_case = "i" in flags
    invert = "v" in flags
    files_only = "l" in flags
    count_only = "c" in flags
    fixed = "F" in flags
    if len(rest) < 1:
        raise ToolError("Usage: grep [-i] [-n] [-v] [-l] [-c] [-r] [-F] <pattern> [path...]")
    pattern_text = rest[0]
    targets = rest[1:] or ["."]
    if fixed:
        pattern_text = re.escape(pattern_text)
    try:
        pattern = re.compile(pattern_text, re.IGNORECASE if ignore_case else 0)
    except re.error as error:
        raise ToolError(f"Bad pattern: {error}") from error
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
        file_matches = 0
        first_match_line = None
        for number, line in enumerate(text.splitlines(), 1):
            hit = bool(pattern.search(line))
            if invert:
                hit = not hit
            if hit:
                file_matches += 1
                if first_match_line is None:
                    first_match_line = number
                if not files_only and not count_only:
                    if matches >= MAX_GREP_MATCHES:
                        return
                    print(f"{rel(candidate)}:{number}: {line[:300]}")
                    matches += 1
                elif files_only:
                    print(rel(candidate))
                    matches += 1
                    return
        if count_only and first_match_line is not None or (count_only and invert):
            print(f"{rel(candidate)}:{file_matches}")
            matches += file_matches
        elif count_only:
            print(f"{rel(candidate)}:0")

    print("### `/" + pattern_text.replace("/", "\\/") + "/`")
    print("````text")
    for raw in targets:
        _, target = check_path(raw)
        if not target.exists():
            raise ToolError(f"No such path: {raw}")
        if target.is_file():
            if files_seen >= MAX_GREP_FILES:
                break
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
    if not matches and not count_only:
        print("No matches.")
    print("````")


def stat_command(args: list[str]) -> None:
    if not args:
        raise ToolError("Usage: stat <path...>")
    for index, raw in enumerate(args):
        if index:
            print()
        _, target = check_path(raw)
        if not target.exists() and not target.is_symlink():
            raise ToolError(f"No such path: {raw}")
        info = target.lstat()
        kind = "directory" if target.is_dir() else "symlink" if target.is_symlink() else "file"
        stamp = datetime.fromtimestamp(info.st_mtime).astimezone().isoformat(timespec="seconds")
        print(f"`{rel(target)}`")
        print(f"- type: {kind}")
        print(f"- size: {size_label(info.st_size)} ({info.st_size} bytes)")
        print(f"- modified: {stamp}")


COMMANDS = {
    "ls": ls_command,
    "cat": cat_command,
    "read": read_command,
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
        elif command in ("head", "tail"):
            head_tail_command(rest, tail=command == "tail")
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

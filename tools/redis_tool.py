#!/usr/bin/env python3
"""Redis tool participant.

Reads the command from ``ALLCHAT_COMMAND`` (for example ``GET deploy:version``),
validates it against an allowlist and runs it through ``redis-cli`` against a
dedicated database (db 15 by default) so the demo never touches app data.
"""

from __future__ import annotations

import os
import shutil
import subprocess

HOST = os.environ.get("REDIS_HOST", "127.0.0.1")
PORT = os.environ.get("REDIS_PORT", "6379")
DB = os.environ.get("REDIS_DB", "15")
PASSWORD = os.environ.get("REDIS_PASSWORD") or os.environ.get("REDISCLI_AUTH") or ""

ALLOWED = {
    "PING", "ECHO", "GET", "MGET", "SET", "SETNX", "DEL", "EXISTS", "TYPE", "TTL", "PTTL",
    "EXPIRE", "PERSIST", "INCR", "DECR", "INCRBY", "DECRBY", "KEYS", "SCAN", "DBSIZE",
    "HGET", "HMGET", "HSET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HDEL", "HEXISTS",
    "LLEN", "LPUSH", "RPUSH", "LPOP", "RPOP", "LRANGE", "LINDEX",
    "SADD", "SREM", "SMEMBERS", "SISMEMBER", "SCARD",
    "ZADD", "ZRANGE", "ZSCORE", "ZCARD", "ZREM",
    "INFO", "TIME", "RANDOMKEY",
}

FORBIDDEN_RE = __import__("re").compile(
    r"(FLUSH|CONFIG|SHUTDOWN|DEBUG|EVAL|SCRIPT|MONITOR|SAVE|BGSAVE|REPLICAOF|SLAVEOF|"
    r"CLUSTER|ACL|MODULE|MIGRATE|RESTORE|RESET)",
    __import__("re").IGNORECASE,
)

HELP = f"""### Redis tool
Usage: `@redis <command>` — runs against db {DB} on {HOST}:{PORT}.

| Command | Example |
|---|---|
| GET / SET | `@redis GET deploy:version` · `@redis SET deploy:version v2.4.1` |
| Hash | `@redis HGETALL team:oncall` |
| Keys | `@redis KEYS *` |
| Counters | `@redis INCR queue:depth` |
| TTL | `@redis TTL release:window` |

Demo keys are seeded on first use. Destructive/admin commands are blocked."""


def tokenize(text: str) -> list[str]:
    tokens: list[str] = []
    current = ""
    quote = None
    escaped = False
    for char in text:
        if escaped:
            current += char
            escaped = False
        elif char == "\\":
            escaped = True
        elif quote:
            if char == quote:
                quote = None
            else:
                current += char
        elif char in ("'", '"'):
            quote = char
        elif char.isspace():
            if current:
                tokens.append(current)
                current = ""
        else:
            current += char
    if current:
        tokens.append(current)
    return tokens


def redis(args: list[str], timeout: float = 6.0) -> tuple[str, str, int]:
    binary = shutil.which("redis-cli")
    if not binary:
        return "", "redis-cli not found in PATH.", 127
    try:
        env = os.environ.copy()
        if PASSWORD:
            env["REDISCLI_AUTH"] = PASSWORD
        completed = subprocess.run(
            [binary, "-h", HOST, "-p", PORT, "-n", DB, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            env=env,
        )
        return completed.stdout, completed.stderr, completed.returncode
    except subprocess.TimeoutExpired:
        return "", f"redis-cli timed out after {timeout}s.", 124


def ensure_seed() -> None:
    stdout, stderr, code = redis(["PING"])
    if code != 0:
        raise RuntimeError(
            f"Redis is not reachable at {HOST}:{PORT}. "
            "Start it with `redis-server --daemonize yes` or set REDIS_HOST/REDIS_PORT."
        )
    seed = [
        ("deploy:version", "v2.4.0"),
        ("deploy:env", "staging"),
        ("build:status", "passing"),
        ("build:number", "482"),
        ("feature:search_v2", "true"),
        ("queue:depth", "3"),
        ("incident:open", "0"),
        ("release:window", "18:00-19:30 UTC"),
    ]
    for key, value in seed:
        redis(["SET", key, value, "NX"])
    exists_out = redis(["EXISTS", "team:oncall"])[0].strip()
    if exists_out == "0":
        redis(["HSET", "team:oncall", "primary", "iris", "backup", "bob", "escalation", "dave"])


def format_result(command: str, output: str) -> str:
    trimmed = output.strip()
    if command == "HGETALL" and trimmed:
        lines = [line for line in trimmed.split("\n") if line != ""]
        rows = []
        for index in range(0, len(lines), 2):
            rows.append(f"{lines[index]} = {lines[index + 1] if index + 1 < len(lines) else ''}")
        return "\n".join(rows)
    if command in ("KEYS", "SMEMBERS"):
        lines = [line for line in trimmed.split("\n") if line]
        return "\n".join(f"- `{line}`" for line in lines) if lines else "(empty)"
    if command == "PING" and trimmed == "PONG":
        return "PONG — Redis is alive."
    return trimmed or "(empty)"


def main() -> int:
    raw = (os.environ.get("ALLCHAT_COMMAND") or "").strip()
    if not raw or raw.lower() in ("help", "help?"):
        print(HELP)
        return 0

    tokens = tokenize(raw)
    command = (tokens[0] if tokens else "").upper()

    if FORBIDDEN_RE.search(command) or command not in ALLOWED:
        print(
            f'Command "{command}" is not allowed by the AllChat Redis tool. '
            "Try `@redis help` for the supported set.",
            file=__import__("sys").stderr,
        )
        return 2

    try:
        ensure_seed()
    except RuntimeError as error:
        print(str(error), file=__import__("sys").stderr)
        return 1

    stdout, stderr, code = redis(tokens)
    if code != 0:
        print(stderr.strip() or f"redis-cli exited with {code}", file=__import__("sys").stderr)
        return code
    print(format_result(command, stdout))
    if command == "INFO":
        import re

        used = re.search(r"used_memory_human:([^\r\n]+)", stdout)
        clients = re.search(r"connected_clients:([^\r\n]+)", stdout)
        if used or clients:
            print(f"\n_memory {used.group(1) if used else '?'} · clients {clients.group(1) if clients else '?'}_")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

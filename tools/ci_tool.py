#!/usr/bin/env python3
"""Mock CI/CD tool participant. State lives in data/ci-state.json."""

from __future__ import annotations

import contextlib
import json
import os
import pathlib
import random
import re
import time

try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX
    fcntl = None

PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA_DIR = pathlib.Path(os.environ.get("ALLCHAT_DATA_DIR") or (PROJECT_ROOT / "data"))
STATE_FILE = DATA_DIR / "ci-state.json"

HELP = """### CI tool
Mock pipeline for the demo. Usage: `@ci <command>`.

| Command | Example |
|---|---|
| status | `@ci status` |
| queue | `@ci queue` |
| build | `@ci build main` |
| deploy | `@ci deploy staging` |
| logs | `@ci logs last` |"""


def tokenize(text: str) -> list[str]:
    return [token.strip("'\"") for token in re.findall(r'(?:[^\s"\']+|"[^"]*"|\'[^\']*\')+', text)]


def load_state() -> dict:
    try:
        return json.loads(STATE_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        now = int(time.time() * 1000)
        return {
            "nextBuild": 482,
            "builds": [
                {"id": 481, "branch": "main", "status": "passed", "duration": "5m48s", "finishedAt": now - 3 * 3_600_000},
                {"id": 480, "branch": "release/2.4", "status": "passed", "duration": "6m02s", "finishedAt": now - 8 * 3_600_000},
            ],
            "deployments": [
                {"env": "staging", "build": 481, "status": "success", "at": now - int(2.5 * 3_600_000)},
                {"env": "production", "build": 479, "status": "success", "at": now - 26 * 3_600_000},
            ],
            "queue": [],
        }


@contextlib.contextmanager
def state_lock():
    """Serialise read-modify-write cycles across concurrent invocations."""
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    if fcntl is None:
        yield
        return
    with open(DATA_DIR / "ci-state.lock", "a+", encoding="utf-8") as handle:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def save_state(state: dict) -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    tmp = STATE_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, indent=2), encoding="utf-8")
    os.replace(tmp, STATE_FILE)


def ago(timestamp: int | None) -> str:
    minutes = round((int(time.time() * 1000) - (timestamp or int(time.time() * 1000))) / 60_000)
    if minutes < 1:
        return "just now"
    if minutes < 60:
        return f"{minutes} min ago"
    return f"{round(minutes / 60)} h ago"


def status_report(state: dict) -> str:
    last = state["builds"][0] if state.get("builds") else {}
    deployments = state.get("deployments") or [{}]
    last_deploy = deployments[0]
    queue = state.get("queue") or []
    return "\n".join(
        [
            f"**Pipeline #{last.get('id', '—')}** · `{last.get('branch', 'main')}` · "
            f"{'✅ passed' if last.get('status') == 'passed' else '❌ failed'} "
            f"in {last.get('duration', '—')} ({ago(last.get('finishedAt'))})",
            "",
            "| stage | result |",
            "|---|---|",
            "| build | ✅ |",
            "| unit | ✅ 1,204 tests |",
            "| e2e | ✅ 86 tests |",
            "| image push | ✅ |",
            "",
            f"Last deploy: **{last_deploy.get('env', '—')}** ← #{last_deploy.get('build', '—')} "
            f"({ago(last_deploy.get('at'))})",
            f"Queue: {', '.join('#' + str(b['id']) for b in queue) if queue else 'empty'}",
        ]
    )


def run_command(tokens: list[str], command: str, arg: str | None) -> int:
    state = load_state()

    if command == "help":
        print(HELP)
    elif command == "status":
        print(status_report(state))
    elif command == "queue":
        queue = state.get("queue") or []
        print(
            "\n".join(f"- #{b['id']} `{b['branch']}` ({b['status']})" for b in queue)
            if queue
            else "Queue is empty."
        )
    elif command == "build":
        branch = arg or "main"
        if not re.fullmatch(r"[a-zA-Z0-9._/-]+", branch):
            print("Invalid branch name.", file=__import__("sys").stderr)
            return 1
        next_id = state.get("nextBuild")
        if not isinstance(next_id, int) or next_id < 1:
            builds = state.get("builds") or []
            next_id = max((b.get("id") or 0 for b in builds if isinstance(b, dict)), default=0) + 1
        build = {
            "id": next_id,
            "branch": branch,
            "status": "passed",
            "duration": f"{4 + random.randint(0, 3)}m{random.randint(0, 59):02d}s",
            "finishedAt": int(time.time() * 1000),
        }
        state["nextBuild"] = next_id + 1
        state["builds"] = [build, *state.get("builds", [])][:20]
        save_state(state)
        print(
            f"Started build **#{build['id']}** on `{branch}`.\n\n"
            f"✅ Passed in {build['duration']} · 1,204 unit · 86 e2e · image pushed."
        )
    elif command == "deploy":
        env = (arg or "staging").lower()
        if env not in ("staging", "production", "dev"):
            print("Environment must be staging, production or dev.", file=__import__("sys").stderr)
            return 1
        if env == "production":
            print("⛔ Production deploys need a human approval. Ask @dave to approve the release.")
            return 0
        builds = state.get("builds") or []
        if not builds:
            print("No build is available to deploy. Run `@ci build <branch>` first.", file=__import__("sys").stderr)
            return 1
        build = builds[0]
        state.setdefault("deployments", []).insert(
            0, {"env": env, "build": build["id"], "status": "success", "at": int(time.time() * 1000)}
        )
        save_state(state)
        print(f"🚀 Deployed **#{build['id']}** (`{build['branch']}`) to **{env}** · health check passed.")
    elif command == "logs":
        which = arg or "last"
        builds = state.get("builds") or []
        build = (builds[0] if builds else None) if which == "last" else next(
            (b for b in builds if str(b["id"]) == which), None
        )
        if not build:
            print(f'No build "{which}". Try @ci status.', file=__import__("sys").stderr)
            return 1
        print(
            "\n".join(
                [
                    "```",
                    f"build #{build['id']}  branch={build['branch']}  status={build['status']}",
                    "[1/5] install      ok   11.2s",
                    "[2/5] typecheck    ok    8.4s",
                    "[3/5] unit tests   ok   42.1s  (1204 passed)",
                    "[4/5] e2e tests    ok   96.3s  (86 passed)",
                    "[5/5] image push   ok   18.7s",
                    "```",
                ]
            )
        )
    else:
        print(f'Unknown CI command "{command}". Try `@ci help`.', file=__import__("sys").stderr)
        return 2
    return 0


def main() -> int:
    raw = (os.environ.get("ALLCHAT_COMMAND") or "").strip()
    tokens = tokenize(raw)
    command = (tokens[0] if tokens else "status").lower()
    arg = tokens[1] if len(tokens) > 1 else None
    with state_lock():
        return run_command(tokens, command, arg)


if __name__ == "__main__":
    raise SystemExit(main())

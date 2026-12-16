"""Demo dataset: a five-person product team, three tools and a short conversation."""

from __future__ import annotations

import time

from shared.util import hash_password

HOUR = 3_600_000


def _agent_config(opencode: dict | None, directory: str, trigger: str = "mention", enabled: bool = True) -> dict:
    return {
        "enabled": enabled,
        "url": (opencode or {}).get("url") or "",
        "username": (opencode or {}).get("username") or "opencode",
        "password": (opencode or {}).get("password") or "",
        "model": None,
        "agentID": None,
        "directory": directory or None,
        "trigger": trigger,
        "sessions": {},
    }


def create_seed(project_root: str, opencode: dict | None = None, tool_python: str = "python3") -> dict:
    """Build the demo store. Shapes match the wire contract exactly."""
    t = int(time.time() * 1000)

    def tool_cmd(script: str) -> str:
        return f"{tool_python} tools/{script}"

    users = [
        {
            "id": "u_alice",
            "handle": "alice",
            "displayName": "Alice Chen",
            "kind": "human",
            "role": "Frontend Engineer",
            "description": "Owns the web client and design system.",
            "avatar": {"emoji": "🦊", "color": "#7c5cff"},
            "status": "online",
            "createdAt": t - 30 * 24 * HOUR,
            "agent": _agent_config(opencode, project_root, "mention"),
        },
        {
            "id": "u_bob",
            "handle": "bob",
            "displayName": "Bob Li",
            "kind": "human",
            "role": "Backend Engineer",
            "description": "APIs, search, and the deploy pipeline.",
            "avatar": {"emoji": "🐼", "color": "#2f80ed"},
            "status": "online",
            "createdAt": t - 30 * 24 * HOUR,
            "agent": _agent_config(opencode, project_root, "mention"),
        },
        {
            "id": "u_carol",
            "handle": "carol",
            "displayName": "Carol Wu",
            "kind": "human",
            "role": "QA Engineer",
            "description": "Release quality and test automation.",
            "avatar": {"emoji": "🐧", "color": "#f2994a"},
            "status": "online",
            "createdAt": t - 28 * 24 * HOUR,
            "agent": _agent_config(opencode, project_root, "mention"),
        },
        {
            "id": "u_dave",
            "handle": "dave",
            "displayName": "Dave Park",
            "kind": "human",
            "role": "Team Lead",
            "description": "Keeps the release train on time.",
            "avatar": {"emoji": "🦉", "color": "#27ae60"},
            "status": "away",
            "createdAt": t - 32 * 24 * HOUR,
            "agent": _agent_config(opencode, project_root, "off"),
        },
        {
            "id": "u_iris",
            "handle": "iris",
            "displayName": "Iris Zhou",
            "kind": "human",
            "role": "IT Operations",
            "description": "Hosts, deployments, and on-call.",
            "avatar": {"emoji": "🐳", "color": "#eb5757"},
            "status": "online",
            "createdAt": t - 26 * 24 * HOUR,
            "agent": _agent_config(opencode, project_root, "mention"),
        },
        {
            "id": "u_redis",
            "handle": "redis",
            "displayName": "Redis",
            "kind": "tool",
            "ownerId": "u_alice",
            "role": "Tool · Key-value store",
            "description": "Query and update the team Redis instance.",
            "avatar": {"emoji": "🧰", "color": "#d63b2f"},
            "status": "online",
            "createdAt": t - 20 * 24 * HOUR,
            "tool": {
                "command": tool_cmd("redis_tool.py"),
                "cwd": project_root,
                "timeoutMs": 15_000,
                "description": "Redis on 127.0.0.1:6379. Try: GET deploy:version, KEYS *, HGETALL team:oncall.",
            },
        },
        {
            "id": "u_ops",
            "handle": "ops",
            "displayName": "Ops",
            "kind": "tool",
            "ownerId": "u_alice",
            "role": "Tool · Host operations",
            "description": "Read-only host checks: uptime, disk, memory, ports.",
            "avatar": {"emoji": "🖥️", "color": "#4f4f4f"},
            "status": "online",
            "createdAt": t - 20 * 24 * HOUR,
            "tool": {
                "command": tool_cmd("ops_tool.py"),
                "cwd": project_root,
                "timeoutMs": 15_000,
                "description": "Try: uptime, disk, mem, ports, ping 1.1.1.1.",
            },
        },
        {
            "id": "u_ci",
            "handle": "ci",
            "displayName": "CI",
            "kind": "tool",
            "ownerId": "u_alice",
            "role": "Tool · Build pipeline",
            "description": "Mock CI/CD pipeline for the demo.",
            "avatar": {"emoji": "🚦", "color": "#9b51e0"},
            "status": "online",
            "createdAt": t - 20 * 24 * HOUR,
            "tool": {
                "command": tool_cmd("ci_tool.py"),
                "cwd": project_root,
                "timeoutMs": 15_000,
                "description": "Try: status, build main, deploy staging.",
            },
        },
    ]

    rooms = [
        {
            "id": "r_dev",
            "name": "allchat-dev",
            "type": "group",
            "topic": "Product team · ships the web app",
            "memberIds": [user["id"] for user in users if user["kind"] == "human"],
            "createdBy": "u_dave",
            "createdAt": t - 21 * 24 * HOUR,
            "updatedAt": t - 2 * HOUR,
        },
        {
            "id": "r_release",
            "name": "release-room",
            "type": "group",
            "topic": "Release 2.4.1 · freeze at 18:00",
            "memberIds": ["u_dave", "u_alice", "u_bob", "u_carol", "u_iris"],
            "createdBy": "u_dave",
            "createdAt": t - 6 * 24 * HOUR,
            "updatedAt": t - 5 * HOUR,
        },
        {
            "id": "r_dm_alice_bob",
            "name": "Alice Chen & Bob Li",
            "type": "dm",
            "topic": "Direct message",
            "memberIds": ["u_alice", "u_bob"],
            "createdBy": "u_alice",
            "createdAt": t - 10 * 24 * HOUR,
            "updatedAt": t - 3 * HOUR,
        },
        {
            "id": "r_alice_tools",
            "name": "My tools",
            "type": "group",
            "topic": "Alice’s private tools — only the owner can see and run them",
            "memberIds": ["u_redis", "u_ops", "u_ci"],
            "createdBy": "u_alice",
            "createdAt": t - 15 * 24 * HOUR,
            "updatedAt": t - 20 * 60_000,
        },
    ]

    def msg(room_id: str, author_id: str, text: str, minute_offset: int, kind: str = "human", meta: dict | None = None) -> dict:
        return {
            "id": f"m_seed_{room_id}_{minute_offset}_{author_id}",
            "roomId": room_id,
            "authorId": author_id,
            "kind": kind,
            "text": text,
            "createdAt": t - minute_offset * 60_000,
            "mentions": [],
            "parentId": None,
            "depth": 0,
            "chainId": f"c_seed_{room_id}_{minute_offset}",
            "responders": [],
            "meta": {"seeded": True, **(meta or {})},
        }

    messages = {
        "r_dev": [
            msg("r_dev", "u_dave", "Morning team. **Release 2.4.1** freeze is at 18:00 today.", 185),
            msg("r_dev", "u_iris", "Hosts are patched. `api-01` and `api-02` are on the new kernel.", 170),
            msg("r_dev", "u_bob", "Staging search is slower than usual. Carol, can you reproduce?", 142),
            msg("r_dev", "u_carol", "Yes — p95 went from 240 ms to 1.8 s after the index rebuild. Writing it up.", 138),
            msg("r_dev", "u_alice", "I can ship the empty-state banner while you dig in.", 120),
            msg(
                "r_dev",
                "u_bob",
                "Agent is looking at the index size now.\n\n| env | p95 |\n|---|---|\n| prod | 260 ms |\n| staging | 1.8 s |",
                96,
            ),
            msg(
                "r_dev",
                "u_bob",
                "Staging p95 is **1.8 s** because the rebuild left the optimizer stats stale. "
                "`ANALYZE` is running; should be back under 300 ms in ~10 minutes.",
                94,
                "agent",
                {"viaAgent": True, "agentName": "Bob’s agent", "model": {"providerID": "deepseek", "modelID": "deepseek-flash"}},
            ),
            msg("r_dev", "u_alice", "Makes sense. I’ll take the banner and the release note entry.", 70),
            msg("r_dev", "u_carol", "Regression suite is green except the search latency check. Re-running after ANALYZE.", 35),
        ],
        "r_release": [
            msg("r_release", "u_dave", "Checklist for 2.4.1 is pinned in the wiki. Only blocker: search p95.", 300),
            msg("r_release", "u_bob", "ANALYZE is running on staging. Checking the pipeline next.", 240),
            msg("r_release", "u_iris", "Once staging is green I’ll promote the image.", 180),
        ],
        "r_alice_tools": [
            msg("r_alice_tools", "u_alice", "My private tool shelf — only I can see and run these tools.", 28),
            msg("r_alice_tools", "u_alice", "@redis GET deploy:version", 27),
            msg(
                "r_alice_tools",
                "u_redis",
                "v2.4.0",
                26,
                "tool",
                {"tool": {"command": "GET deploy:version", "exitCode": 0, "durationMs": 8}},
            ),
            msg("r_alice_tools", "u_alice", "@ci status", 25),
            msg(
                "r_alice_tools",
                "u_ci",
                "pipeline **#482** · main · ✅ passed in 6m12s\n- build ✅\n- unit ✅ (1,204)\n- e2e ✅ (86)\n- image pushed ✅",
                24,
                "tool",
                {"tool": {"command": "status", "exitCode": 0, "durationMs": 12}},
            ),
            msg("r_alice_tools", "u_alice", "@ops disk", 23),
            msg(
                "r_alice_tools",
                "u_ops",
                "`/dev/sda1`  61% used (412G / 720G) · `/data` 38% used",
                22,
                "tool",
                {"tool": {"command": "disk", "exitCode": 0, "durationMs": 25}},
            ),
            msg(
                "r_alice_tools",
                "u_alice",
                "Rollout snapshot:\n\n| env | version |\n|---|---|\n| prod | 2.4.0 |\n| staging | 2.4.1 |",
                21,
            ),
        ],
        "r_dm_alice_bob": [
            msg("r_dm_alice_bob", "u_alice", "Do you have the API schema for the new filter endpoint?", 210),
            msg(
                "r_dm_alice_bob",
                "u_bob",
                "Pushing it now. `GET /api/v2/filters?scope=team` — response is `{ items, cursor }`.",
                205,
            ),
            msg("r_dm_alice_bob", "u_alice", "Perfect, wiring the picker against it.", 190),
        ],
    }

    demo_password = hash_password("allchat")
    for user in users:
        if user["kind"] == "human":
            user["passwordHash"] = demo_password
    rooms[0]["isGeneral"] = True

    return {
        "version": 1,
        "meta": {
            "createdAt": t,
            "name": "AllChat demo workspace",
            "seedVersion": 1,
            "opencodeDetected": bool(opencode),
        },
        "users": users,
        "rooms": rooms,
        "messages": messages,
    }

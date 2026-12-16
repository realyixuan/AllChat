"""Store tests: migration of old tool commands, atomic writes, permissions."""

from __future__ import annotations

import asyncio
import json
import os
import pathlib
import stat
import tempfile
import unittest

from server.store import Store


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.data_dir = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def write_store(self, data: dict) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "store.json").write_text(json.dumps(data), encoding="utf-8")

    def base_data(self) -> dict:
        return {
            "version": 1,
            "meta": {},
            "users": [
                {
                    "id": "u_redis",
                    "handle": "redis",
                    "displayName": "Redis",
                    "kind": "tool",
                    "tool": {"command": "node tools/redis-tool.mjs", "cwd": "/x", "timeoutMs": 15000},
                },
                {
                    "id": "u_ci",
                    "handle": "ci",
                    "displayName": "CI",
                    "kind": "tool",
                    "tool": {"command": "python3 tools/ci_tool.py", "cwd": "/x", "timeoutMs": 15000},
                },
            ],
            "rooms": [],
            "messages": {},
        }

    def test_migrates_node_tool_commands(self):
        self.write_store(self.base_data())
        store = asyncio.run(Store(self.data_dir, self.data_dir).init())
        commands = {user["id"]: user["tool"]["command"] for user in store.users}
        self.assertEqual(commands["u_redis"], "python3 tools/redis_tool.py")
        # Already-Python commands are untouched.
        self.assertEqual(commands["u_ci"], "python3 tools/ci_tool.py")

    def test_persists_atomically_with_0600(self):
        self.write_store(self.base_data())
        store = asyncio.run(Store(self.data_dir, self.data_dir).init())
        asyncio.run(store.flush())
        path = self.data_dir / "store.json"
        mode = stat.S_IMODE(os.stat(path).st_mode)
        self.assertEqual(mode, 0o600)
        self.assertFalse((self.data_dir / "store.json.tmp").exists())

    def test_seeds_when_missing(self):
        store = asyncio.run(Store(self.data_dir, self.data_dir).init())
        self.assertEqual(len(store.users), 8)
        self.assertEqual(len(store.rooms), 4)
        self.assertTrue((self.data_dir / "store.json").exists())
        # Seeded tools are private to Alice, and human rooms never mix tools.
        tools = [user for user in store.users if user.get("kind") == "tool"]
        self.assertTrue(tools)
        self.assertTrue(all(tool.get("ownerId") == "u_alice" for tool in tools))
        tools_room = next(room for room in store.rooms if room["id"] == "r_alice_tools")
        self.assertEqual(tools_room["createdBy"], "u_alice")
        self.assertTrue(all(member.startswith("u_") for member in tools_room["memberIds"]))
        self.assertTrue(isinstance(tools_room["memberIds"], list))

    def test_migrates_tool_ownership_and_mixed_rooms(self):
        data = self.base_data()
        data["users"].insert(
            0,
            {
                "id": "u_alice",
                "handle": "alice",
                "displayName": "Alice",
                "kind": "human",
            },
        )
        data["rooms"] = [
            {
                "id": "r_mixed",
                "name": "mixed",
                "type": "group",
                "memberIds": ["u_alice", "u_redis", "u_ci"],
                "createdBy": "u_alice",
            }
        ]
        data["messages"] = {
            "r_mixed": [
                {"id": "m1", "roomId": "r_mixed", "authorId": "u_redis", "text": "tool"},
                {"id": "m2", "roomId": "r_mixed", "authorId": "u_alice", "text": "human"},
            ]
        }
        self.write_store(data)
        store = asyncio.run(Store(self.data_dir, self.data_dir).init())
        owners = {user["id"]: user.get("ownerId") for user in store.users if user["kind"] == "tool"}
        self.assertEqual(owners, {"u_redis": "u_alice", "u_ci": "u_alice"})
        room = store.room_by_id("r_mixed")
        self.assertEqual(room["memberIds"], ["u_alice"])
        self.assertEqual([m["id"] for m in store.messages_for("r_mixed")], ["m2"])


if __name__ == "__main__":
    unittest.main()

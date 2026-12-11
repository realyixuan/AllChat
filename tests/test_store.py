"""Store tests: migration of old tool commands, atomic writes, permissions."""

from __future__ import annotations

import asyncio
import json
import os
import pathlib
import stat
import tempfile
import unittest

from allchat.store import Store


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
        self.assertEqual(len(store.rooms), 3)
        self.assertTrue((self.data_dir / "store.json").exists())


if __name__ == "__main__":
    unittest.main()

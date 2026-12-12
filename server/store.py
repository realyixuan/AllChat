"""JSON persistence for the relay.

The store keeps everything in memory and writes an atomic, 0600-permission
JSON file with a short debounce, exactly like the previous implementation, so a
message burst does not turn into a burst of disk writes.
"""

from __future__ import annotations

import asyncio
import json
import os
import pathlib
import re
from typing import Any

from shared.config import MAX_MESSAGES_PER_ROOM
from server.seed import create_seed
from shared.util import hash_password, new_session_token, now_ms


class Store:
    def __init__(
        self,
        data_dir: pathlib.Path,
        project_root: pathlib.Path,
        *,
        opencode: dict | None = None,
        seed: bool = True,
    ) -> None:
        self.data_dir = pathlib.Path(data_dir)
        self.project_root = pathlib.Path(project_root)
        self.path = self.data_dir / "store.json"
        self.opencode = opencode
        self.should_seed = seed
        self.data: dict[str, Any] = {}
        self._flush_task: asyncio.Task | None = None
        self._lock = asyncio.Lock()

    async def init(self) -> "Store":
        self.data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            raw = self.path.read_text(encoding="utf-8")
            self.data = json.loads(raw)
        except FileNotFoundError:
            if not self.should_seed:
                raise RuntimeError("Store file missing and seeding disabled")
            self.data = create_seed(str(self.project_root), self.opencode)
            seeded = True
        else:
            seeded = False

        self.data.setdefault("users", [])
        self.data.setdefault("rooms", [])
        self.data.setdefault("messages", {})
        self.data.setdefault("meta", {})
        self.data.setdefault("sessions", {})
        changed = self._migrate_tool_commands()
        changed = self._migrate_tenancy() or changed
        if changed or seeded:
            await self.flush()
        return self

    def _migrate_tool_commands(self) -> bool:
        """Rewrite `node tools/x-tool.mjs` to the Python tool of the same name.

        Older stores predate the Python rewrite. Migrating in place keeps chat
        history instead of forcing an operator to delete their data directory.
        """
        changed = False
        pattern = re.compile(r"^node\s+tools/([a-z0-9]+)-tool\.mjs$")
        for user in self.data.get("users", []):
            tool = user.get("tool") or {}
            command = tool.get("command") or ""
            match = pattern.match(command.strip())
            if match:
                tool["command"] = f"python3 tools/{match.group(1)}_tool.py"
                user["tool"] = tool
                changed = True
        return changed

    def _migrate_tenancy(self) -> bool:
        """Normalise older stores: drop the retired team code, seed credentials.

        The relay used to partition participants by team code. That model is gone:
        every account shares one workspace, so the field is removed on load.
        """
        changed = False
        for user in self.data.get("users", []):
            if "teamCode" in user:
                user.pop("teamCode", None)
                changed = True
            if user.get("kind") == "human" and "passwordHash" not in user:
                user["passwordHash"] = hash_password("allchat")
                changed = True
        for room in self.data.get("rooms", []):
            if "teamCode" in room:
                room.pop("teamCode", None)
                changed = True
        for messages in self.data.get("messages", {}).values():
            if isinstance(messages, list):
                for item in messages:
                    if "teamCode" in item:
                        item.pop("teamCode", None)
                        changed = True
        # The general room is the one room everyone belongs to. Older stores can
        # have a partial member list after renames/registrations; normalise it.
        all_ids = [user["id"] for user in self.data.get("users", [])]
        for room in self.data.get("rooms", []):
            if room.get("type") == "group" and room.get("isGeneral"):
                if room.get("memberIds") != all_ids:
                    room["memberIds"] = list(all_ids)
                    changed = True
        return changed

    async def reset(self) -> None:
        self.data = create_seed(str(self.project_root), self.opencode)
        await self.flush()

    # -- reads ------------------------------------------------------------
    @property
    def users(self) -> list[dict]:
        return self.data["users"]

    @property
    def rooms(self) -> list[dict]:
        return self.data["rooms"]

    def user_by_id(self, user_id: str | None) -> dict | None:
        return next((user for user in self.users if user["id"] == user_id), None)

    def user_by_handle(self, handle: str | None) -> dict | None:
        needle = (handle or "").lower()
        return next((user for user in self.users if user["handle"].lower() == needle), None)

    def room_by_id(self, room_id: str | None) -> dict | None:
        return next((room for room in self.rooms if room["id"] == room_id), None)

    def messages_for(self, room_id: str) -> list[dict]:
        return self.data["messages"].get(room_id, [])

    def last_message(self, room_id: str) -> dict | None:
        messages = self.messages_for(room_id)
        return messages[-1] if messages else None

    def room_summaries(self) -> list[dict]:
        return [{**room, "lastMessage": self.last_message(room["id"])} for room in self.rooms]

    def find_dm(self, user_a: str, user_b: str) -> dict | None:
        for room in self.rooms:
            members = room.get("memberIds") or []
            if room.get("type") != "dm":
                continue
            if user_a == user_b:
                if members == [user_a]:
                    return room
            elif len(members) == 2 and user_a in members and user_b in members:
                return room
        return None

    def find_message(self, room_id: str, message_id: str | None) -> dict | None:
        return next((m for m in self.messages_for(room_id) if m["id"] == message_id), None)

    # -- writes -----------------------------------------------------------
    def add_user(self, user: dict) -> dict:
        self.users.append(user)
        self.save()
        return user

    def update_user(self, user_id: str, patch: dict) -> dict | None:
        user = self.user_by_id(user_id)
        if not user:
            return None
        user.update(patch)
        self.save()
        return user

    def remove_user(self, user_id: str) -> bool:
        before = len(self.users)
        self.data["users"] = [user for user in self.users if user["id"] != user_id]
        if len(self.data["users"]) == before:
            return False
        for room in self.rooms:
            room["memberIds"] = [member for member in room.get("memberIds") or [] if member != user_id]
        self.save()
        return True

    def add_room(self, room: dict) -> dict:
        self.rooms.append(room)
        self.data["messages"].setdefault(room["id"], [])
        self.save()
        return room

    def update_room(self, room_id: str, patch: dict) -> dict | None:
        room = self.room_by_id(room_id)
        if not room:
            return None
        room.update(patch)
        room["updatedAt"] = now_ms()
        self.save()
        return room

    def remove_room(self, room_id: str) -> bool:
        before = len(self.rooms)
        self.data["rooms"] = [room for room in self.rooms if room["id"] != room_id]
        if len(self.data["rooms"]) == before:
            return False
        self.data["messages"].pop(room_id, None)
        self.save()
        return True

    def add_message(self, message: dict) -> dict:
        room_id = message["roomId"]
        bucket = self.data["messages"].setdefault(room_id, [])
        bucket.append(message)
        if len(bucket) > MAX_MESSAGES_PER_ROOM:
            del bucket[: len(bucket) - MAX_MESSAGES_PER_ROOM]
        room = self.room_by_id(room_id)
        if room:
            room["updatedAt"] = message["createdAt"]
            room["lastMessageAt"] = message["createdAt"]
        self.save()
        return message

    # -- sessions ---------------------------------------------------------
    def create_session(self, user_id: str, ttl_ms: int = 7 * 24 * 3600 * 1000) -> str:
        token = new_session_token()
        self.data["sessions"][token] = {"userId": user_id, "expiresAt": now_ms() + ttl_ms}
        self.save()
        return token

    def session_user(self, token: str | None) -> dict | None:
        if not token:
            return None
        entry = self.data.get("sessions", {}).get(token)
        if not entry:
            return None
        if entry.get("expiresAt", 0) < now_ms():
            self.data["sessions"].pop(token, None)
            self.save()
            return None
        return self.user_by_id(entry.get("userId"))

    def delete_session(self, token: str | None) -> None:
        if token and token in self.data.get("sessions", {}):
            self.data["sessions"].pop(token, None)
            self.save()

    def prune_sessions(self) -> int:
        now = now_ms()
        stale = [token for token, entry in self.data.get("sessions", {}).items() if entry.get("expiresAt", 0) < now]
        for token in stale:
            self.data["sessions"].pop(token, None)
        return len(stale)

    # -- persistence ------------------------------------------------------
    def save(self) -> None:
        """Schedule a debounced flush (150 ms), matching the previous store."""
        if self._flush_task and not self._flush_task.done():
            return
        loop = asyncio.get_event_loop()
        self._flush_task = loop.create_task(self._delayed_flush())

    async def _delayed_flush(self) -> None:
        await asyncio.sleep(0.15)
        await self.flush()

    async def flush(self) -> None:
        async with self._lock:
            payload = json.dumps(self.data, indent=2, ensure_ascii=False)
            self.data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp = self.path.with_suffix(".json.tmp")
            tmp.write_text(payload, encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(self.path)
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                pass

    async def close(self) -> None:
        task = self._flush_task
        if task and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        await self.flush()

"""Client-node agent/tool runtime.

Each logged-in user session can have a ``UserRuntime`` in the client node. It
connects outbound to the relay WebSocket, observes room messages, decides which
of its owner's agents/tools should act (``client.runtime_router``), executes
tools locally and OpenCode turns locally, and posts resulting messages/events
back to the relay. The relay only stores/switches messages and routes events.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import pathlib
import re
import time
from typing import Any
from urllib.parse import quote, urlsplit, urlunsplit

import httpx
import websockets

from client.opencode import (
    OpencodeClient,
    OpencodeError,
    build_agent_prompt,
    build_tool_builder_prompt,
    build_tool_fixer_prompt,
    is_no_reply,
    parse_tool_creation_reply,
    summarize_models,
)
from client.runtime_router import plan_dispatch
from client.tools import format_tool_output, run_tool_script
from shared.config import MAX_HOPS, MAX_TEXT, PROJECT_ROOT
from shared.messaging import strip_mentions, tool_command_line
from shared.util import new_id, now_ms, parse_model_ref, shell_quote, truncate

log = logging.getLogger("allchat.client.runtime")

CLIENT_TOKEN_HEADER = "x-allchat-client"


def user_tools_dir(data_dir: pathlib.Path, user_id: str) -> pathlib.Path:
    """Per-user directory on the client node where tool scripts are saved."""
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", str(user_id or "unknown")).strip("_") or "unknown"
    path = pathlib.Path(data_dir) / "users" / safe / "tools"
    path.mkdir(parents=True, exist_ok=True)
    return path


class RuntimeApiError(Exception):
    def __init__(self, message: str, status: int = 400, tag: str | None = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.tag = tag


def ws_header_kwargs(headers: dict | None) -> dict:
    if not headers:
        return {}
    try:
        major = int(websockets.__version__.split(".")[0])
    except (AttributeError, ValueError):
        major = 0
    pairs = list(headers.items())
    return {"additional_headers": pairs} if major >= 14 else {"extra_headers": pairs}


class RuntimeManager:
    """Owns persistent sessions and one UserRuntime per logged-in session."""

    def __init__(self, *, relay: str, client_token: str = "", data_dir: pathlib.Path | None = None):
        self.relay = relay.rstrip("/")
        self.client_token = client_token
        self.data_dir = pathlib.Path(data_dir or (PROJECT_ROOT / "data" / "client"))
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.state_file = self.data_dir / "runtime-sessions.json"
        self.state: dict = {"sessions": {}}
        self.runtimes: dict[str, UserRuntime] = {}
        self._by_user: dict[str, UserRuntime] = {}
        self._tokens_by_user: dict[str, list[str]] = {}
        self._loading_lock = asyncio.Lock()

    def tools_dir_for_user(self, user_id: str) -> pathlib.Path:
        return user_tools_dir(self.data_dir, user_id)

    def load_state(self) -> None:
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("sessions"), dict):
                self.state = data
        except (OSError, ValueError):
            self.state = {"sessions": {}}

    def save_state(self) -> None:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.state_file.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.state, indent=2), encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(tmp, 0o600)
        tmp.replace(self.state_file)

    def _entry(self, token: str) -> dict:
        return self.state.setdefault("sessions", {}).setdefault(
            token, {"userId": "", "handle": "", "agentSessions": {}}
        )

    def set_agent_session(self, token: str, room_id: str, session_id: str | None) -> None:
        entry = self._entry(token)
        sessions = entry.setdefault("agentSessions", {})
        if session_id:
            sessions[room_id] = session_id
        else:
            sessions.pop(room_id, None)
        self.save_state()

    def get_agent_session(self, token: str, room_id: str) -> str | None:
        return (self._entry(token).get("agentSessions") or {}).get(room_id)

    def clear_agent_sessions(self, token: str, room_id: str | None = None) -> None:
        entry = self._entry(token)
        sessions = entry.setdefault("agentSessions", {})
        if room_id is None:
            sessions.clear()
        else:
            sessions.pop(room_id, None)
        self.save_state()

    async def start(self) -> None:
        self.load_state()
        for token, entry in list(self.state.get("sessions", {}).items()):
            user_id = entry.get("userId")
            if not user_id:
                continue
            await self._start_runtime(token, user_id, entry.get("handle") or "")

    async def stop(self) -> None:
        for runtime in list(self._by_user.values()):
            await runtime.stop()
        self.runtimes.clear()
        self._by_user.clear()
        self._tokens_by_user.clear()

    async def _start_runtime(self, token: str, user_id: str, handle: str = "") -> UserRuntime:
        tokens = self._tokens_by_user.setdefault(user_id, [])
        if token not in tokens:
            tokens.append(token)
        runtime = self._by_user.get(user_id)
        if runtime is None:
            runtime = UserRuntime(
                manager=self,
                relay=self.relay,
                token=token,
                user_id=user_id,
                handle=handle,
                client_token=self.client_token,
            )
            self._by_user[user_id] = runtime
            self.runtimes[token] = runtime
            runtime.start()
            return runtime
        # One runtime per person: extra session tokens share it instead of
        # duplicating agent turns and tool executions.
        runtime.token = token
        if handle:
            runtime.handle = handle
        self.runtimes[token] = runtime
        return runtime

    async def add_session(self, token: str, user_id: str, handle: str = "") -> UserRuntime:
        entry = self._entry(token)
        changed = entry.get("userId") != user_id or (handle and entry.get("handle") != handle)
        entry["userId"] = user_id
        if handle:
            entry["handle"] = handle
        entry.setdefault("agentSessions", {})
        if changed:
            self.save_state()
        runtime = await self._start_runtime(token, user_id, entry.get("handle") or "")
        await runtime.wait_ready(timeout=5.0)
        return runtime

    def remove_session(self, token: str) -> None:
        entry = (self.state.get("sessions") or {}).get(token) or {}
        user_id = entry.get("userId") or ""
        runtime = self.runtimes.pop(token, None)
        if user_id:
            tokens = self._tokens_by_user.get(user_id, [])
            if token in tokens:
                tokens.remove(token)
            if not tokens:
                self._tokens_by_user.pop(user_id, None)
                if runtime is not None and self._by_user.get(user_id) is runtime:
                    self._by_user.pop(user_id, None)
                    runtime.start_stop()
            elif runtime is not None and runtime.token == token:
                runtime.token = tokens[0]
        self.state.get("sessions", {}).pop(token, None)
        self.save_state()

    async def probe_token(self, token: str) -> dict | None:
        headers = {"Cookie": f"allchat_session={token}"}
        if self.client_token:
            headers[CLIENT_TOKEN_HEADER] = self.client_token
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                response = await client.get(f"{self.relay}/api/auth/session", headers=headers)
            if response.status_code != 200:
                return None
            data = response.json()
            return data.get("user") if data.get("authenticated") else None
        except (httpx.HTTPError, ValueError):
            return None

    async def runtime_for_token(self, token: str) -> UserRuntime | None:
        if not token:
            return None
        runtime = self.runtimes.get(token)
        if runtime:
            return runtime
        async with self._loading_lock:
            runtime = self.runtimes.get(token)
            if runtime:
                return runtime
            # Identity always comes from the relay, never from local state: a
            # captured session that has since expired or been revoked must not
            # revive an agent runtime. (Boot-time start() still tolerates a
            # briefly-down relay and reconnects via the WS loop.)
            user = await self.probe_token(token)
            entry = (self.state.get("sessions") or {}).get(token)
            if not user or user.get("kind") != "human":
                if entry:
                    self.state.get("sessions", {}).pop(token, None)
                    self.save_state()
                return None
            return await self.add_session(
                token, user["id"], entry.get("handle") if entry else (user.get("handle") or "")
            )

    async def ensure_from_cookie(self, cookie_header: str | None) -> UserRuntime | None:
        if not cookie_header:
            return None
        token = None
        for part in cookie_header.split(";"):
            name, _, value = part.strip().partition("=")
            if name == "allchat_session" and value:
                token = value
                break
        if not token:
            return None
        return await self.runtime_for_token(token)


class UserRuntime:
    def __init__(
        self,
        *,
        manager: RuntimeManager,
        relay: str,
        token: str,
        user_id: str,
        handle: str = "",
        client_token: str = "",
    ):
        self.manager = manager
        self.relay = relay.rstrip("/")
        self.token = token
        self.user_id = user_id
        self.handle = handle
        self.client_token = client_token
        self.users: dict[str, dict] = {}
        self.rooms: dict[str, dict] = {}
        self.messages: dict[str, dict[str, dict]] = {}
        self.processed_ids: set[str] = set()
        self.processed_order: list[str] = []
        self.executed_tools: dict[str, int] = {}
        self.tool_batches: dict[str, dict] = {}
        self.tool_files: dict[str, pathlib.Path] = {}
        self.events: asyncio.Queue[dict] = asyncio.Queue()
        self.agent_queue: asyncio.Queue[dict] = asyncio.Queue()
        self.active_invocation: dict | None = None
        self.pending_agent_jobs = 0
        self.stop_event = asyncio.Event()
        self.ready_event = asyncio.Event()
        self.task: asyncio.Task | None = None
        self.worker_task: asyncio.Task | None = None
        self.event_task: asyncio.Task | None = None
        self._dispatch_tasks: set[asyncio.Task] = set()
        self.http = httpx.AsyncClient(timeout=30.0)

    # -- lifecycle --------------------------------------------------------
    def start(self) -> None:
        if self.task is None:
            self.task = asyncio.create_task(self._run_forever())

    async def wait_ready(self, timeout: float = 5.0) -> bool:
        try:
            await asyncio.wait_for(self.ready_event.wait(), timeout=timeout)
            return True
        except asyncio.TimeoutError:
            return False

    def start_stop(self) -> None:
        self.stop_event.set()
        for task in (self.task, self.worker_task, self.event_task):
            if task:
                task.cancel()
        for task in list(self._dispatch_tasks):
            task.cancel()

    async def stop(self) -> None:
        self.start_stop()
        with contextlib.suppress(Exception):
            await self.http.aclose()

    def _headers(self) -> dict[str, str]:
        headers = {"Cookie": f"allchat_session={self.token}"}
        if self.client_token:
            headers[CLIENT_TOKEN_HEADER] = self.client_token
        return headers

    async def request(
        self,
        method: str,
        path: str,
        *,
        body: dict | None = None,
        timeout: float = 30.0,
        expect_json: bool = True,
    ) -> Any:
        url = f"{self.relay}{path}"
        headers = self._headers()
        if body is not None:
            headers["Content-Type"] = "application/json"
        try:
            response = await self.http.request(
                method,
                url,
                headers=headers,
                json=body if body is not None else None,
                timeout=timeout,
            )
        except httpx.HTTPError as error:
            raise RuntimeApiError(f"relay unreachable: {error}", 502, "relay") from None
        data: Any = None
        if expect_json:
            try:
                data = response.json()
            except ValueError:
                data = None
        if response.status_code >= 400:
            message = (
                (data or {}).get("error", {}).get("message")
                if isinstance(data, dict)
                else None
            ) or response.reason_phrase or f"Request failed ({response.status_code})"
            tag = (data or {}).get("error", {}).get("tag") if isinstance(data, dict) else None
            raise RuntimeApiError(message, response.status_code, tag)
        return data

    async def emit_event(self, room_id: str, event: dict) -> None:
        payload = {**event, "roomId": room_id}
        try:
            await self.request("POST", "/api/runtime/events", body={"roomId": room_id, "event": payload})
        except Exception as error:  # pragma: no cover - best effort event delivery
            log.debug("runtime event failed: %s", error)

    def _spawn(self, coro) -> None:
        task = asyncio.create_task(coro)
        self._dispatch_tasks.add(task)
        task.add_done_callback(self._dispatch_tasks.discard)

    def _save_owned_tool_scripts(self) -> None:
        for user in self.users.values():
            if user.get("kind") == "tool" and user.get("ownerId") == self.user_id:
                self._save_tool_script(user)

    async def refresh_bootstrap(self) -> None:
        data = await self.request("GET", "/api/bootstrap")
        self.users = {user["id"]: user for user in data.get("users") or []}
        self.rooms = {room["id"]: room for room in data.get("rooms") or []}
        self._save_owned_tool_scripts()

    async def refresh_rooms(self) -> None:
        data = await self.request("GET", "/api/rooms")
        self.rooms = {room["id"]: room for room in data.get("rooms") or []}

    # -- relay websocket ---------------------------------------------------
    async def _run_forever(self) -> None:
        try:
            await self.refresh_bootstrap()
        except Exception as error:
            log.warning("runtime bootstrap failed: %s", error)
        self.worker_task = asyncio.create_task(self._agent_worker())
        self.event_task = asyncio.create_task(self._event_worker())
        retry = 0
        parts = urlsplit(self.relay)
        scheme = "wss" if parts.scheme == "https" else "ws"
        path = (parts.path.rstrip("/") + "/ws") if parts.path else "/ws"
        ws_url = urlunsplit((scheme, parts.netloc, path, "role=runtime", ""))
        while not self.stop_event.is_set():
            try:
                async with websockets.connect(
                    ws_url,
                    open_timeout=10,
                    max_size=None,
                    **ws_header_kwargs(self._headers()),
                ) as ws:
                    retry = 0
                    await ws.send(json.dumps({"type": "hello", "role": "runtime"}))
                    self.ready_event.set()
                    async for raw in ws:
                        if self.stop_event.is_set():
                            return
                        try:
                            event = json.loads(raw)
                        except ValueError:
                            continue
                        self.events.put_nowait(event)
            except asyncio.CancelledError:
                return
            except Exception as error:
                log.debug("runtime ws closed: %s", error)
                if self.stop_event.is_set():
                    return
                await asyncio.sleep(min(8.0, 0.5 * (2 ** retry)))
                retry += 1

    async def _event_worker(self) -> None:
        while not self.stop_event.is_set():
            try:
                event = await self.events.get()
            except asyncio.CancelledError:
                return
            try:
                await self._handle_event(event)
            except asyncio.CancelledError:
                return
            except Exception as error:
                log.exception("runtime event error: %s", error)

    async def _handle_event(self, event: dict) -> None:
        etype = event.get("type")
        if etype == "message":
            message = event.get("message") or {}
            await self._handle_message_event(message)
        elif etype == "room":
            room = event.get("room")
            if isinstance(room, dict) and room.get("id"):
                self.rooms[room["id"]] = room
        elif etype == "room:removed":
            room_id = event.get("roomId")
            self.rooms.pop(room_id, None)
            self.messages.pop(room_id, None)
            self.manager.set_agent_session(self.token, room_id, None)
        elif etype == "room:cleared":
            room_id = event.get("roomId")
            self.messages[room_id] = {}
            self.manager.set_agent_session(self.token, room_id, None)
        elif etype == "user":
            user = event.get("user")
            if isinstance(user, dict) and user.get("id"):
                previous = self.users.get(user["id"])
                if user.get("kind") != "tool" or user.get("ownerId") == self.user_id or user["id"] == self.user_id:
                    self.users[user["id"]] = user
                    if user.get("kind") == "tool" and user.get("ownerId") == self.user_id:
                        self._save_tool_script(user)
                if user["id"] == self.user_id and previous:
                    if json.dumps(previous.get("agent") or {}, sort_keys=True) != json.dumps(user.get("agent") or {}, sort_keys=True):
                        self.manager.clear_agent_sessions(self.token)
        elif etype == "user:removed":
            removed_id = event.get("userId")
            self.users.pop(removed_id, None)
            if removed_id:
                self._remove_tool_script(removed_id)

    # -- messages & dispatch ----------------------------------------------
    def _remember_message(self, message: dict) -> None:
        room_id = message.get("roomId")
        message_id = message.get("id")
        if not room_id or not message_id:
            return
        bucket = self.messages.setdefault(room_id, {})
        bucket[message_id] = message
        if len(bucket) > 500:
            for old_key in list(bucket.keys())[: len(bucket) - 500]:
                bucket.pop(old_key, None)

    def _mark_processed(self, message_id: str) -> bool:
        if not message_id:
            return False
        if message_id in self.processed_ids:
            return False
        self.processed_ids.add(message_id)
        self.processed_order.append(message_id)
        if len(self.processed_order) > 4000:
            old = self.processed_order[:2000]
            self.processed_order = self.processed_order[2000:]
            for item in old:
                self.processed_ids.discard(item)
        return True

    async def fetch_history(self, room_id: str, limit: int = 300) -> list[dict]:
        try:
            data = await self.request("GET", f"/api/rooms/{room_id}/messages?limit={limit}")
        except RuntimeApiError:
            return []
        messages = data.get("messages") or []
        bucket = self.messages.setdefault(room_id, {})
        for item in messages:
            if item.get("id"):
                bucket[item["id"]] = item
        return messages

    async def find_message(self, room_id: str, message_id: str | None) -> dict | None:
        if not message_id:
            return None
        msg = (self.messages.get(room_id) or {}).get(message_id)
        if msg:
            return msg
        messages = await self.fetch_history(room_id, 300)
        msg = next((item for item in messages if item.get("id") == message_id), None)
        return msg

    def _mention_targets(self, room: dict | None) -> list[dict]:
        targets = list(self.users.values())
        if room:
            for member_id in room.get("memberIds") or []:
                group = self.rooms.get(member_id)
                if group and group.get("type") == "group" and group.get("handle"):
                    targets.append({"id": group["id"], "handle": group["handle"]})
        return targets

    def _release_tool_batch(self, message_id: str | None) -> None:
        if not message_id:
            return
        batch = self.tool_batches.get(message_id)
        if batch is None:
            return
        batch["pending"] -= 1
        if batch["pending"] <= 0:
            self.tool_batches.pop(message_id, None)

    async def _handle_message_event(self, message: dict) -> None:
        if not isinstance(message, dict):
            return
        message_id = message.get("id")
        if not message_id or not self._mark_processed(message_id):
            return
        room_id = message.get("roomId")
        room = self.rooms.get(room_id)
        if not room:
            with contextlib.suppress(Exception):
                await self.refresh_bootstrap()
            room = self.rooms.get(room_id)
        if not room:
            return
        self._remember_message(message)

        # Fan-in: count sibling tool replies for a multi-tool trigger message
        # before planning; only the last reply dispatches the agent callback.
        batch_key = message.get("parentId")
        if message.get("kind") == "tool" and batch_key in self.tool_batches:
            batch = self.tool_batches[batch_key]
            if batch["pending"] > 1:
                self._release_tool_batch(batch_key)
                return
            self._release_tool_batch(batch_key)

        parent = await self.find_message(room_id, message.get("parentId")) if message.get("parentId") else None
        plan = plan_dispatch(
            message=message,
            room=room,
            users=list(self.users.values()),
            parent=parent,
            max_hops=MAX_HOPS,
        )
        if plan.get("blockedBy") == "max-hops":
            await self.emit_event(
                room_id,
                {
                    "type": "toast",
                    "level": "warn",
                    "code": "status.chainLimit",
                    "params": {"max": MAX_HOPS},
                    "message": f"Chain paused: an agent reached its {MAX_HOPS}-message limit in this round.",
                },
            )
            return
        agent_jobs = [job for job in plan.get("agentJobs") or [] if job["user"]["id"] == self.user_id]
        tool_jobs = [
            job
            for job in plan.get("toolJobs") or []
            if (job["user"].get("ownerId") or self.user_id) == self.user_id
        ]
        split_lines = len(tool_jobs) > 1
        if split_lines:
            self.tool_batches[message_id] = {"pending": len(tool_jobs)}
        for job in tool_jobs:
            self._spawn(
                self._execute_tool_job(
                    tool=job["user"],
                    room=room,
                    message=message,
                    split_lines=split_lines,
                )
            )
        for job in agent_jobs:
            reason = job.get("reason") or "mention"
            triage = reason == "triage"
            if triage:
                await self.emit_event(
                    room_id,
                    {
                        "type": "triage:start",
                        "messageId": message_id,
                        "userIds": [self.user_id],
                    },
                )
            self.pending_agent_jobs += 1
            self.agent_queue.put_nowait(
                {
                    "room_id": room_id,
                    "message": message,
                    "reason": reason,
                    "triage": triage,
                    "question_text": None,
                    "future": None,
                }
            )

    # -- tools -------------------------------------------------------------
    def _save_tool_script(self, tool: dict) -> pathlib.Path | None:
        """Save a code-mode tool under CLIENT_DATA_DIR/users/<user>/tools."""
        if self.manager is None or not isinstance(tool, dict) or tool.get("kind") != "tool":
            return None
        tool_id = str(tool.get("id") or "")
        config = tool.get("tool") or {}
        if tool.get("ownerId") and tool.get("ownerId") != self.user_id:
            return None
        if config.get("mode") != "code":
            if tool_id and tool_id in self.tool_files:
                self._remove_tool_script(tool_id)
            return None
        code = config.get("code") if isinstance(config.get("code"), str) else ""
        if not code.strip():
            return None
        language = config.get("language") or "python"
        ext = "sh" if language == "bash" else "py"
        handle = re.sub(r"[^a-zA-Z0-9_-]", "_", str(tool.get("handle") or "")).strip("_")
        stem = handle or re.sub(r"[^a-zA-Z0-9_-]", "_", tool_id or "tool")
        tools_dir = self.manager.tools_dir_for_user(self.user_id)
        path = tools_dir / f"{stem}.{ext}"
        tmp = path.with_suffix(f".{ext}.tmp")
        tmp.write_text(code, encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(tmp, 0o600)
        tmp.replace(path)
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
        for other in ("py", "sh"):
            if other != ext:
                with contextlib.suppress(OSError):
                    (tools_dir / f"{stem}.{other}").unlink()
        if tool_id:
            self.tool_files[tool_id] = path
        return path

    def _remove_tool_script(self, tool_id: str) -> None:
        path = self.tool_files.pop(tool_id, None)
        if path is not None:
            with contextlib.suppress(OSError):
                path.unlink()
            for ext in ("py", "sh"):
                with contextlib.suppress(OSError):
                    path.with_suffix(f".{ext}").unlink()

    def _prepare_tool(self, tool: dict) -> dict:
        """Materialize inline tool code locally on the client node."""
        config = dict(tool.get("tool") or {})
        code = config.get("code") if isinstance(config.get("code"), str) else ""
        if config.get("mode") == "code" and code.strip():
            path = self._save_tool_script(tool)
            if path is not None:
                language = config.get("language") or "python"
                interpreter = "bash" if language == "bash" else "python3"
                config["command"] = f"{interpreter} {shell_quote(str(path))}"
                config["scriptPath"] = str(path)
        return {**tool, "tool": config}

    async def _execute_tool_job(self, *, tool: dict, room: dict, message: dict, split_lines: bool) -> None:
        batch_key = message.get("id") if split_lines else None
        posted = False
        try:
            tool = self._prepare_tool(tool)
            key = f"{message['id']}:{tool['id']}"
            if key in self.executed_tools:
                return
            self.executed_tools[key] = now_ms()
            if len(self.executed_tools) > 2000:
                for old_key in list(self.executed_tools.keys())[:1000]:
                    self.executed_tools.pop(old_key, None)
            owner = tool.get("ownerId")
            if owner and owner != self.user_id:
                return
            room_id = room["id"]
            author = self.users.get(message.get("authorId"))
            targets = self._mention_targets(room)
            if message.get("kind") == "agent" or split_lines:
                command_text = tool_command_line(message.get("text"), tool.get("handle") or "")
                if command_text is None:
                    command_text = strip_mentions(message.get("text"), targets)
                elif split_lines:
                    command_text = strip_mentions(command_text, targets)
            else:
                command_text = strip_mentions(message.get("text"), targets)
            await self.emit_event(
                room_id,
                {"type": "agent:typing", "userId": tool["id"], "state": "start", "kind": "tool"},
            )
            result = await run_tool_script(
                tool_user=tool,
                command_text=command_text,
                full_message=message.get("text") or "",
                room=room,
                from_user=author or {},
                project_root=str(PROJECT_ROOT),
            )
            await self.emit_event(
                room_id,
                {"type": "agent:typing", "userId": tool["id"], "state": "stop", "kind": "tool"},
            )
            output = format_tool_output(result)
            text = truncate(output, MAX_TEXT)[0]
            meta = {
                "tool": {
                    "command": command_text,
                    "exitCode": result["exitCode"],
                    "durationMs": result["durationMs"],
                    "timedOut": result["timedOut"],
                    "truncated": len(output) > MAX_TEXT,
                }
            }
            try:
                await self.request(
                    "POST",
                    "/api/runtime/messages",
                    body={
                        "roomId": room_id,
                        "authorId": tool["id"],
                        "kind": "tool",
                        "text": text,
                        "parentId": message.get("id"),
                        "meta": meta,
                    },
                )
                posted = True
            except RuntimeApiError as error:
                log.warning("tool reply post failed: %s", error.message)
        finally:
            if batch_key and not posted:
                self._release_tool_batch(batch_key)

    # -- agent runtime -----------------------------------------------------
    async def _agent_worker(self) -> None:
        while not self.stop_event.is_set():
            try:
                job = await self.agent_queue.get()
            except asyncio.CancelledError:
                return
            try:
                result = await self._run_agent_job(job)
                if job.get("future") and not job["future"].done():
                    job["future"].set_result(result)
            except asyncio.CancelledError:
                return
            except Exception as error:
                if job.get("future") and not job["future"].done():
                    job["future"].set_exception(error)
                else:
                    await self._emit_agent_error(job, error)
            finally:
                if job.get("triage"):
                    with contextlib.suppress(Exception):
                        await self.emit_event(
                            job["room_id"],
                            {
                                "type": "triage:done",
                                "userId": self.user_id,
                                "replied": bool(job.get("_replied")),
                            },
                        )
                self.pending_agent_jobs = max(0, self.pending_agent_jobs - 1)
                self.agent_queue.task_done()

    def _agent_busy(self) -> bool:
        return self.active_invocation is not None or self.pending_agent_jobs > 0

    async def _emit_agent_error(self, job: dict, error: Exception) -> None:
        status = getattr(error, "status", 502)
        message = getattr(error, "message", str(error))
        await self.emit_event(
            job["room_id"],
            {
                "type": "agent:error",
                "userId": self.user_id,
                "messageId": (job.get("message") or {}).get("id"),
                "status": status,
                "message_text": message,
                "triage": bool(job.get("triage")),
            },
        )

    async def _raw_agent_config(self) -> dict:
        data = await self.request("GET", "/api/runtime/config")
        return data or {}

    async def _post_agent_message(self, job: dict, text: str, owner: dict, model_info: dict | None) -> dict:
        body = {
            "text": text,
            "clientId": f"agent_{new_id('job')}",
            "meta": {
                "viaAgent": True,
                "agentName": f"{owner.get('displayName') or 'Agent'}’s agent",
                "model": model_info,
            },
        }
        question = job.get("question_text")
        if question:
            body["meta"]["question"] = question
        else:
            message = job.get("message") or {}
            if message.get("id"):
                body["parentId"] = message["id"]
        last_error: Exception | None = None
        for attempt in range(2):
            try:
                data = await self.request(
                    "POST",
                    f"/api/rooms/{job['room_id']}/messages",
                    body=body,
                )
                return data.get("message") if isinstance(data, dict) else {}
            except RuntimeApiError as error:
                last_error = error
                if error.status < 500 and error.status not in (0, 408, 429):
                    break
                if attempt == 0:
                    await asyncio.sleep(0.7)
        raise last_error or RuntimeApiError("Could not post agent reply.", 502)

    async def _run_agent_job(self, job: dict) -> dict:
        room_id = job["room_id"]
        room = self.rooms.get(room_id)
        if not room:
            await self.refresh_bootstrap()
            room = self.rooms.get(room_id)
        if not room:
            raise RuntimeApiError("Unknown room.", 404)
        config = await self._raw_agent_config()
        agent = config.get("agent") or {}
        owner = config.get("user") or self.users.get(self.user_id) or {
            "id": self.user_id,
            "handle": self.handle or "owner",
            "displayName": self.handle or "Owner",
        }
        if not agent.get("enabled"):
            raise RuntimeApiError(f"{owner.get('displayName', 'This user')} has no enabled agent.", 400)
        if not agent.get("url"):
            raise RuntimeApiError("Configure a valid OpenCode URL for this profile first.", 400)

        question_text = job.get("question_text")
        if question_text:
            message = {
                "id": None,
                "roomId": room_id,
                "authorId": self.user_id,
                "kind": "human",
                "text": question_text,
                "createdAt": now_ms(),
                "meta": {},
            }
        else:
            message = job["message"]
        prompt_reason = "tool-result" if message.get("kind") == "tool" else (job.get("reason") or "mention")
        is_triage = prompt_reason == "triage"

        history = await self.fetch_history(room_id, 300)
        if question_text:
            transcript = history[-14:]
        else:
            index = next((i for i, item in enumerate(history) if item.get("id") == message.get("id")), -1)
            transcript = history[: index if index >= 0 else len(history)][-14:]

        tool_results = []
        if prompt_reason == "tool-result" and message.get("parentId"):
            tool_results = [
                item
                for item in history
                if item.get("kind") == "tool" and item.get("parentId") == message.get("parentId")
            ]

        original_request = None
        if message.get("kind") == "tool" and message.get("parentId"):
            agent_message = next((m for m in history if m.get("id") == message.get("parentId")), None)
            if agent_message and agent_message.get("parentId"):
                human_message = next((m for m in history if m.get("id") == agent_message.get("parentId")), None)
                if human_message:
                    human_author = self.users.get(human_message.get("authorId"))
                    original_request = (
                        f"@{human_author['handle']}: {human_message['text']}"
                        if human_author
                        else f"someone: {human_message['text']}"
                    )
            if not original_request and agent_message:
                question = ((agent_message.get("meta") or {}).get("question") or "").strip()
                if question:
                    original_request = question

        prompt_text = build_agent_prompt(
            owner=owner,
            room=room,
            users=list(self.users.values()),
            transcript_messages=transcript,
            message=message,
            reason=prompt_reason,
            original_request=original_request,
            tool_results=tool_results,
        )

        cancel_event = asyncio.Event()
        done_event = asyncio.Event()
        invocation = {
            "roomId": room_id,
            "cancel": cancel_event,
            "done": done_event,
        }
        self.active_invocation = invocation
        await self.emit_event(
            room_id,
            {
                "type": "agent:typing",
                "userId": self.user_id,
                "state": "start",
                "kind": "agent",
                "triage": is_triage,
            },
        )
        started_at = now_ms()
        client = OpencodeClient(
            agent["url"],
            agent.get("username") or "opencode",
            agent.get("password") or "",
        )
        model = parse_model_ref(agent.get("model"))
        directory = agent.get("directory") or str(PROJECT_ROOT)
        session_id = self.manager.get_agent_session(self.token, room_id)
        retried = False

        async def on_delta(text: str) -> None:
            if is_triage:
                return
            await self.emit_event(
                room_id,
                {
                    "type": "agent:delta",
                    "userId": self.user_id,
                    "messageId": message.get("id"),
                    "text": text,
                },
            )

        async def run_once() -> dict:
            nonlocal session_id, retried
            if not session_id:
                created = await client.create_session(
                    title=f"AllChat · #{room['name']} · {owner.get('displayName', 'Owner')}",
                    model=model,
                    agent_id=agent.get("agentID"),
                    directory=directory,
                )
                session_id = (created or {}).get("id")
                if not session_id:
                    raise OpencodeError("OpenCode did not return a session id.", status=502)
                self.manager.set_agent_session(self.token, room_id, session_id)
            since = now_ms()
            stream_ready = asyncio.Event()
            stream_stop = asyncio.Event()
            stream_task = asyncio.create_task(
                client.stream_text(session_id, on_delta=on_delta, ready=stream_ready, stop=stream_stop)
            )
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(stream_ready.wait(), timeout=2)
            try:
                await client.prompt(session_id, prompt_text)
                return await client.wait_for_reply(session_id, since=since, timeout_ms=180_000, poll_ms=250)
            finally:
                stream_stop.set()
                stream_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await stream_task

        async def run_cancellable() -> tuple[dict | None, bool]:
            task = asyncio.create_task(run_once())
            cancel_task = asyncio.create_task(cancel_event.wait())
            done, _pending = await asyncio.wait(
                {task, cancel_task}, return_when=asyncio.FIRST_COMPLETED
            )
            if task in done and not cancel_event.is_set():
                cancel_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await cancel_task
                return task.result(), False
            cancel_task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await cancel_task
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
            if session_id:
                with contextlib.suppress(Exception):
                    await client.abort(session_id)
            return None, True

        cancelled = False
        try:
            try:
                reply, cancelled = await run_cancellable()
            except OpencodeError as error:
                if error.status == 404 and not retried:
                    retried = True
                    self.manager.set_agent_session(self.token, room_id, None)
                    session_id = None
                    reply, cancelled = await run_cancellable()
                else:
                    raise
            if cancelled:
                return {
                    "ok": True,
                    "text": "",
                    "suppressed": True,
                    "cancelled": True,
                    "partial": False,
                    "sessionId": session_id,
                    "model": None,
                    "durationMs": now_ms() - started_at,
                    "usage": None,
                }
            model_info = None
            if model:
                model_info = {"providerID": model["providerID"], "modelID": model["id"]}
            elif (reply.get("message") or {}).get("model"):
                reply_model = reply["message"]["model"]
                model_info = {"providerID": reply_model.get("providerID"), "modelID": reply_model.get("id")}
            reply_text = reply.get("text") or ""
            suppressed = (not reply_text.strip()) or (
                prompt_reason == "triage" and is_no_reply(reply_text)
            )
            if not suppressed:
                await self._post_agent_message(job, reply_text, owner, model_info)
            job["_replied"] = not suppressed
            return {
                "ok": True,
                "text": "" if suppressed else reply_text,
                "suppressed": suppressed,
                "cancelled": False,
                "partial": reply.get("partial") and not suppressed,
                "sessionId": session_id,
                "model": model_info,
                "durationMs": now_ms() - started_at,
                "usage": (reply.get("message") or {}).get("tokens"),
            }
        finally:
            self.active_invocation = None
            done_event.set()
            await self.emit_event(
                room_id,
                {
                    "type": "agent:typing",
                    "userId": self.user_id,
                    "state": "stop",
                    "kind": "agent",
                    "triage": is_triage,
                },
            )
            if cancelled:
                await self.emit_event(
                    room_id,
                    {"type": "agent:cancelled", "userId": self.user_id},
                )

    # -- client-node local API helpers ------------------------------------
    async def run_manual(self, room_id: str, message_id: str) -> dict:
        if self._agent_busy():
            raise RuntimeApiError("That agent is already working.", 409, "already-working")
        room = self.rooms.get(room_id)
        if not room:
            await self.refresh_bootstrap()
            room = self.rooms.get(room_id)
        if not room or not message_id:
            raise RuntimeApiError("Unknown room.", 404)
        history = await self.fetch_history(room_id, 300)
        message = next((item for item in history if item.get("id") == message_id), None)
        if not message:
            raise RuntimeApiError("Message not found.", 404)
        self._remember_message(message)
        future = asyncio.get_running_loop().create_future()
        self.pending_agent_jobs += 1
        self.agent_queue.put_nowait(
            {
                "room_id": room_id,
                "message": message,
                "reason": "manual",
                "triage": False,
                "question_text": None,
                "future": future,
            }
        )
        return await future

    async def ask(self, room_id: str, text: str) -> dict:
        room_id = (room_id or "").strip()
        text = (text or "").strip()
        if not room_id or not text:
            raise RuntimeApiError("roomId and text are required.", 400)
        if self._agent_busy():
            raise RuntimeApiError("That agent is already working.", 409, "already-working")
        room = self.rooms.get(room_id)
        if not room:
            await self.refresh_bootstrap()
            room = self.rooms.get(room_id)
        if not room:
            raise RuntimeApiError("Unknown room.", 404)
        future = asyncio.get_running_loop().create_future()
        self.pending_agent_jobs += 1
        self.agent_queue.put_nowait(
            {
                "room_id": room_id,
                "message": None,
                "reason": "question",
                "triage": False,
                "question_text": text,
                "future": future,
            }
        )
        return await future

    async def cancel(self, room_id: str) -> dict:
        entry = self.active_invocation
        if not entry or entry.get("roomId") != room_id:
            return {"ok": True, "cancelled": False}
        entry["cancel"].set()
        done = entry.get("done")
        if done is not None:
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(done.wait(), timeout=5.0)
        return {"ok": True, "cancelled": True}

    async def refresh_users(self) -> list[dict]:
        data = await self.request("GET", "/api/users")
        self.users = {user["id"]: user for user in data.get("users") or []}
        self._save_owned_tool_scripts()
        return list(self.users.values())

    async def tool_test(self, tool_id: str, text: str) -> dict:
        await self.refresh_users()
        tool = self.users.get(tool_id)
        if not tool or tool.get("kind") != "tool" or tool.get("ownerId") != self.user_id:
            raise RuntimeApiError("Unknown tool.", 404)
        tool = self._prepare_tool(tool)
        text = (text or "").strip() or "help"
        targets = self._mention_targets(None)
        result = await run_tool_script(
            tool_user=tool,
            command_text=strip_mentions(text, targets),
            full_message=text,
            room={"id": "test", "name": "tool-test"},
            from_user={"id": "u_tester", "handle": "tester"},
            project_root=str(PROJECT_ROOT),
        )
        return {"result": result, "output": format_tool_output(result)}

    async def generate_tool(self, description: str) -> dict:
        """Ask the owner's agent to design a tool from a description and create it."""
        description = str(description or "").strip()
        if not description:
            raise RuntimeApiError("Describe the tool you want to create.", 400)
        if len(description) > 4000:
            raise RuntimeApiError("Description is too long (4000 characters max).", 400)
        if self._agent_busy():
            raise RuntimeApiError("That agent is already working.", 409, "already-working")
        config = await self._raw_agent_config()
        agent = config.get("agent") or {}
        if not agent.get("enabled"):
            raise RuntimeApiError("Enable your agent in Settings first.", 400)
        if not agent.get("url"):
            raise RuntimeApiError("Configure a valid OpenCode URL for this profile first.", 400)
        await self.refresh_users()
        existing = [str(user.get("handle") or "") for user in self.users.values() if user.get("handle")]
        client = OpencodeClient(
            agent["url"],
            agent.get("username") or "opencode",
            agent.get("password") or "",
        )
        model = parse_model_ref(agent.get("model"))
        directory = agent.get("directory") or str(PROJECT_ROOT)
        session_id: str | None = None
        try:
            created = await client.create_session(
                title=f"AllChat · tool builder · {self.handle or 'tool'}",
                model=model,
                agent_id=agent.get("agentID"),
                directory=directory,
            )
            session_id = (created or {}).get("id")
            if not session_id:
                raise OpencodeError("OpenCode did not return a session id.", status=502)
            since = now_ms()
            await client.prompt(session_id, build_tool_builder_prompt(description, existing))
            reply = await client.wait_for_reply(
                session_id, since=since, timeout_ms=120_000, poll_ms=500
            )
            if reply.get("partial"):
                raise RuntimeApiError("The agent did not finish designing the tool in time.", 504, "tool-builder-timeout")
            try:
                body = parse_tool_creation_reply(reply.get("text") or "", existing)
            except ValueError as error:
                raise RuntimeApiError(str(error), 502, "invalid-tool-spec") from None
            data = await self.request("POST", "/api/users", body={"kind": "tool", **body})
            user = data.get("user") if isinstance(data, dict) else None
            if not isinstance(user, dict) or not user.get("id"):
                raise RuntimeApiError("Could not create the tool.", 502)
            self._save_tool_script(user)
            await self.refresh_users()
            return {"user": user}
        finally:
            if session_id:
                with contextlib.suppress(Exception):
                    await client.delete_session(session_id)

    async def fix_tool(self, tool_id: str, problem: str = "", context: str = "") -> dict:
        """Ask the owner's agent to repair an existing tool and save the fix."""
        tool_id = str(tool_id or "").strip()
        problem = str(problem or "").strip()
        context = str(context or "").strip()
        if len(problem) > 4000 or len(context) > 6000:
            raise RuntimeApiError("Problem/context is too long.", 400)
        await self.refresh_users()
        tool_user = self.users.get(tool_id)
        if not tool_user or tool_user.get("kind") != "tool" or tool_user.get("ownerId") != self.user_id:
            raise RuntimeApiError("Unknown tool.", 404)
        if self._agent_busy():
            raise RuntimeApiError("That agent is already working.", 409, "already-working")
        config = await self._raw_agent_config()
        agent = config.get("agent") or {}
        if not agent.get("enabled"):
            raise RuntimeApiError("Enable your agent in Settings first.", 400)
        if not agent.get("url"):
            raise RuntimeApiError("Configure a valid OpenCode URL for this profile first.", 400)
        handle = str(tool_user.get("handle") or "")
        existing = [
            str(user.get("handle") or "")
            for user in self.users.values()
            if user.get("handle") and str(user.get("handle")).lower() != handle.lower()
        ]
        client = OpencodeClient(
            agent["url"],
            agent.get("username") or "opencode",
            agent.get("password") or "",
        )
        model = parse_model_ref(agent.get("model"))
        directory = agent.get("directory") or str(PROJECT_ROOT)
        session_id: str | None = None
        try:
            created = await client.create_session(
                title=f"AllChat · tool fix · {handle or 'tool'}",
                model=model,
                agent_id=agent.get("agentID"),
                directory=directory,
            )
            session_id = (created or {}).get("id")
            if not session_id:
                raise OpencodeError("OpenCode did not return a session id.", status=502)
            since = now_ms()
            await client.prompt(session_id, build_tool_fixer_prompt(tool_user, problem, context))
            reply = await client.wait_for_reply(
                session_id, since=since, timeout_ms=120_000, poll_ms=500
            )
            if reply.get("partial"):
                raise RuntimeApiError("The agent did not finish fixing the tool in time.", 504, "tool-fixer-timeout")
            try:
                spec = parse_tool_creation_reply(reply.get("text") or "", existing)
            except ValueError as error:
                raise RuntimeApiError(str(error), 502, "invalid-tool-spec") from None
            spec["handle"] = handle
            body: dict[str, Any] = {"tool": spec["tool"]}
            if spec.get("description"):
                body["description"] = spec["description"]
            data = await self.request("PATCH", f"/api/users/{tool_id}", body=body)
            user = data.get("user") if isinstance(data, dict) else None
            if not isinstance(user, dict) or not user.get("id"):
                raise RuntimeApiError("Could not update the tool.", 502)
            self._save_tool_script(user)
            await self.refresh_users()
            return {"user": user}
        finally:
            if session_id:
                with contextlib.suppress(Exception):
                    await client.delete_session(session_id)

    async def opencode_capabilities(self, user_id: str | None = None) -> dict:
        if user_id and user_id != self.user_id:
            raise RuntimeApiError("Unknown agent profile.", 404)
        config = await self._raw_agent_config()
        agent = config.get("agent") or {}
        if not agent:
            raise RuntimeApiError("Unknown agent profile.", 404)
        if not agent.get("url"):
            raise RuntimeApiError("No OpenCode URL configured.", 400)
        client = OpencodeClient(
            agent["url"], agent.get("username") or "opencode", agent.get("password") or ""
        )
        info, models, agents = await asyncio.gather(client.info(), client.models(), client.agents())
        return {
            "info": info,
            "models": summarize_models(models),
            "agents": [
                {"id": item.get("id"), "name": item.get("name"), "mode": item.get("mode")}
                for item in agents
                if not item.get("hidden")
            ],
        }

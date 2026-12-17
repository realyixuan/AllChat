"""The AllChat relay: message switching, routing, tools and persistence.

Every behaviour here mirrors the documented wire contract in ``PROJECT.md``:
the same REST paths, status codes, JSON shapes and WebSocket events.

This process is infrastructure, not an end-user surface: it deliberately serves
no web UI. A browser must reach a client node, which proxies here. When
``ALLCHAT_CLIENT_TOKEN`` is set, every API and WebSocket request must carry it,
so a stray browser (or anything else) cannot talk to the relay directly.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import pathlib
import re
import time
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse

from shared.config import (
    DATA_DIR,
    JOB_TTL_MS,
    MAX_HOPS,
    MAX_TEXT,
    PROJECT_ROOT,
    VERSION,
    listen_hosts,
)
from server.opencode import (
    OpencodeClient,
    OpencodeError,
    build_agent_prompt,
    detect_local_opencode,
    is_no_reply,
    parse_model_ref,
    summarize_models,
)
from server.router import extract_mentions, plan_dispatch, strip_mentions, tool_command_line
from server.store import Store
from server.tools import format_tool_output, run_tool_script
from shared.util import (
    AVATAR_NAME_RE,
    ApiError,
    as_string,
    hash_password,
    is_safe_agent_url,
    is_safe_avatar_image_url,
    is_valid_handle,
    new_id,
    now_ms,
    sanitize_user,
    shell_quote,
    sanitize_users,
    truncate,
    validate_password,
    verify_password,
)

log = logging.getLogger("allchat.server")

AGENT_TRIGGERS = ("mention", "off")
# `all` was removed: every eligible agent now triages an unaddressed group
# message and decides for itself. Legacy accounts keep working as `mention`.
LEGACY_TRIGGERS = {"all": "mention"}


def normalize_trigger(value: Any) -> str:
    value = LEGACY_TRIGGERS.get(value, value)
    return value if value in AGENT_TRIGGERS else "mention"


# Avatar photos are uploaded as raw bytes (no multipart dependency), validated
# by magic bytes, capped at 2 MB and stored under data/avatars/.
TOOL_LANGUAGES = {"python": "py", "bash": "sh"}
MAX_TOOL_CODE = 32 * 1024


def tool_interpreter(language: str) -> str:
    return "python3" if language == "python" else "bash"


def tool_auto_command(language: str, path: str) -> str:
    return f"{tool_interpreter(language)} {shell_quote(path)}"


def validate_tool_code(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ApiError("Tool code must be text.")
    if len(value.encode("utf-8")) > MAX_TOOL_CODE:
        raise ApiError("Tool code is too large (32 KB max).")
    return value


AVATAR_PREFIX = "/api/avatars/"
MAX_AVATAR_BYTES = 2 * 1024 * 1024
AVATAR_MEDIA = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
    "gif": "image/gif",
}


def detect_avatar_ext(raw: bytes) -> str | None:
    """Return the file extension for a supported image, judged by its header."""
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if raw[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "webp"
    return None


def _room_payload(store: Store, room: dict) -> dict:
    return {**room, "lastMessage": store.last_message(room["id"])}


def _group_summaries(store: Store, room: dict) -> list[dict]:
    """Minimal names for groups that are members of this room (for client display)."""
    seen: set[str] = set()
    summaries: list[dict] = []
    for member in room.get("memberIds") or []:
        group = store.room_by_id(member)
        if group and group.get("type") == "group" and group["id"] not in seen:
            seen.add(group["id"])
            summaries.append(
                {
                    "id": group["id"],
                    "name": group["name"],
                    "handle": group.get("handle") or "",
                    "type": "group",
                    "topic": group.get("topic") or "",
                    "memberIds": [],
                }
            )
    return summaries


def room_allows_user(store: Store, room: dict | None, user_id: str, seen: set[str] | None = None) -> bool:
    """Effective membership: direct member, creator, or in a child group.

    Groups that contain groups have no direct human members; people reach them
    through the groups they belong to.
    """
    if not room:
        return False
    if user_id in (room.get("memberIds") or []):
        return True
    if room.get("createdBy") == user_id:
        return True
    if room.get("type") != "group":
        return False
    seen = set() if seen is None else seen
    if room["id"] in seen:
        return False
    seen.add(room["id"])
    for member_id in room.get("memberIds") or []:
        member = store.room_by_id(member_id)
        if member and member.get("type") == "group" and room_allows_user(store, member, user_id, seen):
            return True
    return False


def room_audience(store: Store, room: dict | None, seen: set[str] | None = None) -> list[str]:
    """Every user id that should receive events for this room."""
    if not room:
        return []
    seen = set() if seen is None else seen
    if room["id"] in seen:
        return []
    seen.add(room["id"])
    audience: list[str] = []

    def add(user_id: str) -> None:
        if user_id and user_id not in audience and store.user_by_id(user_id):
            audience.append(user_id)

    add(room.get("createdBy") or "")
    for member_id in room.get("memberIds") or []:
        if store.user_by_id(member_id):
            add(member_id)
            continue
        member = store.room_by_id(member_id)
        if member and member.get("type") == "group":
            for uid in room_audience(store, member, seen):
                add(uid)
    return audience


def visible_users_for(store: Store, user_id: str) -> list[dict]:
    """People plus the tools this human owns; other tools stay private."""
    return [
        user
        for user in store.users
        if user.get("kind") != "tool" or user.get("ownerId") == user_id
    ]


def split_room_members(store: Store, raw_members: list) -> tuple[list[str], list[str], list[str]]:
    """Split requested member ids into people, tools and groups (deduped)."""
    human_ids: list[str] = []
    tool_ids: list[str] = []
    group_ids: list[str] = []
    for member in raw_members:
        user = store.user_by_id(member)
        if user:
            bucket = tool_ids if user.get("kind") == "tool" else human_ids
            if member not in bucket:
                bucket.append(member)
            continue
        group = store.room_by_id(member)
        if group and group.get("type") == "group" and member not in group_ids:
            group_ids.append(member)
    return human_ids, tool_ids, group_ids


def mention_targets(store: Store, room: dict | None, viewer_id: str | None = None) -> list[dict]:
    """Resolvable @handles: people, own/room tools, and member groups."""
    targets: list[dict] = []
    room_tools = set((room or {}).get("memberIds") or []) if room else set()
    room_creator = (room or {}).get("createdBy")
    for user in store.users:
        if user.get("kind") != "tool":
            targets.append(user)
            continue
        owner = user.get("ownerId")
        if owner and owner == viewer_id:
            targets.append(user)
        elif owner and owner == room_creator and user["id"] in room_tools:
            targets.append(user)
    if room and room.get("type") == "group":
        for member_id in room.get("memberIds") or []:
            group = store.room_by_id(member_id)
            if group and group.get("type") == "group" and group.get("handle"):
                targets.append(group)
    return targets


def make_room_handle(store: Store, name: str, room_id: str | None = None) -> str:
    base = re.sub(r"[^a-z0-9_-]+", "-", (name or "").lower()).strip("-_")
    if not base or not base[0].isalnum():
        base = f"group-{base or 'room'}"
    base = base[:28]

    def taken(value: str) -> bool:
        return any((u.get("handle") or "").lower() == value for u in store.users) or any(
            room.get("id") != room_id and (room.get("handle") or "").lower() == value
            for room in store.rooms
        )

    candidate = base
    suffix = 2
    while taken(candidate):
        candidate = f"{base[:26]}-{suffix}"
        suffix += 1
    return candidate


def _room_for_member(store: Store, room_id: str, user: dict) -> dict:
    """Rooms are private to their members; outsiders get the same 404 as a typo."""
    room = store.room_by_id(room_id)
    if not room or not room_allows_user(store, room, user["id"]):
        raise ApiError("Unknown room.", 404)
    return room


def _room_payload_for(store: Store, room: dict, user: dict) -> dict:
    """Room payload plus this user's unread count.

    Read state is a timestamp per room on the user, so it survives refreshes and
    other devices instead of living in a browser tab.
    """
    payload = _room_payload(store, room)
    since = (user.get("reads") or {}).get(room["id"], 0)
    count = 0
    from_agent = False
    for message in store.messages_for(room["id"]):
        if message.get("createdAt", 0) > since and message.get("authorId") != user["id"]:
            count += 1
            if message.get("kind") == "agent":
                from_agent = True
    payload["unread"] = count
    payload["unreadAgent"] = from_agent
    payload["readAt"] = since
    return payload


class Hub:
    """WebSocket fan-out. Delivery failures never take the relay down."""

    def __init__(self) -> None:
        self._clients: dict[int, tuple[WebSocket, dict]] = {}

    def add(self, ws: WebSocket) -> None:
        self._clients[id(ws)] = (ws, {"userId": None})

    def set_identity(self, ws: WebSocket, user: dict) -> None:
        entry = self._clients.get(id(ws))
        if entry:
            entry[1]["userId"] = user["id"]

    def remove(self, ws: WebSocket) -> dict:
        entry = self._clients.pop(id(ws), None)
        return entry[1] if entry else {}

    def online_user_ids(self) -> list[str]:
        seen: list[str] = []
        for _, meta in self._clients.values():
            user_id = meta.get("userId")
            if user_id and user_id not in seen:
                seen.append(user_id)
        return seen

    def is_online(self, user_id: str) -> bool:
        return any(meta.get("userId") == user_id for _, meta in self._clients.values())

    async def broadcast(self, event: dict, user_ids: list[str] | None = None) -> None:
        payload = None
        allowed = None if user_ids is None else set(user_ids)
        for ws, meta in list(self._clients.values()):
            if allowed is not None and meta.get("userId") not in allowed:
                continue
            try:
                if payload is None:
                    payload = event
                await ws.send_json(payload)
            except Exception:
                self._clients.pop(id(ws), None)

    async def send_to(self, user_id: str, event: dict) -> None:
        for ws, meta in list(self._clients.values()):
            if meta.get("userId") != user_id:
                continue
            try:
                await ws.send_json(event)
            except Exception:
                self._clients.pop(id(ws), None)


async def _read_json(request: Request) -> dict:
    try:
        data = await request.json()
    except Exception:
        raise ApiError("Invalid JSON body.", 400) from None
    if not isinstance(data, dict):
        raise ApiError("Invalid JSON body.", 400)
    return data


CLIENT_TOKEN_HEADER = "x-allchat-client"
SESSION_COOKIE = "allchat_session"
SESSION_TTL_MS = 7 * 24 * 3600 * 1000
PUBLIC_API = {"/api/health", "/api/auth/session", "/api/auth/login", "/api/auth/register"}
DEMO_PASSWORD = "allchat"


def create_app(
    *,
    data_dir: pathlib.Path | None = None,
    project_root: pathlib.Path | None = None,
    seed: bool = True,
    autodetect: bool | None = None,
    client_token: str | None = None,
) -> FastAPI:
    data_dir = pathlib.Path(data_dir or DATA_DIR)
    avatar_dir = data_dir / "avatars"
    tool_script_dir = data_dir / "tools"
    project_root = pathlib.Path(project_root or PROJECT_ROOT)
    if autodetect is None:
        autodetect = not os.environ.get("ALLCHAT_DISABLE_AUTODETECT")
    if client_token is None:
        client_token = os.environ.get("ALLCHAT_CLIENT_TOKEN") or ""

    hub = Hub()
    started_at = time.monotonic()
    jobs: dict[str, dict] = {}
    active_invocations: dict[str, dict] = {}
    executed_tools: dict[str, int] = {}
    manual_claims: dict[str, int] = {}
    # Fan-in for messages that call several tools at once: accumulate all tool
    # replies for that trigger message and wake the agent only once when done.
    tool_batches: dict[str, dict] = {}
    background: set[asyncio.Task] = set()

    def spawn(coro) -> None:
        task = asyncio.create_task(coro)
        background.add(task)
        task.add_done_callback(background.discard)

    def purge_room_state(user: dict, room_id: str) -> None:
        """Drop a user's per-room agent session and read marker."""
        sessions = (user.get("agent") or {}).get("sessions")
        if isinstance(sessions, dict):
            sessions.pop(room_id, None)
        reads = user.get("reads")
        if isinstance(reads, dict):
            reads.pop(room_id, None)

    def write_tool_script(tool_id: str, language: str, code: str) -> str:
        ext = TOOL_LANGUAGES[language]
        tool_script_dir.mkdir(parents=True, exist_ok=True)
        path = tool_script_dir / f"{tool_id}.{ext}"
        tmp = path.with_suffix(f".{ext}.tmp")
        tmp.write_text(code, encoding="utf-8")
        with contextlib.suppress(OSError):
            os.chmod(tmp, 0o600)
        tmp.replace(path)
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
        for other in TOOL_LANGUAGES.values():
            if other != ext:
                with contextlib.suppress(OSError):
                    (tool_script_dir / f"{tool_id}.{other}").unlink()
        return str(path)

    def remove_tool_script(tool_id: str) -> None:
        for ext in TOOL_LANGUAGES.values():
            with contextlib.suppress(OSError):
                (tool_script_dir / f"{tool_id}.{ext}").unlink()

    def remove_local_avatar(image_url: str) -> None:
        """Delete an uploaded avatar file when a profile stops using it."""
        if not isinstance(image_url, str) or not image_url.startswith(AVATAR_PREFIX):
            return
        name = image_url[len(AVATAR_PREFIX):]
        if not AVATAR_NAME_RE.match(name):
            return
        with contextlib.suppress(OSError):
            (avatar_dir / name).unlink()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if autodetect:
            detected = await detect_local_opencode()
        else:
            detected = {"url": "", "username": "opencode", "password": "", "source": "disabled"}
        app.state.detected = detected
        store = await Store(data_dir, project_root, opencode=detected if detected["url"] else None, seed=seed).init()
        app.state.store = store

        async def prune_loop() -> None:
            while True:
                await asyncio.sleep(30)
                cutoff = now_ms() - JOB_TTL_MS
                for job_id, job in list(jobs.items()):
                    if job["createdAt"] < cutoff or job["done"]:
                        jobs.pop(job_id, None)
                for key, at in list(executed_tools.items()):
                    if at < cutoff:
                        executed_tools.pop(key, None)
                for key, at in list(manual_claims.items()):
                    if at < cutoff:
                        manual_claims.pop(key, None)

        pruner = asyncio.create_task(prune_loop())
        try:
            yield
        finally:
            pruner.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await pruner
            for task in list(background):
                task.cancel()
            await store.close()

    app = FastAPI(title="AllChat relay", version=VERSION, lifespan=lifespan)

    @app.exception_handler(ApiError)
    async def api_error_handler(_request: Request, error: ApiError) -> JSONResponse:
        return JSONResponse(
            status_code=error.status,
            content={"error": {"status": error.status, "message": error.message, "tag": error.tag, **error.extra}},
        )

    if client_token:

        @app.middleware("http")
        async def require_client_token(request: Request, call_next):
            path = request.url.path
            if (path == "/api" or path.startswith("/api/")) and request.headers.get(CLIENT_TOKEN_HEADER) != client_token:
                return JSONResponse(
                    status_code=401,
                    content={
                        "error": {
                            "status": 401,
                            "message": "This relay only accepts requests from AllChat client nodes.",
                            "tag": "client-token",
                        }
                    },
                )
            return await call_next(request)

    @app.middleware("http")
    async def authenticate(request: Request, call_next):
        """Every API call except login/register/health needs a session cookie.

        Identity always comes from the session, never from the request body, so a
        client cannot speak for another participant.
        """
        path = request.url.path
        if not path.startswith("/api") or path in PUBLIC_API:
            return await call_next(request)
        store = request.app.state.store
        user = store.session_user(request.cookies.get(SESSION_COOKIE))
        if not user:
            return JSONResponse(
                status_code=401,
                content={
                    "error": {
                        "status": 401,
                        "message": "Sign in to continue.",
                        "tag": "auth-required",
                    }
                },
            )
        request.state.user = user
        request.state.session_token = request.cookies.get(SESSION_COOKIE)
        return await call_next(request)

    @app.exception_handler(Exception)
    async def unhandled_handler(_request: Request, error: Exception) -> JSONResponse:
        log.exception("unhandled error: %s", error)
        return JSONResponse(
            status_code=500,
            content={"error": {"status": 500, "message": str(error) or "Internal error", "tag": None}},
        )

    def store_of(app_or_request) -> Store:
        return app_or_request.app.state.store

    def actor(request: Request) -> dict:
        return request.state.user

    def set_session_cookie(response, token: str, request: Request) -> None:
        response.set_cookie(
            SESSION_COOKIE,
            token,
            max_age=SESSION_TTL_MS // 1000,
            httponly=True,
            samesite="lax",
            secure=request.url.scheme == "https",
            path="/",
        )

    # ------------------------------------------------------------------
    # Job/agent plumbing
    # ------------------------------------------------------------------
    def make_message(*, room: dict, author: dict, kind: str, text: str, parent: dict | None = None, meta: dict | None = None, mentions: list[str] | None = None) -> dict:
        chain_id = parent["chainId"] if parent else new_id("c")
        if kind == "human":
            # A human stepping into a thread starts a new round. Earlier turns
            # must not consume this person's hop budget or silence responders.
            responders: list[str] = []
            hops: dict[str, int] = {}
        elif parent:
            responders = sorted({*parent.get("responders", []), parent["authorId"]})
            hops = dict(parent.get("hops") or {})
            # Hop budgets bound agents only; tools are unlimited and their
            # output must not consume an agent's budget.
            if kind != "tool":
                hops[author["id"]] = hops.get(author["id"], 0) + 1
        else:
            responders = []
            hops = {}
        return {
            "id": new_id("m"),
            "roomId": room["id"],
            "authorId": author["id"],
            "kind": kind,
            "text": text,
            "createdAt": now_ms(),
            "mentions": mentions or [],
            "parentId": parent["id"] if parent else None,
            "depth": parent["depth"] + 1 if parent else 0,
            "chainId": chain_id,
            "responders": responders,
            "hops": hops,
            "meta": meta or {},
        }

    async def post_message(store: Store, message: dict, *, forward: bool = True) -> dict:
        store.add_message(message)
        room = store.room_by_id(message.get("roomId"))
        audience = room_audience(store, room) if room else None
        await hub.broadcast({"type": "message", "message": message}, user_ids=audience)
        if forward and room:
            await forward_message(store, room, message)
        return message

    def group_contains(store: Store, outer_id: str, inner_id: str, seen: set[str] | None = None) -> bool:
        """True when ``inner_id`` is ``outer_id`` or reachable through its group members."""
        if outer_id == inner_id:
            return True
        seen = set() if seen is None else seen
        if outer_id in seen:
            return False
        seen.add(outer_id)
        room = store.room_by_id(outer_id)
        if not room:
            return False
        for member in room.get("memberIds") or []:
            if member == inner_id:
                return True
            if store.room_by_id(member) and group_contains(store, member, inner_id, seen):
                return True
        return False

    def find_forward_copy(store: Store, source_room_id: str, source_message_id: str, target_room_id: str) -> dict | None:
        for item in reversed(store.messages_for(target_room_id)):
            forward = (item.get("meta") or {}).get("forwardedFrom")
            if forward and forward.get("roomId") == source_room_id and forward.get("messageId") == source_message_id:
                return item
        return None

    async def copy_forwarded_message(
        store: Store,
        source: dict,
        target_room: dict,
        *,
        author: dict,
        parent: dict | None,
        dispatch: bool,
        as_group: bool = False,
    ) -> dict:
        if as_group:
            # A subgroup answers on its own behalf in the parent group; only
            # the final answer delivered there carries the forward tag.
            meta = {
                "forwardedFrom": {"roomId": source["roomId"], "messageId": source["id"]},
                "forwardedAnswer": True,
            }
            mentions = []
            kind = "group"
        else:
            meta = dict(source.get("meta") or {})
            meta["forwardedFrom"] = {"roomId": source["roomId"], "messageId": source["id"]}
            meta.pop("forwardedAnswer", None)
            target_members = set(room_audience(store, target_room))
            mentions = [uid for uid in (source.get("mentions") or []) if uid in target_members]
            kind = source.get("kind") or "human"
        copy = make_message(
            room=target_room,
            author=author,
            kind=kind,
            text=source.get("text") or "",
            parent=parent,
            mentions=mentions,
            meta=meta,
        )
        await post_message(store, copy, forward=False)
        if dispatch:
            spawn(dispatch_message(store, copy, target_room, parent))
        return copy

    async def forward_message(store: Store, room: dict, message: dict) -> None:
        """Bridge a parent-room message into subgroups, or a subgroup answer back."""
        meta = message.get("meta") or {}
        if meta.get("forwardedFrom") or meta.get("seeded"):
            return
        if message.get("kind") == "system":
            return
        author = store.user_by_id(message.get("authorId"))
        if not author:
            return
        author_id = author["id"]

        # Parent group -> subgroups whose members include the author. A group
        # can be @mentioned to address just that subgroup.
        if room.get("type") == "group":
            group_members = []
            for member_id in room.get("memberIds") or []:
                group = store.room_by_id(member_id)
                if group and group.get("type") == "group" and group["id"] != room["id"]:
                    group_members.append(group)
            if group_members:
                mentioned = set(message.get("mentions") or [])
                named_groups = [group for group in group_members if group["id"] in mentioned]
                targets = named_groups or group_members
                for target in targets:
                    if not room_allows_user(store, target, author_id):
                        continue
                    parent_copy = None
                    if message.get("parentId"):
                        parent_src = store.find_message(room["id"], message["parentId"])
                        if parent_src:
                            pf = (parent_src.get("meta") or {}).get("forwardedFrom")
                            if pf and pf.get("roomId") == target["id"]:
                                parent_copy = store.find_message(target["id"], pf.get("messageId"))
                            else:
                                parent_copy = find_forward_copy(
                                    store, room["id"], parent_src["id"], target["id"]
                                )
                    await copy_forwarded_message(
                        store, message, target, author=author, parent=parent_copy, dispatch=True
                    )

        # Subgroup answer -> parent groups whose thread this message belongs to.
        if room.get("type") == "group":
            for parent in list(store.rooms):
                if parent.get("type") != "group" or parent["id"] == room["id"]:
                    continue
                if room["id"] not in (parent.get("memberIds") or []):
                    continue
                ancestor = message
                seen: set[str] = set()
                origin = None
                while ancestor and ancestor["id"] not in seen:
                    seen.add(ancestor["id"])
                    pf = (ancestor.get("meta") or {}).get("forwardedFrom")
                    if pf and pf.get("roomId") == parent["id"]:
                        origin = ancestor
                        break
                    pid = ancestor.get("parentId")
                    ancestor = store.find_message(room["id"], pid) if pid else None
                if not origin:
                    continue
                parent_target = None
                if message.get("parentId"):
                    parent_src = store.find_message(room["id"], message["parentId"])
                    if parent_src:
                        pf = (parent_src.get("meta") or {}).get("forwardedFrom")
                        if pf and pf.get("roomId") == parent["id"]:
                            parent_target = store.find_message(parent["id"], pf.get("messageId"))
                        else:
                            parent_target = find_forward_copy(
                                store, room["id"], parent_src["id"], parent["id"]
                            )
                await copy_forwarded_message(
                    store,
                    message,
                    parent,
                    author=room,
                    parent=parent_target,
                    dispatch=False,
                    as_group=True,
                )

    async def enqueue_agent_job(*, user: dict, room: dict, message: dict, reason: str) -> dict:
        job = {
            "jobId": new_id("job"),
            "userId": user["id"],
            "roomId": room["id"],
            "messageId": message["id"],
            "reason": reason,
            "depth": message["depth"],
            "createdAt": now_ms(),
            "claimed": False,
            "done": False,
        }
        jobs[job["jobId"]] = job
        # A job belongs to one person. Send it only to their sockets: another
        # teammate's tab must not see it, and could not claim it (the session
        # identity is checked at invoke time).
        await hub.send_to(
            job["userId"],
            {
                "type": "agent:job",
                "jobId": job["jobId"],
                "userId": job["userId"],
                "roomId": job["roomId"],
                "messageId": job["messageId"],
                "reason": job["reason"],
                "depth": job["depth"],
            },
        )
        return job

    async def dispatch_message(store: Store, message: dict, room: dict, parent: dict | None) -> None:
        plan = plan_dispatch(
            message=message,
            room=room,
            users=store.users,
            parent=parent,
            max_hops=MAX_HOPS,
        )
        if plan["blockedBy"] == "max-hops":
            await hub.broadcast(
                {
                    "type": "toast",
                    "level": "warn",
                    # `code` + `params` let the web client localise the text; the
                    # English `message` stays as a fallback for other consumers.
                    "code": "status.chainLimit",
                    "params": {"max": MAX_HOPS},
                    "message": f"Chain paused: an agent reached its {MAX_HOPS}-message limit in this round.",
                },
                user_ids=room_audience(store, room),
            )
            return
        # Triage is only meaningful for agents whose owner has a live tab. Tell
        # the room which ones are considering a reply before their jobs arrive,
        # so the waiting zone is already populated when typing starts.
        triage_ids = {
            job["user"]["id"]
            for job in plan["agentJobs"]
            if job["reason"] == "triage" and hub.is_online(job["user"]["id"])
        }
        if triage_ids:
            await hub.broadcast(
                {
                    "type": "triage:start",
                    "roomId": room["id"],
                    "messageId": message["id"],
                    "userIds": sorted(triage_ids),
                },
                user_ids=room_audience(store, room),
            )
        for job in plan["agentJobs"]:
            if job["reason"] == "triage" and job["user"]["id"] not in triage_ids:
                continue
            await enqueue_agent_job(user=job["user"], room=room, message=message, reason=job["reason"])
        tool_jobs = plan["toolJobs"]
        if len(tool_jobs) > 1:
            tool_batches[message["id"]] = {"pending": len(tool_jobs)}
        split_lines = len(tool_jobs) > 1
        for job in tool_jobs:
            spawn(
                execute_tool_job(
                    store,
                    tool=job["user"],
                    room=room,
                    message=message,
                    split_lines=split_lines,
                )
            )

    async def execute_tool_job(
        store: Store,
        *,
        tool: dict,
        room: dict,
        message: dict,
        split_lines: bool = False,
    ) -> None:
        key = f"{message['id']}:{tool['id']}"
        if key in executed_tools:
            return
        # A tool is private to its owner and only runs inside its owner's room.
        owner = tool.get("ownerId")
        if owner and owner != room.get("createdBy"):
            return
        executed_tools[key] = now_ms()

        author = store.user_by_id(message.get("authorId"))
        viewer_id = (
            author["id"]
            if author and author.get("kind") == "human"
            else room.get("createdBy")
        )
        if message.get("kind") == "agent" or split_lines:
            # Agent messages and multi-tool human messages carry one tool call
            # per line: extract this tool's own call line so each tool receives
            # only its instruction, not the whole multi-line message.
            command_text = tool_command_line(message.get("text"), tool.get("handle") or "")
            if command_text is None:
                command_text = strip_mentions(
                    message.get("text"), mention_targets(store, room, viewer_id)
                )
            elif split_lines:
                command_text = strip_mentions(
                    command_text, mention_targets(store, room, viewer_id)
                )
        else:
            command_text = strip_mentions(
                message.get("text"), mention_targets(store, room, viewer_id)
            )
        await hub.broadcast(
            {"type": "agent:typing", "roomId": room["id"], "userId": tool["id"], "state": "start", "kind": "tool"},
            user_ids=room_audience(store, room),
        )

        result = await run_tool_script(
            tool_user=tool,
            command_text=command_text,
            full_message=message.get("text") or "",
            room=room,
            from_user=author or {},
            project_root=str(project_root),
        )
        await hub.broadcast(
            {"type": "agent:typing", "roomId": room["id"], "userId": tool["id"], "state": "stop", "kind": "tool"},
            user_ids=room_audience(store, room),
        )

        output = format_tool_output(result)
        reply = make_message(
            room=room,
            author=tool,
            kind="tool",
            text=truncate(output, MAX_TEXT)[0],
            parent=message,
            mentions=[],
            meta={
                "tool": {
                    "command": command_text,
                    "exitCode": result["exitCode"],
                    "durationMs": result["durationMs"],
                    "timedOut": result["timedOut"],
                    "truncated": len(output) > MAX_TEXT,
                }
            },
        )
        await post_message(store, reply)
        batch = tool_batches.get(message["id"])
        if batch is not None:
            batch["pending"] -= 1
            if batch["pending"] > 0:
                # Wait for the remaining sibling tool jobs; only the final
                # completion dispatches the combined tool-result callback.
                return
            tool_batches.pop(message["id"], None)
        await dispatch_message(store, reply, room, message)

    async def invoke_agent_for_user(
        store: Store,
        *,
        user_id: str,
        room_id: str,
        message_id: str | None = None,
        question_text: str | None = None,
        reason: str | None = None,
    ) -> dict:
        user = store.user_by_id(user_id)
        if not user or user.get("kind") != "human":
            raise ApiError("Unknown human participant.", 404)
        agent = user.get("agent") or {}
        if not agent.get("enabled"):
            raise ApiError(f"{user['displayName']} has no enabled agent.", 400)
        room = store.room_by_id(room_id)
        if not room or not room_allows_user(store, room, user_id):
            raise ApiError("User is not a member of this room.", 403)
        if question_text:
            # A `/agent <question>` turn has no chat message yet: the question is
            # spoken directly to the agent and only the combined card is stored.
            message = {
                "id": None,
                "roomId": room_id,
                "authorId": user_id,
                "kind": "human",
                "text": question_text,
                "createdAt": now_ms(),
                "meta": {},
            }
        else:
            message = next((m for m in store.messages_for(room_id) if m["id"] == message_id), None)
            if not message:
                raise ApiError("Message not found.", 404)
        if not agent.get("url") or not is_safe_agent_url(agent["url"]):
            raise ApiError("Configure a valid OpenCode URL for this profile first.", 400)
        if user_id in active_invocations:
            raise ApiError(f"{user['displayName']}'s agent is already working.", 409)

        prompt_reason = (
            "tool-result" if message.get("kind") == "tool" else reason or "mention"
        )
        is_triage = prompt_reason == "triage"

        cancel_event = asyncio.Event()
        done_event = asyncio.Event()
        active_invocations[user_id] = {
            "startedAt": now_ms(),
            "messageId": message_id,
            "roomId": room_id,
            "cancel": cancel_event,
            "done": done_event,
        }
        await hub.broadcast(
            {
                "type": "agent:typing",
                "roomId": room_id,
                "userId": user_id,
                "state": "start",
                "kind": "agent",
                # Triage is speculative: the client shows it in the waiting
                # zone, not as a normal typing row in the message history.
                "triage": is_triage,
            },
            user_ids=room_audience(store, room),
        )
        started_at = now_ms()

        client = OpencodeClient(agent["url"], agent.get("username") or "opencode", agent.get("password") or "")
        model = parse_model_ref(agent.get("model"))
        directory = agent.get("directory") or str(project_root)
        session_id = (agent.get("sessions") or {}).get(room_id)
        retried = False

        async def delta(payload: dict) -> None:
            await hub.broadcast(
                {"type": "agent:delta", **payload}, user_ids=room_audience(store, room)
            )

        async def run() -> dict:
            nonlocal session_id
            if not session_id:
                created = await client.create_session(
                    title=f"AllChat · #{room['name']} · {user['displayName']}",
                    model=model,
                    agent_id=agent.get("agentID"),
                    directory=directory,
                )
                session_id = (created or {}).get("id")
                if not session_id:
                    raise OpencodeError("OpenCode did not return a session id.")
                agent.setdefault("sessions", {})[room_id] = session_id
                store.save()

            history = store.messages_for(room_id)
            if question_text:
                transcript = history[-14:]
            else:
                index = next((i for i, item in enumerate(history) if item["id"] == message["id"]), -1)
                transcript = history[: index if index >= 0 else len(history)][-14:]

            original_request = None
            if message.get("kind") == "tool" and message.get("parentId"):
                agent_message = next((m for m in history if m["id"] == message["parentId"]), None)
                if agent_message and agent_message.get("parentId"):
                    human_message = next((m for m in history if m["id"] == agent_message["parentId"]), None)
                    if human_message:
                        human_author = store.user_by_id(human_message["authorId"])
                        original_request = (
                            f"@{human_author['handle']}: {human_message['text']}" if human_author else f"someone: {human_message['text']}"
                        )
                if not original_request and agent_message:
                    question = as_string((agent_message.get("meta") or {}).get("question"), 20000).strip()
                    if question:
                        original_request = question

            tool_results = []
            if prompt_reason == "tool-result" and message.get("parentId"):
                tool_results = [
                    item
                    for item in history
                    if item.get("kind") == "tool"
                    and item.get("parentId") == message.get("parentId")
                ]
            prompt_text = build_agent_prompt(
                owner=user,
                room=room,
                users=visible_users_for(store, user_id),
                transcript_messages=transcript,
                message=message,
                reason=prompt_reason,
                original_request=original_request,
                tool_results=tool_results,
            )
            since = now_ms()

            async def on_delta(text: str) -> None:
                # Triage is speculative: don't stream a draft that may turn into
                # NO_REPLY. The typing row stays on "thinking" and only the final
                # decision is posted (if it is a real answer).
                if prompt_reason == "triage":
                    return
                await delta({"roomId": room_id, "userId": user_id, "messageId": message_id, "text": text})

            # Real streaming: token chunks arrive on OpenCode's event bus. The
            # polling loop is kept only to detect completion, errors and idle.
            stream_ready = asyncio.Event()
            stream_stop = asyncio.Event()
            stream_task = asyncio.create_task(
                client.stream_text(
                    session_id, on_delta=on_delta, ready=stream_ready, stop=stream_stop
                )
            )
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(stream_ready.wait(), timeout=2)
            try:
                await client.prompt(session_id, prompt_text)
                return await client.wait_for_reply(
                    session_id, since=since, timeout_ms=180_000, poll_ms=250
                )
            finally:
                stream_stop.set()
                stream_task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await stream_task

        cancelled = False

        async def run_cancellable() -> tuple[dict | None, bool]:
            task = asyncio.create_task(run())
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

        try:
            try:
                reply, cancelled = await run_cancellable()
            except OpencodeError as error:
                if error.status == 404 and not retried:
                    retried = True
                    (agent.get("sessions") or {}).pop(room_id, None)
                    store.save()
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
            return {
                "ok": True,
                "text": "" if suppressed else reply_text,
                "suppressed": suppressed,
                "partial": reply["partial"] and not suppressed,
                "sessionId": session_id,
                "model": model_info,
                "durationMs": now_ms() - started_at,
                "usage": (reply.get("message") or {}).get("tokens"),
            }
        finally:
            active_invocations.pop(user_id, None)
            await hub.broadcast(
                {
                    "type": "agent:typing",
                    "roomId": room_id,
                    "userId": user_id,
                    "state": "stop",
                    "kind": "agent",
                    "triage": is_triage,
                },
                user_ids=room_audience(store, room),
            )
            if cancelled:
                await hub.broadcast(
                    {
                        "type": "agent:cancelled",
                        "roomId": room_id,
                        "userId": user_id,
                    },
                    user_ids=room_audience(store, room),
                )
            done_event.set()

    # ------------------------------------------------------------------
    # REST API
    # ------------------------------------------------------------------
    # ------------------------------------------------------------------
    # Authentication
    # ------------------------------------------------------------------
    @app.post("/api/auth/register")
    async def register(request: Request):
        store = store_of(request)
        body = await _read_json(request)
        handle = as_string(body.get("handle"), 40).strip().lower()
        if not is_valid_handle(handle):
            raise ApiError("Handle must be 2–32 chars: lowercase letters, digits, _ or -.")
        if store.user_by_handle(handle):
            raise ApiError("That handle is already taken.", 409)

        password_error = validate_password(body.get("password"))
        if password_error:
            raise ApiError(password_error)

        avatar = body.get("avatar") or {}
        registered_image = as_string(avatar.get("imageUrl"), 1200).strip()
        if registered_image and not is_safe_avatar_image_url(registered_image):
            raise ApiError("Avatar image must be an http(s) URL or an uploaded avatar.")

        user = {
            "id": new_id("u"),
            "handle": handle,
            "displayName": as_string(body.get("displayName"), 80).strip() or handle,
            "kind": "human",
            "role": as_string(body.get("role"), 80) or "Team member",
            "description": as_string(body.get("description"), 400),
            "avatar": {
                "emoji": as_string(avatar.get("emoji"), 8) or "🙂",
                "color": as_string(avatar.get("color"), 16) or "#7c5cff",
                **({"imageUrl": registered_image} if registered_image else {}),
            },
            "status": "online",
            "createdAt": now_ms(),
            "passwordHash": hash_password(body["password"]),
        }

        incoming_agent = body.get("agent") or {}
        detected = request.app.state.detected
        agent_url = as_string(incoming_agent.get("url"), 300).strip() or (detected["url"] or "")
        if agent_url and not is_safe_agent_url(agent_url):
            raise ApiError("Agent URL must be a safe http(s) URL.")
        user["agent"] = {
            "enabled": bool(incoming_agent.get("enabled")),
            "url": agent_url,
            "username": as_string(incoming_agent.get("username"), 120) or detected["username"] or "opencode",
            "password": as_string(incoming_agent.get("password"), 400)
            or (detected["password"] if agent_url == detected["url"] else ""),
            "model": parse_model_ref(incoming_agent.get("model")) if incoming_agent.get("model") else None,
            "agentID": as_string(incoming_agent.get("agentID"), 80) or None,
            "directory": as_string(incoming_agent.get("directory"), 500) or str(project_root),
            "trigger": normalize_trigger(incoming_agent.get("trigger")),
            "sessions": {},
        }

        store.add_user(user)

        # A newcomer joins the shared general room when one exists. Other group
        # rooms are joined only by invitation, and DMs stay private. No general
        # room is created implicitly.
        general = next(
            (
                room
                for room in store.rooms
                if room.get("type") == "group" and room.get("isGeneral")
            ),
            None,
        )
        changed_rooms = []
        if general and user["id"] not in general.get("memberIds", []):
            general.setdefault("memberIds", []).append(user["id"])
            store.update_room(general["id"], {})
            changed_rooms.append(general)

        for room in changed_rooms:
            await hub.broadcast(
                {"type": "room", "room": _room_payload(store, room)},
                user_ids=room_audience(store, room),
            )
        await hub.broadcast({"type": "user", "user": sanitize_user(user)})

        token = store.create_session(user["id"], SESSION_TTL_MS)
        response = JSONResponse({"user": sanitize_user(user)})
        set_session_cookie(response, token, request)
        return response

    @app.get("/api/auth/session")
    async def auth_session(request: Request):
        """Public probe: tells the page whether a session cookie is valid.

        Always 200 so a signed-out visitor does not produce a failed request in
        the browser console.
        """
        store = store_of(request)
        user = store.session_user(request.cookies.get(SESSION_COOKIE))
        if not user:
            return {"authenticated": False}
        return {"authenticated": True, "user": sanitize_user(user)}

    @app.post("/api/auth/login")
    async def login(request: Request):
        store = store_of(request)
        body = await _read_json(request)
        handle = as_string(body.get("handle"), 40).strip().lower()
        password = body.get("password")
        user = store.user_by_handle(handle)
        if not user or user.get("kind") != "human" or not verify_password(password, user.get("passwordHash")):
            raise ApiError("Wrong handle or password.", 401, tag="bad-credentials")
        token = store.create_session(user["id"], SESSION_TTL_MS)
        response = JSONResponse(
            {
                "user": sanitize_user(user),
                # Only hint the seeded password for accounts that still use it.
                "demoPassword": DEMO_PASSWORD
                if verify_password(DEMO_PASSWORD, user.get("passwordHash"))
                else None,
            }
        )
        set_session_cookie(response, token, request)
        return response

    @app.post("/api/auth/logout")
    async def logout(request: Request):
        store = store_of(request)
        store.delete_session(request.state.session_token)
        response = JSONResponse({"ok": True})
        response.delete_cookie(SESSION_COOKIE, path="/")
        return response

    @app.get("/api/auth/me")
    async def auth_me(request: Request):
        user = request.state.user
        return {"user": sanitize_user(user)}

    @app.get("/api/health")
    async def health(request: Request) -> dict:
        store = store_of(request)
        return {
            "ok": True,
            "version": VERSION,
            "uptime": int(time.monotonic() - started_at),
            "users": len(store.users),
            "rooms": len(store.rooms),
            "maxHops": MAX_HOPS,
        }

    @app.get("/api/bootstrap")
    async def bootstrap(request: Request) -> dict:
        store = store_of(request)
        detected = request.app.state.detected
        me = actor(request)
        my_rooms = [room for room in store.rooms if room_allows_user(store, room, me["id"])]
        directory_ids: set[str] = set()
        for room in my_rooms:
            for member in room.get("memberIds") or []:
                group = store.room_by_id(member)
                if group and group.get("type") == "group":
                    directory_ids.add(group["id"])
        group_directory = [
            {
                "id": group["id"],
                "name": group["name"],
                "handle": group.get("handle") or "",
                "type": "group",
                "topic": group.get("topic") or "",
                "memberIds": [],
            }
            for group in (store.room_by_id(member_id) for member_id in sorted(directory_ids))
            if group
        ]
        return {
            "me": sanitize_user(me),
            "users": sanitize_users(visible_users_for(store, me["id"])),
            "rooms": [_room_payload_for(store, room, me) for room in my_rooms],
            "groupDirectory": group_directory,
            "online": hub.online_user_ids(),
            "settings": {"maxHops": MAX_HOPS, "version": VERSION},
            "defaults": {
                "opencode": {
                    "url": detected["url"],
                    "username": detected["username"],
                    "hasPassword": bool(detected["password"]),
                    "source": detected["source"],
                },
                "projectRoot": str(project_root),
            },
        }

    @app.get("/api/users")
    async def list_users(request: Request) -> dict:
        store = store_of(request)
        me = actor(request)
        return {"users": sanitize_users(visible_users_for(store, me["id"]))}

    @app.post("/api/users", status_code=201)
    async def create_user(request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        me = actor(request)
        if body.get("kind") != "tool":
            raise ApiError("People sign up through the registration form; this endpoint creates tools.", 400)
        if me.get("kind") != "human":
            raise ApiError("Only people can create tools.", 403)
        kind = "tool"
        handle = as_string(body.get("handle"), 40).strip().lower()
        if not is_valid_handle(handle):
            raise ApiError("Handle must be 2–32 chars: lowercase letters, digits, _ or -.")
        if store.user_by_handle(handle):
            raise ApiError("That handle is already taken.", 409)

        avatar = body.get("avatar") or {}
        user_id = new_id("t" if kind == "tool" else "u")
        user = {
            "id": user_id,
            "handle": handle,
            "displayName": as_string(body.get("displayName"), 80).strip() or handle,
            "kind": kind,
            "ownerId": me["id"],
            "role": as_string(body.get("role"), 80) or ("Tool" if kind == "tool" else "Team member"),
            "description": as_string(body.get("description"), 400),
            "avatar": {
                "emoji": as_string(avatar.get("emoji"), 8) or ("🧰" if kind == "tool" else "🙂"),
                "color": as_string(avatar.get("color"), 16) or "#7c5cff",
            },
            "status": "offline",
            "createdAt": now_ms(),
        }

        tool = body.get("tool") or {}
        mode_in = tool.get("mode")
        if mode_in is not None and mode_in not in ("code", "command"):
            raise ApiError("Tool mode must be code or command.")
        language_in = tool.get("language")
        if language_in is not None and language_in not in TOOL_LANGUAGES:
            raise ApiError("Tool language must be python or bash.")
        language = language_in or "python"
        code = validate_tool_code(tool.get("code"))
        command = as_string(tool.get("command"), 500).strip()
        mode = mode_in or ("code" if code.strip() else "command")
        tool_config = {
            "mode": mode,
            "cwd": as_string(tool.get("cwd"), 500).strip() or str(project_root),
            "timeoutMs": min(max(int(tool.get("timeoutMs") or 20_000), 1_000), 120_000),
            "description": as_string(tool.get("description"), 400),
        }
        if mode == "code":
            if not code.strip():
                raise ApiError("Write some code or switch to Command template.")
            script_path = write_tool_script(user_id, language, code)
            tool_config.update(
                {
                    "command": tool_auto_command(language, script_path),
                    "language": language,
                    "code": code,
                    "scriptPath": script_path,
                    "autoCommand": True,
                }
            )
        else:
            if not command:
                raise ApiError("A tool needs a command template.")
            tool_config["command"] = command
            tool_config["autoCommand"] = False
        user["tool"] = tool_config

        store.add_user(user)
        await hub.broadcast(
            {"type": "user", "user": sanitize_user(user)}, user_ids=[me["id"]]
        )
        return {"user": sanitize_user(user)}

    @app.patch("/api/users/{user_id}")
    async def patch_user(user_id: str, request: Request) -> dict:
        store = store_of(request)
        user = store.user_by_id(user_id)
        if not user:
            raise ApiError("Unknown participant.", 404)
        me = actor(request)
        if user.get("kind") == "tool":
            if user.get("ownerId") != me["id"]:
                raise ApiError("Unknown participant.", 404)
        elif user["id"] != me["id"]:
            raise ApiError("You can only edit your own profile.", 403)
        body = await _read_json(request)

        if body.get("displayName") is not None:
            user["displayName"] = as_string(body.get("displayName"), 80).strip() or user["displayName"]
        if body.get("role") is not None:
            user["role"] = as_string(body.get("role"), 80)
        if body.get("description") is not None:
            user["description"] = as_string(body.get("description"), 400)
        if body.get("status") in ("online", "away", "offline"):
            user["status"] = body["status"]
        if body.get("avatar"):
            avatar = body["avatar"]
            old_avatar = user.get("avatar") or {}
            old_image = old_avatar.get("imageUrl") or ""
            if "imageUrl" in avatar:
                image_url = as_string(avatar.get("imageUrl"), 1200).strip()
                if image_url and not is_safe_avatar_image_url(image_url):
                    raise ApiError("Avatar image must be an http(s) URL or an uploaded avatar.")
            else:
                image_url = old_image
            user["avatar"] = {
                "emoji": as_string(avatar.get("emoji"), 8) or old_avatar.get("emoji") or "🙂",
                "color": as_string(avatar.get("color"), 16) or old_avatar.get("color") or "#7c5cff",
            }
            if image_url:
                user["avatar"]["imageUrl"] = image_url
            if image_url != old_image:
                remove_local_avatar(old_image)

        if user.get("kind") == "human" and body.get("agent"):
            incoming = body["agent"]
            agent = user.get("agent") or {
                "enabled": False,
                "url": "",
                "username": "opencode",
                "password": "",
                "model": None,
                "agentID": None,
                "directory": str(project_root),
                "trigger": "mention",
                "sessions": {},
            }
            reset_sessions = False
            credentials_changed = False

            if incoming.get("enabled") is not None:
                agent["enabled"] = bool(incoming["enabled"])
            if incoming.get("url") is not None:
                url = as_string(incoming["url"], 300).strip()
                if url and not is_safe_agent_url(url):
                    raise ApiError("Agent URL must be a safe http(s) URL.")
                if url != agent.get("url"):
                    reset_sessions = True
                    if not incoming.get("password"):
                        credentials_changed = True
                agent["url"] = url
            if incoming.get("username") is not None:
                agent["username"] = as_string(incoming["username"], 120) or "opencode"
            if incoming.get("password"):
                agent["password"] = as_string(incoming["password"], 400)
                credentials_changed = True
            if incoming.get("clearPassword"):
                agent["password"] = ""
                credentials_changed = True
            if incoming.get("trigger") is not None:
                trigger = incoming["trigger"]
                if trigger not in AGENT_TRIGGERS and trigger not in LEGACY_TRIGGERS:
                    raise ApiError("Trigger must be mention or off.")
                agent["trigger"] = normalize_trigger(trigger)
            if incoming.get("model") is not None:
                agent["model"] = parse_model_ref(incoming["model"]) if incoming["model"] else None
            if incoming.get("agentID") is not None:
                agent["agentID"] = as_string(incoming["agentID"], 80) or None
            if incoming.get("directory") is not None:
                agent["directory"] = as_string(incoming["directory"], 500) or None

            if reset_sessions or credentials_changed or incoming.get("model") is not None or incoming.get("agentID") is not None:
                agent["sessions"] = {}
            if reset_sessions and not incoming.get("password"):
                agent["password"] = ""
            user["agent"] = agent

        if user.get("kind") == "tool" and body.get("tool"):
            incoming = body["tool"]
            current = user.get("tool") or {}
            tool_id = user["id"]
            current_mode = current.get("mode") or (
                "code" if (current.get("code") or "").strip() else "command"
            )
            mode_in = incoming.get("mode")
            if mode_in is not None and mode_in not in ("code", "command"):
                raise ApiError("Tool mode must be code or command.")
            mode = mode_in or current_mode
            old_language = current.get("language") or "python"
            language = old_language
            if incoming.get("language") is not None:
                if incoming["language"] not in TOOL_LANGUAGES:
                    raise ApiError("Tool language must be python or bash.")
                language = incoming["language"]
            code_provided = "code" in incoming and incoming.get("code") is not None
            code = validate_tool_code(incoming.get("code")) if code_provided else (current.get("code") or "")
            if incoming.get("command") is not None:
                command = as_string(incoming["command"], 500).strip()
            else:
                command = current.get("command") or ""
            new_config = {
                "mode": mode,
                "cwd": as_string(incoming["cwd"], 500) if incoming.get("cwd") is not None else current.get("cwd"),
                "timeoutMs": (
                    min(max(int(incoming.get("timeoutMs") or 20_000), 1_000), 120_000)
                    if incoming.get("timeoutMs") is not None
                    else current.get("timeoutMs")
                ),
                "description": (
                    as_string(incoming["description"], 400)
                    if incoming.get("description") is not None
                    else current.get("description")
                ),
            }
            if mode == "code":
                if not code.strip():
                    raise ApiError("Write some code or switch to Command template.")
                script_path = write_tool_script(tool_id, language, code)
                new_config.update(
                    {
                        "command": tool_auto_command(language, script_path),
                        "language": language,
                        "code": code,
                        "scriptPath": script_path,
                        "autoCommand": True,
                    }
                )
            else:
                if not command:
                    raise ApiError("A tool needs a command template.")
                new_config["command"] = command
                new_config["autoCommand"] = False
                # Keep saved code available so the user can switch back to Code.
                if code.strip():
                    script_path = write_tool_script(tool_id, language, code)
                    new_config.update(
                        {
                            "language": language,
                            "code": code,
                            "scriptPath": script_path,
                        }
                    )
                elif code_provided and (current.get("code") or "").strip():
                    remove_tool_script(tool_id)
            user["tool"] = new_config

        if user["id"] == me["id"] and body.get("password"):
            password_error = validate_password(body["password"])
            if password_error:
                raise ApiError(password_error)
            user["passwordHash"] = hash_password(body["password"])
            # Rotate: a password change signs out every other session.
            for token, entry in list(store.data["sessions"].items()):
                if entry.get("userId") == user["id"] and token != request.state.session_token:
                    store.data["sessions"].pop(token, None)

        store.save()
        event = {"type": "user", "user": sanitize_user(user)}
        if user.get("kind") == "tool":
            await hub.broadcast(event, user_ids=[me["id"]])
        else:
            await hub.broadcast(event)
        return {"user": sanitize_user(user)}

    @app.delete("/api/users/{user_id}")
    async def delete_user(user_id: str, request: Request) -> dict:
        store = store_of(request)
        user = store.user_by_id(user_id)
        if not user:
            raise ApiError("Unknown participant.", 404)
        me = actor(request)
        if user.get("kind") == "tool":
            if user.get("ownerId") != me["id"]:
                raise ApiError("Unknown participant.", 404)
        elif user["id"] != me["id"]:
            raise ApiError("You can only remove your own account.", 403)
        old_image = (user.get("avatar") or {}).get("imageUrl") or ""
        if user.get("kind") == "human":
            owned_tools = [
                tool
                for tool in store.users
                if tool.get("kind") == "tool" and tool.get("ownerId") == user_id
            ]
            for tool in owned_tools:
                tool_image = (tool.get("avatar") or {}).get("imageUrl") or ""
                store.remove_user(tool["id"])
                remove_local_avatar(tool_image)
                remove_tool_script(tool["id"])
        store.remove_user(user_id)
        remove_local_avatar(old_image)
        if user.get("kind") == "tool":
            remove_tool_script(user_id)
        if user.get("kind") == "tool":
            await hub.broadcast({"type": "user:removed", "userId": user_id}, user_ids=[me["id"]])
        else:
            await hub.broadcast({"type": "user:removed", "userId": user_id})
        return {"ok": True}

    @app.post("/api/avatars", status_code=201)
    async def upload_avatar(request: Request) -> dict:
        """Accept a raw image body (PNG/JPEG/WebP/GIF) and store it for the user."""
        actor(request)
        declared = request.headers.get("content-length")
        if declared:
            with contextlib.suppress(ValueError):
                if int(declared) > MAX_AVATAR_BYTES:
                    raise ApiError("Avatar must be 2 MB or smaller.", 413)
        raw = await request.body()
        if not raw:
            raise ApiError("Empty avatar upload.")
        if len(raw) > MAX_AVATAR_BYTES:
            raise ApiError("Avatar must be 2 MB or smaller.", 413)
        ext = detect_avatar_ext(raw)
        if not ext:
            raise ApiError("Avatar must be a PNG, JPEG, WebP or GIF image.")
        avatar_dir.mkdir(parents=True, exist_ok=True)
        name = f"{new_id('img')}.{ext}"
        path = avatar_dir / name
        path.write_bytes(raw)
        with contextlib.suppress(OSError):
            os.chmod(path, 0o600)
        return {
            "url": f"{AVATAR_PREFIX}{name}",
            "bytes": len(raw),
            "contentType": AVATAR_MEDIA[ext],
        }

    @app.get("/api/avatars/{name}")
    async def get_avatar(name: str) -> FileResponse:
        """Serve an uploaded avatar. Same-origin, session-protected, immutable."""
        if not AVATAR_NAME_RE.match(name):
            raise ApiError("Unknown avatar.", 404)
        path = avatar_dir / name
        if not path.is_file():
            raise ApiError("Unknown avatar.", 404)
        ext = path.suffix.lower().lstrip(".")
        return FileResponse(
            path,
            media_type=AVATAR_MEDIA.get(ext, "application/octet-stream"),
            headers={"Cache-Control": "private, max-age=31536000, immutable"},
        )

    @app.get("/api/rooms")
    async def list_rooms(request: Request) -> dict:
        store = store_of(request)
        user = actor(request)
        return {
            "rooms": [
                _room_payload_for(store, room, user)
                for room in store.rooms
                if room_allows_user(store, room, user["id"])
            ]
        }

    @app.post("/api/rooms", status_code=201)
    async def create_room(request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        room_type = "dm" if body.get("type") == "dm" else "group"
        raw_members = body.get("memberIds") if isinstance(body.get("memberIds"), list) else []
        created_by = actor(request)["id"]
        me_id = created_by
        human_ids, tool_ids, group_ids = split_room_members(store, raw_members)

        if room_type == "dm":
            if tool_ids or group_ids:
                raise ApiError("A DM can only contain people.", 400)
            member_ids = list(human_ids)
            if me_id not in member_ids:
                member_ids.append(me_id)
            self_chat = member_ids == [me_id]
            if len(member_ids) != 2 and not self_chat:
                raise ApiError("A DM needs two members, or a single member for a self-chat.")
            members = [store.user_by_id(member) for member in member_ids]
            if any(not m or m.get("kind") != "human" for m in members):
                raise ApiError("DMs are between human participants.")
            other_id = next((member for member in member_ids if member != me_id), me_id)
            existing = store.find_dm(me_id, other_id)
            if existing:
                return {"room": _room_payload(store, existing), "existing": True}
        else:
            if sum(bool(bucket) for bucket in (human_ids, tool_ids, group_ids)) > 1:
                raise ApiError("A group can contain only people, only tools, or only groups — never a mix.", 400)
            if group_ids:
                for group_id in group_ids:
                    if not room_allows_user(store, store.room_by_id(group_id), created_by):
                        raise ApiError("You must be a member of a group to add it.", 403)
                member_ids = list(group_ids)
                if not member_ids:
                    raise ApiError("A group needs at least one group.")
            elif tool_ids:
                for tool_id in tool_ids:
                    tool = store.user_by_id(tool_id)
                    if not tool or tool.get("ownerId") != me_id:
                        raise ApiError("You can only add your own tools.", 403)
                member_ids = list(tool_ids)
                if not member_ids:
                    raise ApiError("A tool group needs at least one tool.")
            else:
                member_ids = list(human_ids)
                if me_id not in member_ids:
                    member_ids.append(me_id)
                if len(member_ids) < 2:
                    raise ApiError("A group needs at least two members.")

        member_users = [store.user_by_id(member) for member in member_ids]
        member_entries = member_users + [
            room for member in member_ids for room in [store.room_by_id(member)] if room
        ]
        requested_name = as_string(body.get("name"), 60).strip()
        if room_type == "dm":
            if len(member_ids) == 1:
                name = requested_name or member_users[0]["displayName"]
            else:
                name = " & ".join(u["displayName"] for u in member_users if u)
            default_topic = "Message yourself" if len(member_ids) == 1 else "Direct message"
        else:
            name = (
                requested_name
                or " & ".join(
                    (entry.get("displayName") or entry.get("name"))
                    for entry in member_entries
                    if entry
                    and (
                        entry.get("kind") in ("human", "tool")
                        or entry.get("type") == "group"
                    )
                )
                or "New room"
            )
            default_topic = ""
        room = {
            "id": new_id("r"),
            "name": name,
            "type": room_type,
            "topic": as_string(body.get("topic"), 200) or default_topic,
            "memberIds": member_ids,
            "createdBy": created_by,
            "createdAt": now_ms(),
            "updatedAt": now_ms(),
        }
        if room_type == "group":
            room["handle"] = make_room_handle(store, name)
        store.add_room(room)
        await hub.broadcast(
            {
                "type": "room",
                "room": _room_payload(store, room),
                "groups": _group_summaries(store, room),
            },
            user_ids=room_audience(store, room),
        )
        return {"room": _room_payload(store, room)}

    @app.patch("/api/rooms/{room_id}")
    async def patch_room(room_id: str, request: Request) -> dict:
        store = store_of(request)
        user = actor(request)
        room = _room_for_member(store, room_id, user)
        old_audience = set(room_audience(store, room))
        body = await _read_json(request)
        new_name = None
        if body.get("name") is not None and room.get("type") == "group":
            new_name = as_string(body["name"], 60) or room["name"]
        new_topic = None
        if body.get("topic") is not None:
            new_topic = as_string(body["topic"], 200)
        if isinstance(body.get("memberIds"), list):
            previous = list(room.get("memberIds") or [])
            prev_humans, prev_tools, prev_groups = split_room_members(store, previous)
            # The requested list may contain ids that are not stored users/rooms
            # yet; classify them the same way as the previous members.
            requested = list(body["memberIds"])
            human_members, tool_members, group_members = split_room_members(
                store, requested
            )
            if room.get("type") == "dm":
                if tool_members or group_members:
                    raise ApiError("A DM can only contain people.", 400)
                if len(set(human_members)) > 2 or sum(
                    bool(bucket) for bucket in (human_members, tool_members, group_members)
                ) > 1:
                    raise ApiError("A DM can only contain people.", 400)
                members = human_members
                room_kind = "dm"
            else:
                if prev_groups:
                    room_kind = "groups"
                elif prev_tools:
                    room_kind = "tools"
                else:
                    room_kind = "people"
                if sum(bool(bucket) for bucket in (human_members, tool_members, group_members)) > 1:
                    raise ApiError("A group can contain only people, only tools, or only groups — never a mix.", 400)
                if room_kind == "groups":
                    if human_members or tool_members:
                        raise ApiError("A group can contain only people, only tools, or only groups — never a mix.", 400)
                    members = group_members
                elif room_kind == "tools":
                    if human_members or group_members:
                        raise ApiError("A group can contain only people, only tools, or only groups — never a mix.", 400)
                    members = tool_members
                else:
                    if tool_members or group_members:
                        raise ApiError("A group can contain only people, only tools, or only groups — never a mix.", 400)
                    members = human_members
            removed_ids = [member for member in previous if member not in members]
            if room.get("type") == "group" and removed_ids:
                if room.get("createdBy") != user["id"]:
                    raise ApiError("Only the creator can remove members from this group.", 403)
                if room.get("createdBy") in removed_ids:
                    raise ApiError("The creator cannot be removed from the group.")
            added_ids = [member for member in members if member not in previous]
            if room_kind == "groups":
                for group_id in added_ids:
                    subgroup = store.room_by_id(group_id)
                    if not room_allows_user(store, subgroup, user["id"]):
                        raise ApiError("You must be a member of a group to add it.", 403)
                    if group_contains(store, group_id, room_id):
                        raise ApiError("Adding this group would create a cycle.")
            elif room_kind == "tools":
                for tool_id in added_ids:
                    tool = store.user_by_id(tool_id)
                    if not tool or tool.get("ownerId") != user["id"]:
                        raise ApiError("You can only add your own tools.", 403)
            if room_kind == "dm" and len(members) != 2:
                raise ApiError("A DM keeps exactly two members.")
            if room.get("type") == "group":
                if room_kind == "groups":
                    if len(members) < 1:
                        raise ApiError("A group needs at least one group.")
                elif room_kind == "tools":
                    if len(members) < 1:
                        raise ApiError("A tool group needs at least one tool.")
                elif len(members) < 2:
                    raise ApiError("A group needs two members.")
            room["memberIds"] = members
            for removed_id in removed_ids:
                removed_user = store.user_by_id(removed_id)
                if removed_user:
                    purge_room_state(removed_user, room_id)
        if new_name is not None:
            room["name"] = new_name
        if new_topic is not None:
            room["topic"] = new_topic
        store.update_room(room_id, {})
        new_audience = room_audience(store, room)
        await hub.broadcast(
            {
                "type": "room",
                "room": _room_payload(store, room),
                "groups": _group_summaries(store, room),
            },
            user_ids=new_audience,
        )
        lost = sorted(old_audience - set(new_audience))
        if lost:
            await hub.broadcast({"type": "room:removed", "roomId": room_id}, user_ids=lost)
        return {"room": _room_payload(store, room)}

    @app.delete("/api/rooms/{room_id}")
    async def delete_room(room_id: str, request: Request) -> dict:
        store = store_of(request)
        user = actor(request)
        room = _room_for_member(store, room_id, user)
        if room.get("type") != "group":
            raise ApiError("Only group conversations can be deleted.", 400)
        if room.get("createdBy") != user["id"]:
            raise ApiError("Only the creator can delete this group.", 403)
        audience = room_audience(store, room)
        parents = [
            other
            for other in store.rooms
            if other.get("id") != room_id and room_id in (other.get("memberIds") or [])
        ]
        parent_audiences = {parent["id"]: set(room_audience(store, parent)) for parent in parents}
        for member in store.users:
            purge_room_state(member, room_id)
        store.remove_room(room_id)
        await hub.broadcast({"type": "room:removed", "roomId": room_id}, user_ids=audience)
        for parent in parents:
            parent["memberIds"] = [m for m in parent.get("memberIds") or [] if m != room_id]
            store.update_room(parent["id"], {})
            new_audience = room_audience(store, parent)
            await hub.broadcast(
                {
                    "type": "room",
                    "room": _room_payload(store, parent),
                    "groups": _group_summaries(store, parent),
                },
                user_ids=new_audience,
            )
            lost = sorted(parent_audiences.get(parent["id"], set()) - set(new_audience))
            if lost:
                await hub.broadcast({"type": "room:removed", "roomId": parent["id"]}, user_ids=lost)
        return {"ok": True, "roomId": room_id}

    @app.delete("/api/rooms/{room_id}/messages")
    async def clear_room_messages(room_id: str, request: Request) -> dict:
        """Clear the conversation history for everyone in the room."""
        store = store_of(request)
        user = actor(request)
        room = _room_for_member(store, room_id, user)
        store.clear_messages(room_id)
        # Drop per-room agent sessions so the next turn starts with a clean
        # context instead of remembering the cleared transcript.
        for member in store.users:
            sessions = (member.get("agent") or {}).get("sessions")
            if isinstance(sessions, dict):
                sessions.pop(room_id, None)
        store.update_room(room_id, {})
        await hub.broadcast(
            {"type": "room:cleared", "roomId": room_id, "clearedBy": user["id"]},
            user_ids=room_audience(store, room),
        )
        return {"ok": True, "roomId": room_id}

    @app.get("/api/rooms/{room_id}/messages")
    async def list_messages(room_id: str, request: Request) -> dict:
        store = store_of(request)
        _room_for_member(store, room_id, actor(request))
        try:
            limit = int(request.query_params.get("limit") or 80)
        except ValueError:
            limit = 80
        limit = min(max(limit, 1), 300)
        try:
            before = float(request.query_params.get("before") or float("inf"))
        except ValueError:
            before = float("inf")
        available = [m for m in store.messages_for(room_id) if m["createdAt"] < before]
        slice_ = available[-limit:]
        return {"messages": slice_, "hasMore": len(available) > len(slice_)}

    @app.post("/api/rooms/{room_id}/read")
    async def mark_read(room_id: str, request: Request) -> dict:
        store = store_of(request)
        _room_for_member(store, room_id, actor(request))
        body = await _read_json(request)
        try:
            at = int(body.get("at") or now_ms())
        except (TypeError, ValueError):
            at = now_ms()
        # A browser clock ahead of the relay must not mark future messages read.
        at = min(at, now_ms())
        user = actor(request)
        reads = user.setdefault("reads", {})
        if at > reads.get(room_id, 0):
            reads[room_id] = at
            store.save()
        return {"ok": True, "at": reads.get(room_id, 0)}

    @app.post("/api/rooms/{room_id}/messages", status_code=201)
    async def post_to_room(room_id: str, request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        # The author is the signed-in user. A body-supplied authorId would let a
        # client impersonate anyone in the team.
        author = actor(request)
        room = _room_for_member(store, room_id, author)
        if author.get("kind") != "human":
            raise ApiError("Only people can post messages.", 403)

        text = as_string(body.get("text"), MAX_TEXT).strip()

        client_id = as_string(body.get("clientId"), 80)
        if client_id:
            duplicate = next(
                (
                    m
                    for m in list(reversed(store.messages_for(room_id)))[:40]
                    if (m.get("meta") or {}).get("clientId") == client_id and m.get("authorId") == author["id"]
                ),
                None,
            )
            if duplicate:
                return {"message": duplicate, "duplicate": True}

        parent = None
        if body.get("parentId"):
            parent = store.find_message(room_id, as_string(body.get("parentId"), 80))
            if not parent:
                raise ApiError("Parent message not found.", 404)

        meta_in = body.get("meta") or {}
        via_agent = bool(meta_in.get("viaAgent"))
        if not text:
            # An empty reply is a no-op, never an error. Older clients could POST
            # an empty agent result (for example a triage turn that decided not to
            # answer); echoing the parent keeps the tab quiet instead of showing a
            # scary "Message text is required" toast and dropping the preview.
            # Only a genuinely empty top-level message is rejected.
            fallback = parent or (store.last_message(room_id) if via_agent else None)
            if fallback:
                return {"message": fallback, "suppressed": True}
            raise ApiError("Message text is required.")
        meta: dict[str, Any] = {}
        if client_id:
            meta["clientId"] = client_id
        if via_agent:
            meta["viaAgent"] = True
        if meta_in.get("agentName"):
            meta["agentName"] = as_string(meta_in.get("agentName"), 80)
        if meta_in.get("model"):
            meta["model"] = meta_in["model"]
        if via_agent and meta_in.get("question"):
            meta["question"] = as_string(meta_in.get("question"), 20000)

        message = make_message(
            room=room,
            author=author,
            kind="agent" if via_agent else "human",
            text=text,
            parent=parent,
            mentions=extract_mentions(
                text, mention_targets(store, room, author["id"])
            )["mentionedIds"],
            meta=meta,
        )
        await post_message(store, message)
        spawn(dispatch_message(store, message, room, parent))
        return {"message": message}

    @app.post("/api/agent/invoke")
    async def agent_invoke(request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        user_id = actor(request)["id"]
        room_id = as_string(body.get("roomId"), 80)
        message_id = as_string(body.get("messageId"), 80)
        job_id = as_string(body.get("jobId"), 80)
        if not room_id or not message_id:
            raise ApiError("roomId and messageId are required.")
        room = store.room_by_id(room_id)
        if not room:
            raise ApiError("Unknown room.", 404)

        job = None
        manual_key = None
        if job_id:
            job = jobs.get(job_id)
            if not job:
                raise ApiError("Unknown or expired agent job.", 404)
            if job["userId"] != user_id or job["messageId"] != message_id:
                raise ApiError("Job does not match the requested user/message.", 403)
            if job["claimed"]:
                raise ApiError("This agent job was already claimed by another client.", 409)
            job["claimed"] = True
        else:
            manual_key = f"{message_id}:{user_id}"
            if manual_key in manual_claims:
                raise ApiError("This agent turn is already running.", 409)
            manual_claims[manual_key] = now_ms()

        result = None
        try:
            reason = job.get("reason") if job else "manual"
            result = await invoke_agent_for_user(
                store, user_id=user_id, room_id=room_id, message_id=message_id, reason=reason
            )
            if job:
                job["done"] = True
            return result
        finally:
            if manual_key:
                manual_claims.pop(manual_key, None)
            if job and job.get("reason") == "triage":
                # The waiting zone is cleared as soon as the agent decides —
                # whether it answered, stayed silent, or failed.
                await hub.broadcast(
                    {
                        "type": "triage:done",
                        "roomId": room_id,
                        "userId": user_id,
                        "replied": bool(result and not result.get("suppressed")),
                    },
                    user_ids=room_audience(store, room),
                )

    @app.post("/api/agent/cancel")
    async def agent_cancel(request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        user = actor(request)
        room_id = as_string(body.get("roomId"), 80)
        if not room_id:
            raise ApiError("roomId is required.")
        _room_for_member(store, room_id, user)
        entry = active_invocations.get(user["id"])
        if not entry or entry.get("roomId") != room_id:
            return {"ok": True, "cancelled": False}
        entry["cancel"].set()
        done = entry.get("done")
        if done is not None:
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(done.wait(), timeout=5.0)
        return {"ok": True, "cancelled": True}

    @app.post("/api/agent/ask")
    async def agent_ask(request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        user_id = actor(request)["id"]
        room_id = as_string(body.get("roomId"), 80)
        text = as_string(body.get("text"), 20000).strip()
        if not room_id or not text:
            raise ApiError("roomId and text are required.")
        _room_for_member(store, room_id, actor(request))
        return await invoke_agent_for_user(
            store, user_id=user_id, room_id=room_id, question_text=text, reason="question"
        )

    @app.get("/api/opencode/capabilities")
    async def opencode_capabilities(request: Request) -> dict:
        user = actor(request)
        if user.get("kind") != "human" or not user.get("agent"):
            raise ApiError("Unknown agent profile.", 404)
        agent = user["agent"]
        if not agent.get("url"):
            raise ApiError("No OpenCode URL configured.")
        client = OpencodeClient(agent["url"], agent.get("username") or "opencode", agent.get("password") or "")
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

    @app.post("/api/opencode/detect")
    async def opencode_detect() -> dict:
        found = await detect_local_opencode()
        reachable = None
        info = None
        if found["url"]:
            try:
                client = OpencodeClient(found["url"], found["username"], found["password"])
                info = await client.info()
                reachable = True
            except OpencodeError as error:
                reachable = False
                info = {"error": error.message}
        return {**found, "found": bool(found["url"]), "reachable": reachable, "info": info}

    @app.post("/api/tools/{tool_id}/test")
    async def tool_test(tool_id: str, request: Request) -> dict:
        store = store_of(request)
        me = actor(request)
        tool = store.user_by_id(as_string(tool_id, 80))
        if not tool or tool.get("kind") != "tool" or tool.get("ownerId") != me["id"]:
            raise ApiError("Unknown tool.", 404)
        body = await _read_json(request)
        text = as_string(body.get("text"), 2000) or "help"
        result = await run_tool_script(
            tool_user=tool,
            command_text=strip_mentions(text, mention_targets(store, None, me["id"])),
            full_message=text,
            room={"id": "test", "name": "tool-test"},
            from_user={"id": "u_tester", "handle": "tester"},
            project_root=str(project_root),
        )
        return {"result": result, "output": format_tool_output(result)}

    @app.post("/api/typing")
    async def typing(request: Request) -> dict:
        store = store_of(request)
        body = await _read_json(request)
        user = actor(request)
        room = _room_for_member(store, as_string(body.get("roomId"), 80), user)
        await hub.broadcast(
            {
                "type": "typing",
                "roomId": room["id"],
                "userId": user["id"],
                "state": "stop" if body.get("state") == "stop" else "start",
            },
            user_ids=room_audience(store, room),
        )
        return {"ok": True}

    # ------------------------------------------------------------------
    # WebSocket hub
    # ------------------------------------------------------------------
    @app.websocket("/ws")
    async def websocket_endpoint(ws: WebSocket) -> None:
        store = ws.app.state.store
        if client_token and ws.headers.get(CLIENT_TOKEN_HEADER) != client_token:
            await ws.close(code=1008, reason="client token required")
            return
        user = store.session_user(ws.cookies.get(SESSION_COOKIE))
        if not user:
            await ws.close(code=1008, reason="authentication required")
            return
        await ws.accept()
        hub.add(ws)
        hub.set_identity(ws, user)
        try:
            while True:
                raw = await ws.receive_text()
                try:
                    event = __import__("json").loads(raw)
                except ValueError:
                    continue
                if event.get("type") == "hello":
                    hub.set_identity(ws, user)
                    await ws.send_json(
                        {"type": "hello", "userId": user["id"], "online": hub.online_user_ids()}
                    )
                    await hub.broadcast(
                        {
                            "type": "presence",
                            "userId": user["id"],
                            "online": True,
                            "users": hub.online_user_ids(),
                        }
                    )
                elif event.get("type") == "ping":
                    await ws.send_json({"type": "pong", "t": now_ms()})
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            meta = hub.remove(ws)
            if meta.get("userId"):
                with contextlib.suppress(Exception):
                    await hub.broadcast(
                        {
                            "type": "presence",
                            "userId": meta["userId"],
                            "online": False,
                            "users": hub.online_user_ids(),
                        }
                    )

    # ------------------------------------------------------------------
    # No web UI here — this relay is not an end-user surface
    # ------------------------------------------------------------------
    RELAY_ONLY = (
        "This is the AllChat relay. It only switches messages between client nodes "
        "and serves no web UI. Open the chat through a client node "
        "(python -m client) instead."
    )

    @app.get("/{full_path:path}")
    async def relay_only(full_path: str):
        return JSONResponse(
            status_code=404,
            content={
                "error": {
                    "status": 404,
                    "message": f"Unknown API route: GET /{full_path}",
                    "tag": "relay-only",
                    "hint": RELAY_ONLY,
                }
            },
        )

    return app


def main() -> None:
    import uvicorn

    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT") or 8899)
    logging.basicConfig(level=logging.INFO, format="[allchat] %(message)s")
    log.info("relay %s listening on %s:%s", VERSION, host, port)
    for address in listen_hosts():
        log.info("  %s:%s  (client nodes connect here)", address, port)
    log.info("  serves no web UI — browsers connect through a client node")
    if os.environ.get("ALLCHAT_CLIENT_TOKEN"):
        log.info("  client token required")
    else:
        log.info("  no client token set: restrict this port at the firewall")
    uvicorn.run(create_app(), host=host, port=port, log_level="warning")


if __name__ == "__main__":
    main()

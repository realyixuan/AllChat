"""Minimal OpenCode V2 HTTP client plus the AllChat prompt contract."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import pathlib
import re
import shutil
import time
import urllib.parse
from datetime import datetime
from typing import Any, Awaitable, Callable

import httpx

from shared.util import is_safe_agent_url, parse_model_ref, truncate


class OpencodeError(Exception):
    def __init__(self, message: str, *, status: int = 502, tag: str | None = None, body: Any = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.tag = tag
        self.body = body


def normalize_url(raw: Any) -> str:
    url = str(raw or "").strip().rstrip("/")
    if not re.match(r"^https?://", url, re.IGNORECASE):
        url = f"http://{url}"
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return url
    host = parts.hostname or ""
    if host in ("0.0.0.0", "::"):
        host = "127.0.0.1"
    netloc = host
    if parts.port:
        netloc = f"{host}:{parts.port}"
    rebuilt = urllib.parse.urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))
    return rebuilt.rstrip("/")


async def detect_local_opencode() -> dict:
    """Discover the local OpenCode service URL and Basic-auth password."""
    username = os.environ.get("OPENCODE_USERNAME") or "opencode"
    if os.environ.get("ALLCHAT_DISABLE_AUTODETECT") == "1":
        return {"url": "", "username": username, "password": "", "source": "disabled"}
    env_url = os.environ.get("OPENCODE_URL")
    if env_url:
        return {
            "url": normalize_url(env_url),
            "username": os.environ.get("OPENCODE_USERNAME") or "opencode",
            "password": os.environ.get("OPENCODE_PASSWORD") or "",
            "source": "env",
        }

    url = ""
    source = ""
    executable = shutil.which("opencode")
    if executable:
        try:
            process = await asyncio.create_subprocess_exec(
                executable,
                "service",
                "status",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            stdout, _ = await asyncio.wait_for(process.communicate(), timeout=5)
            match = re.search(r"https?://\S+", stdout.decode("utf-8", "replace"))
            if match:
                url = normalize_url(match.group(0))
                source = "service-status"
        except (OSError, asyncio.TimeoutError):
            pass

    password = ""
    candidates = []
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        candidates.append(pathlib.Path(xdg) / "opencode")
    candidates.append(pathlib.Path.home() / ".config" / "opencode")
    for directory in candidates:
        config = directory / "service.json"
        try:
            parsed = json.loads(config.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if parsed.get("password"):
            password = str(parsed["password"])
        if not url and parsed.get("port"):
            url = normalize_url(f"http://127.0.0.1:{parsed['port']}")
        if not url and parsed.get("url"):
            url = normalize_url(parsed["url"])
        if password:
            source = source or "service-config"
        break

    return {
        "url": url,
        "username": os.environ.get("OPENCODE_USERNAME") or "opencode",
        "password": password,
        "source": source or "none",
    }


class OpencodeClient:
    def __init__(self, url: str, username: str = "opencode", password: str = "", request_timeout: float = 20.0):
        if not is_safe_agent_url(url):
            raise OpencodeError("Agent URL must be a valid http(s) URL that is not a metadata endpoint.", status=400)
        self.url = normalize_url(url)
        self.username = username or "opencode"
        self.password = password or ""
        self.request_timeout = request_timeout

    def _auth_header(self) -> dict:
        token = base64.b64encode(f"{self.username}:{self.password}".encode()).decode()
        return {"Authorization": f"Basic {token}", "Content-Type": "application/json"}

    async def _request(self, pathname: str, *, method: str = "GET", body: Any = None, timeout: float | None = None) -> Any:
        try:
            async with httpx.AsyncClient(timeout=timeout or self.request_timeout) as client:
                response = await client.request(
                    method,
                    f"{self.url}{pathname}",
                    headers=self._auth_header(),
                    content=None if body is None else json.dumps(body),
                )
        except httpx.TimeoutException:
            raise OpencodeError("OpenCode request timed out.", status=504) from None
        except httpx.HTTPError as error:
            raise OpencodeError(f"Cannot reach OpenCode at {self.url}: {error}", status=502) from None

        raw = response.text
        data: Any = None
        if raw:
            try:
                data = json.loads(raw)
            except ValueError:
                data = {"raw": raw}

        if response.status_code >= 400:
            detail = (data or {}).get("message") if isinstance(data, dict) else None
            detail = detail or (data or {}).get("raw") if isinstance(data, dict) else None
            detail = detail or response.reason_phrase
            raise OpencodeError(
                f"OpenCode {response.status_code}: {str(detail)[:300]}",
                status=response.status_code,
                tag=(data or {}).get("_tag") if isinstance(data, dict) else None,
                body=data,
            )
        return data

    async def info(self) -> Any:
        return await self._request("/api/info", timeout=8)

    async def models(self) -> list:
        result = await self._request("/api/model", timeout=15)
        return (result or {}).get("data") or []

    async def agents(self) -> list:
        result = await self._request("/api/agent", timeout=10)
        return (result or {}).get("data") or []

    async def create_session(self, *, title: str, model: dict | None = None, agent_id: str | None = None, directory: str | None = None) -> Any:
        body: dict = {"title": title}
        if model:
            body["model"] = model
        if agent_id:
            body["agent"] = agent_id
        if directory:
            body["location"] = {"directory": directory}
        result = await self._request("/api/session", method="POST", body=body)
        return (result or {}).get("data")

    async def prompt(self, session_id: str, text: str) -> Any:
        return await self._request(
            f"/api/session/{urllib.parse.quote(session_id, safe='')}/prompt",
            method="POST",
            body={"text": text},
            timeout=20,
        )

    async def messages(self, session_id: str, limit: int = 60) -> list:
        result = await self._request(
            f"/api/session/{urllib.parse.quote(session_id, safe='')}/message?limit={limit}&order=desc",
            timeout=15,
        )
        return (result or {}).get("data") or []

    async def abort(self, session_id: str) -> Any:
        """Best-effort interrupt of a running OpenCode turn."""
        return await self._request(
            f"/api/session/{urllib.parse.quote(session_id, safe='')}/abort",
            method="POST",
            body={},
            timeout=5,
        )

    async def delete_session(self, session_id: str) -> Any:
        return await self._request(
            f"/api/session/{urllib.parse.quote(session_id, safe='')}",
            method="DELETE",
            timeout=10,
        )

    async def stream_text(
        self,
        session_id: str,
        *,
        on_delta: Callable[[str], Awaitable[None]],
        ready: asyncio.Event | None = None,
        stop: asyncio.Event | None = None,
    ) -> None:
        """Forward assistant text from the OpenCode event stream.

        `/api/event` carries `session.text.delta` / `session.text.ended` chunks as
        the model writes; polling `/message` only sees the finished block. Deltas
        are coalesced (~10/s) so the browser repaints smoothly without a flood of
        WebSocket frames.
        """
        headers = self._auth_header()
        buffers: dict[tuple[str, int], str] = {}
        order: list[tuple[str, int]] = []
        last_emit = 0.0

        def combined() -> str:
            return "\n".join(buffers[key] for key in order)

        async def emit(force: bool = False) -> None:
            nonlocal last_emit
            now = time.monotonic()
            if not force and now - last_emit < 0.1:
                return
            last_emit = now
            text = combined()
            if text:
                await on_delta(text)

        try:
            async with httpx.AsyncClient(timeout=None) as client:
                async with client.stream(
                    "GET", f"{self.url}/api/event", headers=headers
                ) as response:
                    if ready:
                        ready.set()
                    if response.status_code >= 400:
                        return
                    async for line in response.aiter_lines():
                        if stop and stop.is_set():
                            return
                        if not line.startswith("data:"):
                            continue
                        raw = line[5:].strip()
                        if not raw:
                            continue
                        try:
                            event = json.loads(raw)
                        except ValueError:
                            continue
                        etype = event.get("type")
                        data = event.get("data") or {}
                        if data.get("sessionID") != session_id:
                            continue
                        if etype in ("session.text.delta", "session.text.ended"):
                            key = (
                                str(data.get("assistantMessageID") or ""),
                                int(data.get("ordinal") or 0),
                            )
                            if key not in buffers:
                                buffers[key] = ""
                                order.append(key)
                            if etype == "session.text.delta":
                                buffers[key] += str(data.get("delta") or "")
                            else:
                                buffers[key] = str(data.get("text") or buffers[key])
                            await emit(force=etype == "session.text.ended")
                        elif etype in (
                            "session.execution.succeeded",
                            "session.execution.failed",
                            "session.execution.interrupted",
                        ):
                            return
        except (httpx.HTTPError, asyncio.CancelledError):
            return
        finally:
            if ready:
                ready.set()

    async def wait_for_reply(
        self,
        session_id: str,
        *,
        since: int,
        timeout_ms: int = 180_000,
        poll_ms: int = 1_000,
        on_delta: Callable[[str], Awaitable[None]] | None = None,
    ) -> dict:
        deadline = time.monotonic() + timeout_ms / 1000
        latest_text = ""
        latest_assistant = None

        while time.monotonic() < deadline:
            listing = await self.messages(session_id)
            assistants = sorted(
                (
                    message
                    for message in listing
                    if message.get("type") == "assistant" and ((message.get("time") or {}).get("created") or 0) >= since
                ),
                key=lambda message: (message.get("time") or {}).get("created") or 0,
            )
            assistant = assistants[-1] if assistants else None

            if assistant:
                latest_assistant = assistant
                text = assistant_text(assistant)
                if text and text != latest_text:
                    latest_text = text
                    if on_delta:
                        await on_delta(text)
                if assistant.get("error"):
                    error = assistant["error"]
                    detail = (
                        ((error.get("data") or {}).get("message"))
                        if isinstance(error, dict)
                        else None
                    ) or (error.get("message") if isinstance(error, dict) else None) or (error.get("name") if isinstance(error, dict) else None) or json.dumps(error)
                    raise OpencodeError(f"Agent error: {str(detail)[:400]}", status=502)

                assistant_created = (assistant.get("time") or {}).get("created") or 0
                idle_after = any(
                    message.get("type") == "idle" and ((message.get("time") or {}).get("created") or 0) >= assistant_created
                    for message in listing
                )
                finished = bool(assistant.get("time", {}).get("completed")) if isinstance(assistant.get("time"), dict) else False
                if (finished or idle_after) and assistant.get("finish") != "tool-calls":
                    return {"text": text or "(the agent returned no text)", "message": assistant, "partial": False}

            await asyncio.sleep(poll_ms / 1000)

        if latest_assistant:
            return {
                "text": latest_text or "(the agent is still working)",
                "message": latest_assistant,
                "partial": True,
            }
        raise OpencodeError("Agent did not reply before the timeout.", status=504)


def is_no_reply(text: str) -> bool:
    """True when a triage answer is the agreed "decided not to answer" marker.

    Models are asked for exactly ``NO_REPLY`` but often decorate it (Markdown
    emphasis, a trailing full stop, casing). Compare only letters and the
    underscore so ``**NO_REPLY**`` and ``No_Reply.`` are recognised too, while a
    real answer that merely contains the word is not.
    """
    normalized = "".join(
        char for char in str(text or "").upper() if char.isalpha() or char == "_"
    )
    return normalized in ("NO_REPLY", "NOREPLY")


def assistant_text(message: dict | None) -> str:
    if not message or not isinstance(message.get("content"), list):
        return ""
    parts = [
        part["text"]
        for part in message["content"]
        if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str)
    ]
    return "".join(parts).strip()


def summarize_models(models: list) -> list:
    return [
        {
            "id": f"{model.get('providerID')}/{model.get('modelID')}",
            "name": model.get("name") or model.get("modelID"),
            "providerID": model.get("providerID"),
            "modelID": model.get("modelID"),
            "status": model.get("status"),
            "variants": [variant.get("id") for variant in model.get("variants") or []],
        }
        for model in models
    ]


def _short_time(timestamp: int) -> str:
    moment = datetime.fromtimestamp(timestamp / 1000)
    return f"{moment.hour:02d}:{moment.minute:02d}"


def _one_line(text: Any, limit: int = 320) -> str:
    compact = re.sub(r"\s+", " ", str(text or "")).strip()
    return truncate(compact, limit)[0]


def _format_transcript(messages: list[dict], users_by_id: dict, limit: int = 14) -> str:
    lines = []
    for message in messages[-limit:]:
        author = users_by_id.get(message.get("authorId"))
        who = f"@{author['handle']}" if author else message.get("authorId")
        suffix = " [tool output]" if message.get("kind") == "tool" else " [agent]" if message.get("kind") == "agent" else ""
        lines.append(f"[{_short_time(message.get('createdAt') or 0)}] {who}{suffix}: {_one_line(message.get('text'))}")
    return "\n".join(lines)


def build_agent_prompt(
    *,
    owner: dict,
    room: dict,
    users: list[dict],
    transcript_messages: list[dict],
    message: dict,
    reason: str,
    original_request: str | None = None,
    tool_results: list[dict] | None = None,
) -> str:
    """The prompt frame sent to OpenCode: who the agent is, who is present, how to call tools."""
    users_by_id = {user["id"]: user for user in users}
    author = users_by_id.get(message.get("authorId"))
    author_label = f"@{author['handle']}" if author else "someone"

    participant_lines = []
    for member_id in room.get("memberIds") or []:
        member = users_by_id.get(member_id)
        if not member:
            continue
        if member.get("kind") == "tool":
            participant_lines.append(
                f"- @{member['handle']} — Tool: {member['displayName']}. "
                f'Invoke with "@{member["handle"]} <command>". {((member.get("tool") or {}).get("description")) or ""}'
            )
        else:
            agent_flag = " · has an agent" if (member.get("agent") or {}).get("enabled") else ""
            participant_lines.append(
                f"- @{member['handle']} — {member['displayName']} · {member.get('role') or 'member'}{agent_flag}"
            )
    participants = "\n".join(participant_lines)

    transcript = _format_transcript(transcript_messages, users_by_id)
    tool_result = reason == "tool-result" or message.get("kind") == "tool"

    members = room.get("memberIds") or []
    room_tools = [users_by_id.get(member) for member in members]
    is_tool_room = (
        room.get("type") == "group"
        and bool(members)
        and all(tool and tool.get("kind") == "tool" for tool in room_tools)
    )
    tool_room_rules = ""
    if is_tool_room and len(room_tools) == 1:
        handle = room_tools[0]["handle"]
        tool_room_rules = (
            f"One-to-one tool room rules:\n"
            f"- This room is a one-to-one conversation with the single tool @{handle}.\n"
            f"- Send at most ONE instruction to @{handle} per message, on its own line: "
            f"@{handle} <command>.\n"
            f"- If you need several instructions, send one, wait for the tool reply, then send the next "
            f"instruction in a new message. Multiple @{handle} lines in one message do NOT all run — "
            "only the first call line is executed.\n"
            f"- When your task is complete, reply with the final answer and NO @ mention; that ends the loop.\n\n"
        )
    elif is_tool_room:
        handles = ", ".join(f"@{tool['handle']}" for tool in room_tools)
        tool_room_rules = (
            f"Tool group room rules:\n"
            f"- This room contains {len(room_tools)} tools: {handles}.\n"
            "- You may call MULTIPLE DIFFERENT tools in the SAME message. Put each call on its own line, "
            "one call line per tool: @tool1 <command>\n@tool2 <command>.\n"
            "- The relay runs all called tools concurrently and WAITS for EVERY called tool to finish, "
            "then returns ONE combined tool-result turn containing all their outputs. Prefer batching "
            "independent checks/tools into one message instead of calling them one per message.\n"
            "- For any single tool, only the FIRST call line in a message runs; a second command for the "
            "same tool needs a later message.\n"
            "- Tool replies to your message come back to you as a combined tool-result turn; keep calling "
            "tools as needed until the task is complete.\n"
            "- When your task is complete, reply with the final answer and NO @ tool mention; that ends the loop.\n\n"
        )
    multi_tool_group = is_tool_room and len(room_tools) > 1
    has_tool = any(tool and tool.get("kind") == "tool" for tool in room_tools)
    tool_call_rule = (
        "Tool call rule: each tool runs at most ONCE per message — only the first "
        "\"@tool <command>\" line for that tool executes; repeating @tool later in the same "
        "message does NOT run it again. Put each call on its own line. If you need another "
        "command for the same tool, wait for its reply and send it in a new message.\n\n"
        if has_tool
        else ""
    )

    header = (
        f'[AllChat] You are the personal agent of @{owner["handle"]} '
        f'({owner["displayName"]} · {owner.get("role") or "team member"}) in the AllChat room "#{room["name"]}".\n'
        f"You speak on {owner['displayName']}'s behalf. Be concise, practical and format the answer as Markdown.\n\n"
        f"Participants in this room:\n{participants}\n\n"
        f"{tool_room_rules}"
        f"{tool_call_rule}"
        f"Recent conversation (oldest first, for context):\n{transcript or '(no earlier messages)'}"
    )

    if tool_result:
        original = f"\nOriginal request:\n{original_request}\n" if original_request else ""
        results = [
            item
            for item in (tool_results or [])
            if isinstance(item, dict) and item.get("kind") == "tool"
        ]
        if len(results) > 1:
            blocks = []
            for item in results:
                tool_author = users_by_id.get(item.get("authorId"))
                label = f"@{tool_author['handle']}" if tool_author else "tool"
                blocks.append(
                    f"Tool result from {label}:\n```\n{item.get('text') or ''}\n```"
                )
            results_block = "\n\n".join(blocks)
            answered = f"{len(results)} tools you called have now answered (combined results)"
        else:
            results_block = f"Tool result from {author_label}:\n```\n{message.get('text')}\n```"
            answered = "A tool you called has now answered"
        if multi_tool_group:
            next_rule = (
                "If you still need live data or another action, include ALL independent tool calls in "
                "ONE message — one call line per different tool on its own line. The relay runs them "
                "concurrently and waits for ALL of them to finish before returning all results together. "
                "Do not send independent tools one per message; for the same tool only one call line per "
                "message runs. You may call a tool again in a later message with a new command; do not "
                "repeat the exact same command unless you are retrying after a failure."
            )
        else:
            next_rule = (
                "If you still need live data or another action, put the next tool call on its own line, "
                f"for example: {author_label} <command>. Send at most ONE tool instruction per message; "
                "if you need several, send the next one only after this reply. You may call "
                f"{author_label} again with a new command; do not repeat the exact same command unless you are retrying after a failure."
            )
        return (
            f"{header}\n\n"
            f"{answered}.{original}\n"
            f"{results_block}\n\n"
            "Continue working on the task:\n"
            "1. Use the tool output(s) above as authoritative and check whether the task is complete.\n"
            f"2. {next_rule}\n"
            "3. If you do not need another tool call, finish with the final answer. Do not include any "
            "@mention (an @ tool call means you want the tool to keep working; a reply with no @ signals completion).\n"
            "4. If a tool failed, explain what failed and either try a corrected call on its own line or finish with the best next step.\n"
            "5. Reply with the answer only — no name prefix, no \"Agent:\" prefix. Markdown is welcome."
        )

    if multi_tool_group:
        tool_call_guidance = (
            "If you need live data or actions, put each tool call on its own line (for example "
            "@redis GET deploy:version). You may include MULTIPLE DIFFERENT tools in one message "
            "(one call line per tool); the relay runs them concurrently, waits for all to finish, "
            "and returns one combined tool-result turn. For the same tool only one call line per "
            "message runs (only the first call line executes; repeating @tool later in the same "
            "message does NOT run it again). Never write a tool's @handle in prose — use `@tool` in backticks when discussing it."
        )
    else:
        tool_call_guidance = (
            "If you need live data or an action, put exactly ONE tool call on its own line, "
            "for example: @redis GET deploy:version. Multiple call lines for the same tool in one "
            "message do NOT all run — only the first executes; if you need several instructions, "
            "send one and wait for its reply before sending the next. Never write a tool's @handle in prose "
            "— use `@tool` in backticks when discussing it."
        )

    if reason == "triage":
        return (
            f"{header}\n\n"
            f"Group message (no one was @mentioned):\n{author_label}: {message.get('text')}\n\n"
            "No specific participant was addressed. Decide whether this message needs a "
            "reply from you on the owner's behalf.\n"
            "If it does, answer normally. If it does not concern you or your owner, reply "
            "with exactly NO_REPLY and nothing else.\n\n"
            "Rules:\n"
            f"1. Reply with the answer only. Do not prefix it with your name or \"@{owner['handle']}:\".\n"
            f"2. {tool_call_guidance}\n"
            "3. Never invent tool output. Call the tool and wait for its reply in the next message.\n"
            "4. Mention a teammate with @handle only when they must act; otherwise answer the room. Do not @mention the person you are replying to just to greet or acknowledge them.\n"
            "5. Use NO_REPLY only when you genuinely have nothing useful to add.\n"
            "6. Keep it under ~150 words unless the question needs more detail. Use Markdown when useful."
        )

    return (
        f"{header}\n\n"
        f"New message:\n{author_label}: {message.get('text')}\n\n"
        "A new message is addressed to you. Answer it as the owner's delegate.\n\n"
        "Rules:\n"
        f"1. Reply with the answer only. Do not prefix it with your name, \"@{owner['handle']}:\", or \"Agent:\".\n"
        f"2. {tool_call_guidance}\n"
        "3. Never invent tool output. Call the tool and wait for its reply in the next message.\n"
        "4. Mention a teammate with @handle only when they must act; otherwise answer the room. Do not @mention the person you are replying to just to greet or acknowledge them.\n"
        "5. Keep it under ~200 words unless the question needs more detail. Use Markdown tables/code when useful."
    )

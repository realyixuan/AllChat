"""Shared message text helpers: mentions, tool call lines and stripping.

Used by both the relay (to annotate stored messages) and the client runtime
(to plan dispatches) without either role owning the other's runtime logic.
"""

from __future__ import annotations

import re
from typing import Any, Iterable

MENTION_RE = re.compile(r"(^|\s)@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})")
ALL_TOKENS = {"all", "everyone"}


def strip_code(text: Any) -> str:
    """Remove fenced code blocks and inline code so mentions in code are ignored."""
    source = "" if text is None else str(text)
    source = re.sub(r"```.*?```", "", source, flags=re.DOTALL)
    source = re.sub(r"`[^`]*`", "", source)
    return source


def extract_mentions(text: Any, users: Iterable[dict]) -> dict:
    scan = strip_code(text)
    by_handle = {user["handle"].lower(): user for user in users}
    mentioned: list[str] = []
    unknown: list[str] = []
    mention_all = False

    for match in MENTION_RE.finditer(scan):
        handle = match.group(2).lower()
        if handle in ALL_TOKENS:
            mention_all = True
            continue
        user = by_handle.get(handle)
        if user:
            if user["id"] not in mentioned:
                mentioned.append(user["id"])
        elif handle not in unknown:
            unknown.append(handle)

    return {"mentionedIds": mentioned, "mentionAll": mention_all, "unknownHandles": unknown}


def tool_command_line(text: Any, handle: str) -> str | None:
    """Return the command on the line that starts with ``@handle``.

    Used for agent messages and multi-tool messages: the message may carry an
    explanation before the calls, but only the call line is the command. Fenced
    code is skipped.
    """
    pattern = re.compile(
        rf"^[ \t]*(?:[-*+>][ \t]*)*@{re.escape(handle)}\b(.*)$", re.IGNORECASE
    )
    in_fence = False
    for line in str(text or "").splitlines():
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            continue
        if in_fence:
            continue
        match = pattern.match(line)
        if match:
            return match.group(1).strip()
    return None


def tool_mention_on_own_line(text: Any, handle: str) -> bool:
    """True when ``@handle`` starts a line (optionally after a list marker)."""
    scan = strip_code(text)
    pattern = re.compile(
        rf"^\s*(?:[-*+>]\s*)*@{re.escape(handle)}\b", re.IGNORECASE | re.MULTILINE
    )
    return bool(pattern.search(scan))


def strip_mentions(text: Any, users: Iterable[dict]) -> str:
    """Turn ``"@redis GET deploy:version"`` into ``"GET deploy:version"``."""
    known = {user["handle"].lower() for user in users}
    source = "" if text is None else str(text)

    def replace(match: re.Match) -> str:
        prefix, handle = match.group(1), match.group(2).lower()
        if handle in ALL_TOKENS or handle in known:
            return prefix
        return match.group(0)

    stripped = MENTION_RE.sub(replace, source)
    stripped = re.sub(r"[ \t]{2,}", " ", stripped)
    return stripped.strip()


def is_addressed(message: dict, user_id: str) -> bool:
    mentions = message.get("mentions") or []
    if not mentions:
        return True
    return user_id in mentions

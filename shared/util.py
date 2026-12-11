"""Small helpers shared by the relay, the client node and the tests."""

from __future__ import annotations

import re
import secrets
import time
import urllib.parse
from typing import Any

from .config import MAX_TOOL_OUTPUT

ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,31}$")
METADATA_HOSTS = {"169.254.169.254", "metadata.google.internal", "fd00:ec2::254"}


class ApiError(Exception):
    """An error the API renders as ``{"error": {"status", "message"}}``."""

    def __init__(self, message: str, status: int = 400, *, tag: str | None = None, extra: dict | None = None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.tag = tag
        self.extra = extra or {}


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_urlsafe(9)}"


def now_ms() -> int:
    return int(time.time() * 1000)


def as_string(value: Any, max_length: int = 4000) -> str:
    if not isinstance(value, str):
        return ""
    return value[:max_length]


def truncate(value: Any, max_length: int = MAX_TOOL_OUTPUT) -> tuple[str, bool]:
    text = "" if value is None else str(value)
    if len(text) <= max_length:
        return text, False
    return f"{text[:max_length]}\n… [truncated {len(text) - max_length} characters]", True


def strip_ansi(value: Any) -> str:
    return ANSI_RE.sub("", "" if value is None else str(value))


def shell_quote(value: Any) -> str:
    """Quote for safe interpolation into a POSIX shell command."""
    text = "" if value is None else str(value)
    if text == "":
        return "''"
    return "'" + text.replace("'", "'\\''") + "'"


def is_valid_handle(handle: Any) -> bool:
    return isinstance(handle, str) and bool(HANDLE_RE.match(handle))


def is_valid_http_url(value: Any) -> bool:
    if not isinstance(value, str) or not value:
        return False
    try:
        parsed = urllib.parse.urlsplit(value)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and bool(parsed.hostname)


def is_safe_agent_url(value: Any) -> bool:
    """Refuse obvious SSRF targets, but allow loopback and LAN on purpose."""
    if not is_valid_http_url(value):
        return False
    host = (urllib.parse.urlsplit(value).hostname or "").lower()
    if host in METADATA_HOSTS:
        return False
    return not host.startswith("169.254.")


def sanitize_user(user: dict | None) -> dict | None:
    """Strip credentials and per-room session ids before sending to a client."""
    if not user:
        return None
    out = {key: value for key, value in user.items() if key not in ("agent", "tool")}
    agent = user.get("agent")
    if agent:
        safe_agent = {key: value for key, value in agent.items() if key not in ("password", "sessions")}
        safe_agent["hasPassword"] = bool(agent.get("password"))
        safe_agent["sessionCount"] = len(agent.get("sessions") or {})
        out["agent"] = safe_agent
    if user.get("tool"):
        out["tool"] = dict(user["tool"])
    return out


def sanitize_users(users: list[dict]) -> list[dict]:
    return [sanitize_user(user) for user in users]


def clamp(value: float, low: float, high: float) -> float:
    return min(high, max(low, value))

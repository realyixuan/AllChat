"""Small helpers shared by the relay, the client node and the tests."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import time
import urllib.parse
from typing import Any

from .config import MAX_TOOL_OUTPUT

ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,31}$")
AVATAR_NAME_RE = re.compile(
    r"^[a-z0-9][a-z0-9._-]{0,80}\.(?:png|jpe?g|webp|gif)$", re.IGNORECASE
)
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


def is_safe_avatar_image_url(value: Any) -> bool:
    """Accept an uploaded avatar path (/api/avatars/...) or an http(s) URL.

    Images are only loaded by the browser, never fetched by the relay, so an
    external URL does not create an SSRF surface. Everything else (data:,
    javascript:, file:, protocol-relative) is refused.
    """
    if value is None:
        return True
    if not isinstance(value, str):
        return False
    text = value.strip()
    if not text:
        return True
    prefix = "/api/avatars/"
    if text.startswith(prefix):
        return bool(AVATAR_NAME_RE.match(text[len(prefix):]))
    return is_valid_http_url(text)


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
    out = {
        key: value
        for key, value in user.items()
        if key not in ("agent", "tool", "passwordHash", "reads")
    }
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


# ---------------------------------------------------------------------------
# Credentials and sessions
# ---------------------------------------------------------------------------

PASSWORD_MIN_LENGTH = 8
_SCRYPT_N = 2**14
_SCRYPT_R = 8
_SCRYPT_P = 1


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    padding = "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(text + padding)


def hash_password(password: str) -> str:
    """scrypt with a per-password salt, encoded so the parameters travel with it."""
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(
        str(password).encode(), salt=salt, n=_SCRYPT_N, r=_SCRYPT_R, p=_SCRYPT_P, dklen=32
    )
    return f"scrypt${_SCRYPT_N}${_SCRYPT_R}${_SCRYPT_P}${_b64(salt)}${_b64(digest)}"


def verify_password(password: str, stored: str | None) -> bool:
    if not stored:
        return False
    try:
        scheme, n, r, p, salt, digest = stored.split("$")
        if scheme != "scrypt":
            return False
        expected = _unb64(digest)
        actual = hashlib.scrypt(
            str(password).encode(),
            salt=_unb64(salt),
            n=int(n),
            r=int(r),
            p=int(p),
            dklen=len(expected),
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(actual, expected)


def new_session_token() -> str:
    return secrets.token_urlsafe(32)


def normalize_team_code(value: Any) -> str:
    return str(value or "").strip().lower()


def is_valid_team_code(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[a-z0-9][a-z0-9_-]{1,31}", value))


def validate_password(password: Any) -> str | None:
    if not isinstance(password, str) or len(password) < PASSWORD_MIN_LENGTH:
        return f"Password must be at least {PASSWORD_MIN_LENGTH} characters."
    if len(password) > 200:
        return "Password is too long."
    return None


def parse_model_ref(value: Any) -> dict | None:
    if not value:
        return None
    if isinstance(value, dict) and value.get("providerID") and value.get("modelID"):
        out = {"providerID": value["providerID"], "id": value["modelID"]}
        if value.get("variant"):
            out["variant"] = value["variant"]
        return out
    text = str(value).strip()
    if not text:
        return None
    if "/" in text:
        provider, _, model = text.partition("/")
        if provider:
            return {"providerID": provider, "id": model}
    return {"providerID": text, "id": text}

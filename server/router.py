"""Mention parsing and the server-authoritative dispatch plan.

Everything here is pure: no I/O, no globals mutated. The relay calls
:func:`plan_dispatch` to decide which agents and tools a stored message wakes.
"""

from __future__ import annotations

import re
from typing import Any, Iterable

from shared.config import MAX_HOPS

# Deliberately ASCII: JavaScript's ``\w`` is [A-Za-z0-9_], and the UI relies on
# the same boundaries (for example, an email address is not a mention).
MENTION_RE = re.compile(r"(^|[^A-Za-z0-9_@/])@([a-z0-9][a-z0-9_-]{0,31})", re.IGNORECASE)
ALL_TOKENS = {"all", "everyone", "channel", "here"}

FENCE_RE = re.compile(r"```[\s\S]*?```")
INLINE_CODE_RE = re.compile(r"`[^`\n]*`")


def strip_code(text: Any) -> str:
    """Blank out fenced and inline code so ``@name`` inside code is not a mention."""
    source = "" if text is None else str(text)
    source = FENCE_RE.sub(lambda match: " " * len(match.group(0)), source)
    return INLINE_CODE_RE.sub(lambda match: " " * len(match.group(0)), source)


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

    Used for agent messages: the agent may write an explanation before the
    call, but only the call line is the command. Fenced code is skipped.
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
    """True when ``@handle`` starts a line (optionally after a list marker).

    Agents are told to put a tool call on its own line. A tool named in prose
    ("the same one @ci reports on") must not execute: the whole sentence would
    otherwise become the tool's command.
    """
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


def is_agent_eligible(user: dict | None) -> bool:
    if not user or user.get("kind") != "human":
        return False
    agent = user.get("agent") or {}
    return bool(agent.get("enabled")) and agent.get("trigger") != "off"


def plan_dispatch(
    *,
    message: dict,
    room: dict,
    users: list[dict],
    parent: dict | None = None,
    max_hops: int = MAX_HOPS,
) -> dict:
    """Decide which tools run and which agents are woken. No side effects."""
    plan: dict = {"agentJobs": [], "toolJobs": [], "blockedBy": None}
    if not message or not room or message.get("kind") == "system":
        return plan
    if (message.get("meta") or {}).get("seeded"):
        return plan

    # Hop budgets are per participant and per round: a human message resets
    # both the counts and the responder dedupe, so other people's replies never
    # consume "your" budget and stepping in starts a fresh round.
    hops = message.get("hops") or {}
    capped = 0

    by_id = {user["id"]: user for user in users}
    explicit = set(message.get("mentions") or [])
    responders = set(message.get("responders") or [])
    is_tool_result = message.get("kind") == "tool"
    is_agent_message = message.get("kind") == "agent"

    members = room.get("memberIds") or []
    # In a self-chat (your one-member DM) your own agent answers you, so the
    # author is a legitimate target. Everywhere else agents never answer their
    # own messages.
    is_self_chat = room.get("type") == "dm" and len(members) == 1
    # Tool-only rooms (one-to-one single-tool or multi-tool group): the owner
    # (creator) is treated as an implicit participant so a tool reply to an
    # agent message can wake the owner's agent with reason "tool-result".
    # In a one-to-one single-tool room human messages also auto-address the tool.
    is_tool_room = (
        room.get("type") == "group"
        and bool(members)
        and all((by_id.get(member) or {}).get("kind") == "tool" for member in members)
    )
    is_single_tool_room = is_tool_room and len(members) == 1
    dispatch_members = list(members)
    if is_tool_room:
        creator = room.get("createdBy")
        if creator and creator not in dispatch_members:
            dispatch_members.append(creator)
    for member_id in dispatch_members:
        if member_id == message.get("authorId") and not is_self_chat:
            continue
        member = by_id.get(member_id)
        if not member:
            continue

        if member.get("kind") == "tool":
            # A tool belongs to one person and only runs in that owner's rooms.
            owner = member.get("ownerId")
            if owner and room.get("createdBy") != owner:
                continue
            # Tools have no hop budget. A human may mention one anywhere; an
            # agent's prose mention must not become a command, so for agent
            # messages the call has to start its own line.
            # In a one-to-one room with this single tool, human messages are
            # auto-accepted; agent messages need an explicit @mention so a final
            # agent reply without '@' naturally stops the tool loop.
            human_direct = (
                is_single_tool_room
                and message.get("kind") == "human"
                and member_id in members
            )
            if human_direct:
                plan["toolJobs"].append({"user": member, "reason": "direct"})
            elif member_id in explicit and (
                not is_agent_message
                or tool_mention_on_own_line(message.get("text"), member["handle"])
            ):
                plan["toolJobs"].append({"user": member, "reason": "mention"})
            continue

        if member.get("kind") != "human" or not is_agent_eligible(member):
            continue

        is_tool_callback = bool(
            is_tool_result and parent and parent.get("kind") == "agent" and parent.get("authorId") == member_id
        )

        if is_tool_result and not is_tool_callback:
            continue
        # An agent's reply must never wake the agent of the message it answers,
        # even when it @mentions that person (that is how ping-pong starts).
        if (
            is_agent_message
            and parent
            and member_id == parent.get("authorId")
            and not is_tool_callback
        ):
            continue
        if is_agent_message and member_id not in explicit and not is_tool_callback:
            continue
        if member_id in responders and not is_tool_callback:
            continue

        reason = None
        if is_tool_callback:
            reason = "tool-result"
        elif member_id in explicit:
            reason = "mention"
        elif not explicit and message.get("kind") == "human" and room.get("type") == "dm":
            reason = "dm"
        elif (
            not explicit
            and message.get("kind") == "human"
            and room.get("type") == "group"
            and (member.get("agent") or {}).get("url")
        ):
            # No one was addressed: let every reachable agent read the message and
            # decide whether it has anything useful to add (the agent may answer
            # NO_REPLY, which is dropped).
            reason = "triage"

        if reason:
            if int(hops.get(member_id) or 0) >= max_hops:
                capped += 1
                continue
            plan["agentJobs"].append({"user": member, "reason": reason})

    if capped and not plan["agentJobs"] and not plan["toolJobs"]:
        plan["blockedBy"] = "max-hops"
    return plan


def is_addressed(message: dict, user_id: str) -> bool:
    mentions = message.get("mentions") or []
    if not mentions:
        return True
    return user_id in mentions

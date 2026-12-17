"""Client-side dispatch planning for agents and tools.

Decides which agents/tools in a room should run for a message. The relay server
only switches/stores messages; each client runtime evaluates this plan for its
own user and owned tools.
"""

from __future__ import annotations

from shared.config import MAX_HOPS
from shared.messaging import (
    ALL_TOKENS,
    MENTION_RE,
    extract_mentions,
    is_addressed,
    strip_code,
    strip_mentions,
    tool_command_line,
    tool_mention_on_own_line,
)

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

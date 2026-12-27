"""Centralised access control for the relay.

Every authorization decision — whether an actor can view, post to, edit or
delete a resource, and which tools they own — lives here as pure functions of
the store. Endpoint handlers call these instead of re-deriving membership rules,
so "effective membership governs access" is one tested place, not a convention
that each handler has to remember.

The functions depend only on a small store interface (``user_by_id``,
``room_by_id``, ``users``, ``rooms``), which makes them straightforward to unit
test against a fake store.
"""

from __future__ import annotations

from typing import Any

from shared.util import ApiError


def effective_membership(
    store: Any, room: dict | None, user_id: str, seen: set[str] | None = None
) -> bool:
    """True when the user is a direct member, the creator, or in a child group.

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
        if member and member.get("type") == "group" and effective_membership(store, member, user_id, seen):
            return True
    return False


def room_for_member(store: Any, room_id: str, user_id: str) -> dict:
    """Return the room if the user can access it; otherwise 404 (same as a typo)."""
    room = store.room_by_id(room_id)
    if not room or not effective_membership(store, room, user_id):
        raise ApiError("Unknown room.", 404)
    return room


def visible_users(store: Any, user_id: str) -> list[dict]:
    """People plus the tools this human owns; other tools stay private."""
    return [
        user
        for user in store.users
        if user.get("kind") != "tool" or user.get("ownerId") == user_id
    ]


def owns_tool(actor_id: str, tool: dict | None) -> bool:
    """True when ``tool`` is a tool participant owned by ``actor_id``."""
    return bool(tool) and tool.get("kind") == "tool" and tool.get("ownerId") == actor_id


def can_remove_members(store: Any, room: dict, actor_id: str) -> bool:
    """Only the creator may remove members from a group."""
    return room.get("createdBy") == actor_id


def can_delete_room(store: Any, room: dict, actor_id: str) -> bool:
    """Only the creator may delete a group."""
    return room.get("type") == "group" and room.get("createdBy") == actor_id

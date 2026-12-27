"""Unit tests for the centralized access-control layer (``server/access.py``).

These assert the membership/ownership invariants that every endpoint routes
through, against a minimal fake store so the pure functions are tested in
isolation.
"""

from __future__ import annotations

import unittest

from server.access import (
    can_delete_room,
    can_remove_members,
    effective_membership,
    owns_tool,
    room_for_member,
    visible_users,
)
from shared.util import ApiError


class FakeStore:
    def __init__(self, users, rooms):
        self.users = users
        self.rooms = rooms

    def user_by_id(self, user_id):
        return next((u for u in self.users if u["id"] == user_id), None)

    def room_by_id(self, room_id):
        return next((r for r in self.rooms if r["id"] == room_id), None)


def user(uid, kind="human", owner=None):
    return {"id": uid, "kind": kind, "ownerId": owner, "handle": uid}


def room(rid, members, *, created_by=None, kind="group"):
    return {"id": rid, "type": kind, "memberIds": members, "createdBy": created_by or ""}


class MembershipTest(unittest.TestCase):
    def test_direct_member_and_creator(self):
        store = FakeStore([user("alice"), user("bob")], [room("r", ["alice", "bob"], created_by="alice")])
        self.assertTrue(effective_membership(store, store.room_by_id("r"), "alice"))
        self.assertTrue(effective_membership(store, store.room_by_id("r"), "bob"))
        self.assertFalse(effective_membership(store, store.room_by_id("r"), "carol"))

    def test_membership_through_nested_groups(self):
        # carol is in the leaf group, not directly in the parent.
        store = FakeStore(
            [user("alice"), user("carol")],
            [
                room("parent", ["leaf"], created_by="alice"),
                room("leaf", ["carol"], created_by="alice"),
            ],
        )
        self.assertTrue(effective_membership(store, store.room_by_id("parent"), "carol"))
        self.assertTrue(effective_membership(store, store.room_by_id("leaf"), "carol"))
        self.assertFalse(effective_membership(store, store.room_by_id("leaf"), "bob"))

    def test_dm_does_not_recurse(self):
        store = FakeStore([user("alice")], [room("dm", ["alice"], created_by="alice", kind="dm")])
        self.assertTrue(effective_membership(store, store.room_by_id("dm"), "alice"))
        self.assertFalse(effective_membership(store, store.room_by_id("dm"), "bob"))

    def test_room_for_member_404_for_outsiders(self):
        store = FakeStore([user("alice")], [room("r", ["alice"], created_by="alice")])
        self.assertEqual(room_for_member(store, "r", "alice")["id"], "r")
        with self.assertRaises(ApiError) as ctx:
            room_for_member(store, "r", "bob")
        self.assertEqual(ctx.exception.status, 404)
        with self.assertRaises(ApiError):
            room_for_member(store, "missing", "alice")


class OwnershipTest(unittest.TestCase):
    def test_owns_tool(self):
        self.assertTrue(owns_tool("alice", user("tool", kind="tool", owner="alice")))
        self.assertFalse(owns_tool("bob", user("tool", kind="tool", owner="alice")))
        self.assertFalse(owns_tool("alice", user("alice")))
        self.assertFalse(owns_tool("alice", None))

    def test_creator_checks(self):
        store = FakeStore([], [room("r", ["alice"], created_by="alice")])
        self.assertTrue(can_remove_members(store, store.room_by_id("r"), "alice"))
        self.assertFalse(can_remove_members(store, store.room_by_id("r"), "bob"))
        self.assertTrue(can_delete_room(store, store.room_by_id("r"), "alice"))
        self.assertFalse(can_delete_room(store, store.room_by_id("r"), "bob"))

    def test_visible_users_hides_other_peoples_tools(self):
        store = FakeStore(
            [user("alice"), user("bob"), user("t1", kind="tool", owner="alice"), user("t2", kind="tool", owner="bob")],
            [],
        )
        visible = [u["id"] for u in visible_users(store, "alice")]
        self.assertIn("alice", visible)
        self.assertIn("bob", visible)
        self.assertIn("t1", visible)
        self.assertNotIn("t2", visible)


if __name__ == "__main__":
    unittest.main()

"""Pure tests for mention parsing and the dispatch plan."""

from __future__ import annotations

import unittest

from server.router import extract_mentions, is_agent_eligible, is_addressed, plan_dispatch, strip_mentions


def human(user_id: str, handle: str, *, trigger: str = "mention", enabled: bool = True) -> dict:
    return {
        "id": user_id,
        "handle": handle,
        "displayName": handle.title(),
        "kind": "human",
        "role": "Engineer",
        "agent": {"enabled": enabled, "trigger": trigger},
    }


def tool(user_id: str, handle: str) -> dict:
    return {"id": user_id, "handle": handle, "displayName": handle.title(), "kind": "tool", "tool": {"command": "true"}}


USERS = [human("u_a", "alice"), human("u_b", "bob"), human("u_c", "carol", trigger="all"), tool("u_t", "redis")]
ROOM = {"id": "r1", "type": "group", "name": "dev", "memberIds": [user["id"] for user in USERS]}


def message(**overrides) -> dict:
    base = {
        "id": "m1",
        "roomId": "r1",
        "authorId": "u_a",
        "kind": "human",
        "text": "hello",
        "mentions": [],
        "responders": [],
        "depth": 0,
        "meta": {},
    }
    base.update(overrides)
    return base


class ExtractMentionsTest(unittest.TestCase):
    def test_resolves_handles(self):
        result = extract_mentions("@bob and @redis please", USERS)
        self.assertEqual(result["mentionedIds"], ["u_b", "u_t"])
        self.assertFalse(result["mentionAll"])

    def test_ignores_code(self):
        result = extract_mentions("`@bob` and ```\n@bob\n```", USERS)
        self.assertEqual(result["mentionedIds"], [])

    def test_email_is_not_a_mention(self):
        self.assertEqual(extract_mentions("mail bob@example.com", USERS)["mentionedIds"], [])

    def test_all_tokens(self):
        self.assertTrue(extract_mentions("@everyone hi", USERS)["mentionAll"])

    def test_unknown_handles_reported(self):
        self.assertEqual(extract_mentions("@nobody hi", USERS)["unknownHandles"], ["nobody"])

    def test_case_insensitive(self):
        self.assertEqual(extract_mentions("@BOB hi", USERS)["mentionedIds"], ["u_b"])


class StripMentionsTest(unittest.TestCase):
    def test_removes_addressed_mentions(self):
        self.assertEqual(strip_mentions("@redis GET deploy:version", USERS), "GET deploy:version")

    def test_keeps_unknown_handles(self):
        self.assertEqual(strip_mentions("@ghost hi", USERS), "@ghost hi")

    def test_collapses_spaces(self):
        self.assertEqual(strip_mentions("@bob   @alice   hi", USERS), "hi")


class DispatchPlanTest(unittest.TestCase):
    def test_self_dm_wakes_the_owner_agent(self):
        room = {"id": "r_self", "type": "dm", "name": "You", "memberIds": ["u_a"]}
        plan = plan_dispatch(
            message=message(roomId="r_self", authorId="u_a"),
            room=room,
            users=USERS,
        )
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_a"])

    def test_self_dm_respects_trigger_off_and_agent_messages(self):
        room = {"id": "r_self", "type": "dm", "name": "You", "memberIds": ["u_a"]}
        off = [human("u_a", "alice", trigger="off")]

        def plan(users, **overrides):
            return plan_dispatch(
                message=message(roomId="r_self", authorId="u_a", **overrides),
                room=room,
                users=users,
            )

        self.assertEqual(plan(off)["agentJobs"], [])
        self.assertEqual(plan([human("u_a", "alice", enabled=False)])["agentJobs"], [])
        # An agent's own reply must not start another agent turn.
        self.assertEqual(plan(USERS, kind="agent")["agentJobs"], [])

    def test_mention_wakes_one_agent(self):
        plan = plan_dispatch(message=message(text="@bob hi", mentions=["u_b"]), room=ROOM, users=USERS)
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_b"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "mention")

    def test_tool_mention_creates_tool_job(self):
        plan = plan_dispatch(message=message(text="@redis ping", mentions=["u_t"]), room=ROOM, users=USERS)
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t"])
        self.assertEqual(plan["toolJobs"][0]["reason"], "mention")

    def test_trigger_all_reacts_to_unaddressed(self):
        plan = plan_dispatch(message=message(), room=ROOM, users=USERS)
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_c"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "trigger-all")

    def test_dm_wakes_the_other_human(self):
        room = {**ROOM, "type": "dm", "memberIds": ["u_a", "u_b"]}
        users = [human("u_a", "alice"), human("u_b", "bob")]
        plan = plan_dispatch(message=message(authorId="u_a"), room=room, users=users)
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_b"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "dm")

    def test_agent_messages_do_not_storm(self):
        plan = plan_dispatch(message=message(kind="agent", authorId="u_b"), room=ROOM, users=USERS)
        self.assertEqual(plan["agentJobs"], [])

    def test_tool_result_calls_back_only_its_agent(self):
        parent = message(kind="agent", authorId="u_b")
        plan = plan_dispatch(
            message=message(kind="tool", authorId="u_t", parentId="m1", responders=["u_a", "u_b"]),
            room=ROOM,
            users=USERS,
            parent=parent,
        )
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_b"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "tool-result")

    def test_responder_dedupe(self):
        plan = plan_dispatch(
            message=message(text="@bob again", mentions=["u_b"], responders=["u_b"]),
            room=ROOM,
            users=USERS,
        )
        self.assertEqual(plan["agentJobs"], [])

    def test_hop_limit_blocks(self):
        plan = plan_dispatch(message=message(depth=4, mentions=["u_b"]), room=ROOM, users=USERS, max_hops=4)
        self.assertEqual(plan["blockedBy"], "max-hops")
        self.assertEqual(plan["agentJobs"], [])

    def test_seed_messages_never_dispatch(self):
        plan = plan_dispatch(message=message(meta={"seeded": True}, mentions=["u_b"]), room=ROOM, users=USERS)
        self.assertEqual(plan["agentJobs"], [])
        self.assertEqual(plan["toolJobs"], [])


class EligibilityTest(unittest.TestCase):
    def test_trigger_off_is_ineligible(self):
        self.assertFalse(is_agent_eligible(human("u_x", "x", trigger="off")))

    def test_disabled_agent_is_ineligible(self):
        self.assertFalse(is_agent_eligible(human("u_x", "x", enabled=False)))

    def test_addressed_without_mentions_is_everyone(self):
        self.assertTrue(is_addressed({"mentions": []}, "u_a"))
        self.assertFalse(is_addressed({"mentions": ["u_b"]}, "u_a"))


if __name__ == "__main__":
    unittest.main()

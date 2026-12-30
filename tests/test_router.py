"""Pure tests for mention parsing and the dispatch plan."""

from __future__ import annotations

import unittest

from client.runtime_router import is_agent_eligible, plan_dispatch
from client.opencode import (
    build_agent_prompt,
    build_tool_builder_prompt,
    build_tool_fixer_prompt,
    is_no_reply,
    parse_tool_creation_reply,
)
from shared.messaging import (
    extract_mentions,
    is_addressed,
    strip_mentions,
    tool_command_line,
    tool_mention_on_own_line,
)


def human(
    user_id: str,
    handle: str,
    *,
    trigger: str = "mention",
    enabled: bool = True,
    url: str | None = None,
) -> dict:
    agent = {"enabled": enabled, "trigger": trigger}
    if url:
        agent["url"] = url
    return {
        "id": user_id,
        "handle": handle,
        "displayName": handle.title(),
        "kind": "human",
        "role": "Engineer",
        "agent": agent,
    }


def tool(user_id: str, handle: str) -> dict:
    return {"id": user_id, "handle": handle, "displayName": handle.title(), "kind": "tool", "tool": {"command": "true"}}


USERS = [human("u_a", "alice"), human("u_b", "bob"), human("u_c", "carol"), tool("u_t", "redis")]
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


class ToolCommandLineTest(unittest.TestCase):
    def test_command_comes_from_the_call_line(self):
        self.assertEqual(tool_command_line("Checking now.\n@ci status", "ci"), "status")
        self.assertEqual(tool_command_line("Options:\n- @redis GET deploy:version", "redis"), "GET deploy:version")

    def test_fenced_code_is_ignored(self):
        self.assertEqual(tool_command_line("```\n@ci fake\n```\n@ci status", "ci"), "status")

    def test_prose_mention_has_no_command_line(self):
        self.assertIsNone(tool_command_line("the same one @ci reports on", "ci"))
        self.assertFalse(tool_mention_on_own_line("the same one @ci reports on", "ci"))
        self.assertTrue(tool_mention_on_own_line("Checking now.\n@ci status", "ci"))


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

    def test_single_tool_room_auto_runs_only_human_messages(self):
        tool_room = {
            "id": "r_tool",
            "type": "group",
            "name": "Redis",
            "memberIds": ["u_t"],
            "createdBy": "u_a",
        }
        # Human messages are auto-accepted by the single tool.
        plan = plan_dispatch(
            message=message(roomId="r_tool", text="GET deploy:version"),
            room=tool_room,
            users=USERS,
        )
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t"])
        self.assertEqual(plan["toolJobs"][0]["reason"], "direct")
        self.assertEqual(plan["agentJobs"], [])

        # The tool's reply to that human message does not wake the owner agent.
        tool_reply = message(
            roomId="r_tool",
            authorId="u_t",
            kind="tool",
            text="v2.4.0",
            parentId="m1",
        )
        human_sent = message(roomId="r_tool", text="GET deploy:version")
        plan = plan_dispatch(
            message=tool_reply,
            room=tool_room,
            users=USERS,
            parent=human_sent,
        )
        self.assertEqual(plan["toolJobs"], [])
        self.assertEqual(plan["agentJobs"], [])

        # An agent message only calls the tool when it explicitly @mentions it.
        plan = plan_dispatch(
            message=message(
                roomId="r_tool",
                kind="agent",
                text="Checking.\n@redis GET deploy:version",
                mentions=["u_t"],
            ),
            room=tool_room,
            users=USERS,
        )
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t"])
        self.assertEqual(plan["toolJobs"][0]["reason"], "mention")

        # No '@': final agent reply — no tool job and no agent loop.
        plan = plan_dispatch(
            message=message(
                roomId="r_tool",
                kind="agent",
                text="Done — v2.4.0 is deployed.",
            ),
            room=tool_room,
            users=USERS,
        )
        self.assertEqual(plan["toolJobs"], [])
        self.assertEqual(plan["agentJobs"], [])

        # The tool's reply to an agent message wakes the owner agent as tool-result.
        agent_sent = message(
            roomId="r_tool",
            kind="agent",
            text="Checking.\n@redis GET deploy:version",
            mentions=["u_t"],
        )
        plan = plan_dispatch(
            message=tool_reply,
            room=tool_room,
            users=USERS,
            parent=agent_sent,
        )
        self.assertEqual(plan["toolJobs"], [])
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_a"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "tool-result")

        # A multi-member room still requires an explicit @mention for a tool.
        plan = plan_dispatch(
            message=message(text="GET deploy:version"),
            room=ROOM,
            users=USERS,
        )
        self.assertEqual(plan["toolJobs"], [])

    def test_multi_tool_group_wakes_owner_agent_for_tool_replies(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        tools = [
            {"id": "u_t1", "handle": "t1", "displayName": "T1", "kind": "tool", "tool": {}, "ownerId": "u_a"},
            {"id": "u_t2", "handle": "t2", "displayName": "T2", "kind": "tool", "tool": {}, "ownerId": "u_a"},
        ]
        users = [owner, *tools]
        room = {
            "id": "r_tools",
            "type": "group",
            "name": "My tools",
            "memberIds": ["u_t1", "u_t2"],
            "createdBy": "u_a",
        }

        # Human messages in a multi-tool group need an explicit @mention.
        plan = plan_dispatch(
            message=message(roomId="r_tools", text="run t1"),
            room=room,
            users=users,
        )
        self.assertEqual(plan["toolJobs"], [])
        self.assertEqual(plan["agentJobs"], [])

        # Agent message mentioning one tool runs just that tool.
        agent_sent = message(
            roomId="r_tools",
            kind="agent",
            text="Checking.\n@t1 status",
            mentions=["u_t1"],
        )
        plan = plan_dispatch(message=agent_sent, room=room, users=users)
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t1"])
        self.assertEqual(plan["agentJobs"], [])

        # Its tool reply wakes the owner's agent as tool-result.
        tool_reply = message(
            roomId="r_tools",
            authorId="u_t1",
            kind="tool",
            text="ok",
            parentId=agent_sent["id"],
        )
        plan = plan_dispatch(message=tool_reply, room=room, users=users, parent=agent_sent)
        self.assertEqual(plan["toolJobs"], [])
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_a"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "tool-result")

        # A tool reply to a human message still does not wake the agent.
        human_sent = message(roomId="r_tools", text="@t1 status", mentions=["u_t1"])
        plan = plan_dispatch(message=tool_reply, room=room, users=users, parent=human_sent)
        self.assertEqual(plan["agentJobs"], [])
        self.assertEqual(plan["toolJobs"], [])

    def test_legacy_all_trigger_now_uses_triage(self):
        # `all` was removed: an old saved trigger must not create a
        # trigger-all job; the agent triages the message like everyone else.
        users = [
            human("u_a", "alice", url="http://127.0.0.1:9"),
            human("u_c", "carol", trigger="all", url="http://127.0.0.1:9"),
        ]
        room = {"id": "r_triage", "type": "group", "name": "dev", "memberIds": ["u_a", "u_c"]}
        plan = plan_dispatch(message=message(authorId="u_a"), room=room, users=users)
        self.assertEqual(
            [(job["user"]["id"], job["reason"]) for job in plan["agentJobs"]],
            [("u_c", "triage")],
        )

    def test_dm_wakes_the_other_human(self):
        room = {**ROOM, "type": "dm", "memberIds": ["u_a", "u_b"]}
        users = [human("u_a", "alice"), human("u_b", "bob")]
        plan = plan_dispatch(message=message(authorId="u_a"), room=room, users=users)
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_b"])
        self.assertEqual(plan["agentJobs"][0]["reason"], "dm")

    def test_group_without_mention_is_triaged_by_agents_with_url(self):
        users = [
            human("u_a", "alice", url="http://127.0.0.1:9"),
            human("u_b", "bob", url="http://127.0.0.1:9"),
            human("u_c", "carol", trigger="all", url="http://127.0.0.1:9"),
            tool("u_t", "redis"),
        ]
        room = {"id": "r_triage", "type": "group", "name": "dev", "memberIds": [u["id"] for u in users]}
        plan = plan_dispatch(
            message=message(roomId="r_triage", authorId="u_a"),
            room=room,
            users=users,
        )
        reasons = {job["user"]["id"]: job["reason"] for job in plan["agentJobs"]}
        self.assertEqual(reasons, {"u_b": "triage", "u_c": "triage"})
        self.assertNotIn("trigger-all", {job["reason"] for job in plan["agentJobs"]})

    def test_group_triage_needs_a_url_and_skips_agent_messages(self):
        no_url = [human("u_a", "alice"), human("u_b", "bob")]
        room = {"id": "r_triage", "type": "group", "name": "dev", "memberIds": ["u_a", "u_b"]}
        plan = plan_dispatch(
            message=message(roomId="r_triage", authorId="u_a"), room=room, users=no_url
        )
        self.assertEqual(plan["agentJobs"], [])

        with_url = [
            human("u_a", "alice", url="http://127.0.0.1:9"),
            human("u_b", "bob", url="http://127.0.0.1:9"),
        ]
        agent_message = plan_dispatch(
            message=message(roomId="r_triage", authorId="u_a", kind="agent"),
            room=room,
            users=with_url,
        )
        self.assertEqual(agent_message["agentJobs"], [])

    def test_explicit_mention_beats_triage(self):
        users = [
            human("u_a", "alice", url="http://127.0.0.1:9"),
            human("u_b", "bob", url="http://127.0.0.1:9"),
        ]
        room = {"id": "r_triage", "type": "group", "name": "dev", "memberIds": ["u_a", "u_b"]}
        plan = plan_dispatch(
            message=message(roomId="r_triage", authorId="u_a", text="@bob hi", mentions=["u_b"]),
            room=room,
            users=users,
        )
        self.assertEqual([job["reason"] for job in plan["agentJobs"]], ["mention"])

    def test_agent_messages_do_not_storm(self):
        plan = plan_dispatch(message=message(kind="agent", authorId="u_b"), room=ROOM, users=USERS)
        self.assertEqual(plan["agentJobs"], [])

    def test_agent_reply_does_not_wake_its_parent_author(self):
        parent = message(authorId="u_b")
        reply = message(
            kind="agent",
            authorId="u_c",
            parentId="m1",
            text="@bob thanks",
            mentions=["u_b"],
        )
        plan = plan_dispatch(message=reply, room=ROOM, users=USERS, parent=parent)
        self.assertEqual(plan["agentJobs"], [])

        # A third-party mention from an agent can still escalate that agent.
        third_party = message(
            kind="agent",
            authorId="u_c",
            parentId="m1",
            text="@alice can you check?",
            mentions=["u_a"],
        )
        plan = plan_dispatch(message=third_party, room=ROOM, users=USERS, parent=parent)
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_a"])

    def test_agent_prose_tool_mention_does_not_execute(self):
        # Regression: the agent wrote "the same one @ci reports on" and the
        # whole sentence was sent to the CI tool as the command "the".
        plan = plan_dispatch(
            message=message(
                kind="agent",
                authorId="u_c",
                text="the same store @redis reports on is untied to a project",
                mentions=["u_t"],
            ),
            room=ROOM,
            users=USERS,
        )
        self.assertEqual(plan["toolJobs"], [])

    def test_agent_tool_call_must_start_its_own_line(self):
        plan = plan_dispatch(
            message=message(
                kind="agent",
                authorId="u_c",
                text="Checking now.\n@redis GET deploy:version",
                mentions=["u_t"],
            ),
            room=ROOM,
            users=USERS,
        )
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t"])

        bullet = plan_dispatch(
            message=message(
                kind="agent",
                authorId="u_c",
                text="Options:\n- @redis GET deploy:version",
                mentions=["u_t"],
            ),
            room=ROOM,
            users=USERS,
        )
        self.assertEqual([job["user"]["id"] for job in bullet["toolJobs"]], ["u_t"])

    def test_human_prose_tool_mention_still_runs(self):
        plan = plan_dispatch(
            message=message(
                kind="human", authorId="u_a", text="please @redis PING now", mentions=["u_t"]
            ),
            room=ROOM,
            users=USERS,
        )
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t"])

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

    def test_hop_limit_is_per_participant(self):
        plan = plan_dispatch(
            message=message(mentions=["u_b"], hops={"u_b": 5}), room=ROOM, users=USERS, max_hops=5
        )
        self.assertEqual(plan["blockedBy"], "max-hops")
        self.assertEqual(plan["agentJobs"], [])

    def test_another_participants_hops_do_not_block(self):
        plan = plan_dispatch(
            message=message(mentions=["u_b"], hops={"u_c": 5}), room=ROOM, users=USERS, max_hops=5
        )
        self.assertIsNone(plan["blockedBy"])
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_b"])

    def test_tools_have_no_hop_budget(self):
        plan = plan_dispatch(
            message=message(mentions=["u_t"], hops={"u_t": 99}), room=ROOM, users=USERS, max_hops=5
        )
        self.assertEqual([job["user"]["id"] for job in plan["toolJobs"]], ["u_t"])
        self.assertIsNone(plan["blockedBy"])

    def test_depth_alone_does_not_block_a_human_turn(self):
        plan = plan_dispatch(
            message=message(depth=99, mentions=["u_b"]), room=ROOM, users=USERS, max_hops=5
        )
        self.assertIsNone(plan["blockedBy"])
        self.assertEqual([job["user"]["id"] for job in plan["agentJobs"]], ["u_b"])

    def test_seed_messages_never_dispatch(self):
        plan = plan_dispatch(message=message(meta={"seeded": True}, mentions=["u_b"]), room=ROOM, users=USERS)
        self.assertEqual(plan["agentJobs"], [])
        self.assertEqual(plan["toolJobs"], [])


class TriagePromptTest(unittest.TestCase):
    def test_triage_prompt_explains_no_reply(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        room = {"id": "r_triage", "type": "group", "name": "dev", "memberIds": ["u_a", "u_b"]}
        prompt = build_agent_prompt(
            owner=owner,
            room=room,
            users=[owner, human("u_b", "bob")],
            transcript_messages=[],
            message=message(roomId="r_triage", authorId="u_b", text="hello everyone"),
            reason="triage",
        )
        self.assertIn("NO_REPLY", prompt)
        self.assertIn("no one was @mentioned", prompt)


class ToolResultPromptTest(unittest.TestCase):
    def test_tool_result_prompt_allows_more_tool_calls(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        tool = tool_user = {"id": "u_t", "handle": "pg", "displayName": "PG", "kind": "tool", "tool": {}}
        room = {"id": "r_t", "type": "group", "name": "PostgreSQL", "memberIds": ["u_t"], "createdBy": "u_a"}
        prompt = build_agent_prompt(
            owner=owner,
            room=room,
            users=[owner, tool_user],
            transcript_messages=[],
            message=message(roomId="r_t", authorId="u_t", kind="tool", text="rows"),
            reason="tool-result",
            original_request="count the rows",
        )
        self.assertIn("count the rows", prompt)
        self.assertIn("You may call @pg again", prompt)
        self.assertIn("own line", prompt)
        self.assertIn("at most ONE", prompt)
        self.assertIn("Multiple @pg lines in one message do NOT all run", prompt)
        self.assertIn("each tool runs at most ONCE per message", prompt)
        self.assertNotIn("Do NOT call @pg again", prompt)
        self.assertIn("no @ signals completion", prompt)

    def test_shared_room_prompt_notifies_agent_of_single_call_rule(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        peer = human("u_b", "bob")
        tool_user = {"id": "u_r", "handle": "redis", "displayName": "Redis", "kind": "tool", "tool": {}}
        room = {"id": "r_shared", "type": "group", "name": "dev", "memberIds": ["u_a", "u_b", "u_r"]}
        prompt = build_agent_prompt(
            owner=owner,
            room=room,
            users=[owner, peer, tool_user],
            transcript_messages=[],
            message=message(roomId="r_shared", authorId="u_b", text="@alice check redis"),
            reason="mention",
        )
        self.assertIn("each tool runs at most ONCE per message", prompt)
        self.assertIn("only the first", prompt)
        self.assertIn("repeating @tool later in the same message does NOT run it again", prompt)
        self.assertIn("Multiple call lines for the same tool in one message do NOT all run", prompt)

    def test_tool_group_prompt_explains_agent_loop_and_one_call_per_message(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        tools = [
            {"id": "u_t1", "handle": "pg", "displayName": "PG", "kind": "tool", "tool": {}},
            {"id": "u_t2", "handle": "redis", "displayName": "Redis", "kind": "tool", "tool": {}},
        ]
        room = {
            "id": "r_tools",
            "type": "group",
            "name": "My tools",
            "memberIds": ["u_t1", "u_t2"],
            "createdBy": "u_a",
        }
        prompt = build_agent_prompt(
            owner=owner,
            room=room,
            users=[owner, *tools],
            transcript_messages=[],
            message=message(roomId="r_tools", authorId="u_a", text="do some work"),
            reason="mention",
        )
        self.assertIn("Tool group room rules", prompt)
        self.assertIn("@pg, @redis", prompt)
        self.assertIn("MULTIPLE DIFFERENT tools in the SAME message", prompt)
        self.assertIn("WAITS for EVERY called tool to finish", prompt)
        self.assertIn("ONE combined tool-result turn", prompt)
        self.assertIn("NO @ tool mention", prompt)

    def test_single_tool_room_normal_prompt_explains_one_call_per_message(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        tool_user = {"id": "u_t", "handle": "pg", "displayName": "PG", "kind": "tool", "tool": {}}
        room = {"id": "r_t", "type": "group", "name": "PostgreSQL", "memberIds": ["u_t"], "createdBy": "u_a"}
        prompt = build_agent_prompt(
            owner=owner,
            room=room,
            users=[owner, tool_user],
            transcript_messages=[],
            message=message(roomId="r_t", authorId="u_a", text="do some work"),
            reason="mention",
        )
        self.assertIn("one-to-one conversation with the single tool @pg", prompt)
        self.assertIn("at most ONE instruction", prompt)
        self.assertIn("Multiple @pg lines in one message do NOT all run", prompt)
        self.assertIn("NO @ mention", prompt)


    def test_multiple_tool_results_prompt_combines_all_outputs(self):
        owner = human("u_a", "alice", url="http://127.0.0.1:9")
        pg_tool = {"id": "u_pg", "handle": "pg", "displayName": "PG", "kind": "tool", "tool": {}}
        redis_tool = {"id": "u_r", "handle": "redis", "displayName": "Redis", "kind": "tool", "tool": {}}
        room = {
            "id": "r_tools",
            "type": "group",
            "name": "My tools",
            "memberIds": ["u_pg", "u_r"],
            "createdBy": "u_a",
        }
        prompt = build_agent_prompt(
            owner=owner,
            room=room,
            users=[owner, pg_tool, redis_tool],
            transcript_messages=[],
            message=message(roomId="r_tools", authorId="u_r", kind="tool", text="PONG"),
            reason="tool-result",
            original_request="check all tools",
            tool_results=[
                message(roomId="r_tools", authorId="u_pg", kind="tool", text="1"),
                message(roomId="r_tools", authorId="u_r", kind="tool", text="PONG"),
            ],
        )
        self.assertIn("2 tools you called have now answered", prompt)
        self.assertIn("Tool result from @pg", prompt)
        self.assertIn("```\n1\n```", prompt)
        self.assertIn("Tool result from @redis", prompt)
        self.assertIn("```\nPONG\n```", prompt)
        self.assertIn("check all tools", prompt)
        self.assertIn("include ALL independent tool calls in ONE message", prompt)
        self.assertIn("waits for ALL of them to finish", prompt)


class NoReplyTest(unittest.TestCase):
    def test_bare_and_decorated_markers(self):
        for text in ("NO_REPLY", "no_reply", "**NO_REPLY**", "`NO_REPLY`", "NO_REPLY.", "NO REPLY"):
            self.assertTrue(is_no_reply(text), text)

    def test_real_answers_are_not_no_reply(self):
        for text in ("", "NO_REPLY is not needed here, here is the answer", "OK", "No"):
            self.assertFalse(is_no_reply(text), text)


class EligibilityTest(unittest.TestCase):
    def test_trigger_off_is_ineligible(self):
        self.assertFalse(is_agent_eligible(human("u_x", "x", trigger="off")))

    def test_disabled_agent_is_ineligible(self):
        self.assertFalse(is_agent_eligible(human("u_x", "x", enabled=False)))

    def test_addressed_without_mentions_is_everyone(self):
        self.assertTrue(is_addressed({"mentions": []}, "u_a"))
        self.assertFalse(is_addressed({"mentions": ["u_b"]}, "u_a"))


class ToolBuilderTest(unittest.TestCase):
    def test_prompt_lists_contract_and_existing_handles(self):
        prompt = build_tool_builder_prompt("Look up JSON keys", ["redis", "ops"])
        self.assertIn("Return ONLY one valid JSON object", prompt)
        self.assertIn("ALLCHAT_COMMAND", prompt)
        self.assertIn("ops, redis", prompt)
        self.assertIn("Look up JSON keys", prompt)

    def test_parse_strips_markdown_fence_and_fills_defaults(self):
        reply = (
            "Here you go:\n```json\n"
            '{"handle": "Json Keys", "displayName": "JSON Keys", '
            '"description": "Prints JSON keys", '
            '"tool": {"mode": "code", "language": "python", "code": "print(1)", "timeoutMs": 999999}}\n'
            "```"
        )
        spec = parse_tool_creation_reply(reply, existing_handles=["ops"])
        self.assertEqual(spec["handle"], "json-keys")
        self.assertEqual(spec["displayName"], "JSON Keys")
        self.assertEqual(spec["role"], "Tool")
        self.assertEqual(spec["tool"]["mode"], "code")
        self.assertEqual(spec["tool"]["language"], "python")
        self.assertEqual(spec["tool"]["code"], "print(1)")
        self.assertEqual(spec["tool"]["timeoutMs"], 120000)
        self.assertEqual(spec["avatar"]["emoji"], "🧰")

    def test_parse_avoids_handle_collisions(self):
        reply = '{"handle": "redis", "displayName": "Redis 2", "tool": {"mode": "code", "code": "print(2)"}}'
        spec = parse_tool_creation_reply(reply, existing_handles=["redis"])
        self.assertEqual(spec["handle"], "redis-2")

    def test_parse_supports_command_mode(self):
        reply = '{"handle": "echoer", "tool": {"mode": "command", "command": "echo {command}"}}'
        spec = parse_tool_creation_reply(reply)
        self.assertEqual(spec["tool"]["mode"], "command")
        self.assertEqual(spec["tool"]["command"], "echo {command}")
        self.assertNotIn("code", spec["tool"])

    def test_parse_rejects_missing_or_invalid_payloads(self):
        with self.assertRaises(ValueError):
            parse_tool_creation_reply("not json at all")
        with self.assertRaises(ValueError):
            parse_tool_creation_reply('{"handle": "empty", "tool": {"mode": "code"}}')
        with self.assertRaises(ValueError):
            parse_tool_creation_reply('{"handle": "cmd", "tool": {"mode": "command", "command": " "}}')
        oversized = "x" * (33 * 1024)
        with self.assertRaises(ValueError):
            parse_tool_creation_reply(
                '{"handle": "big", "tool": {"mode": "code", "code": "' + oversized + '"}}'
            )


    def test_fixer_prompt_includes_current_tool_and_problem(self):
        tool_user = {
            "id": "t_1",
            "handle": "json_keys",
            "displayName": "JSON Keys",
            "kind": "tool",
            "tool": {
                "mode": "code",
                "language": "python",
                "code": "print('old')",
                "timeoutMs": 20000,
                "cwd": "/tmp",
                "description": "Print JSON keys",
            },
        }
        prompt = build_tool_fixer_prompt(tool_user, "It crashes on empty files", "Traceback: boom")
        self.assertIn("Keep the handle exactly `json_keys`", prompt)
        self.assertIn("print('old')", prompt)
        self.assertIn("It crashes on empty files", prompt)
        self.assertIn("Traceback: boom", prompt)
        self.assertIn("Requested change", prompt)
        self.assertIn("Return ONLY one valid JSON object", prompt)


if __name__ == "__main__":
    unittest.main()

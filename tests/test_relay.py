"""End-to-end tests against a real relay: auth, tenancy, messages, tools, WS."""

from __future__ import annotations

import asyncio
import json
import pathlib
import shutil
import sys
import tempfile
import time
import unittest

import httpx
import websockets

from tests.helpers import (
    DEMO_PASSWORD,
    PROJECT_ROOT,
    Api,
    free_port,
    http_json,
    start_relay,
    wait_for,
    wait_health,
)


class RelayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.data_dir = pathlib.Path(cls.tmp.name)
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.relay = start_relay(port=cls.port, data_dir=cls.data_dir)
        wait_health(cls.base)

        cls.api = Api(cls.base)
        cls.api.register(team="alpha", handle="alphaalice", displayName="Alice A", role="Engineer")
        cls.other = Api(cls.base)
        cls.other.register(team="beta", handle="betabob", displayName="Bob B")

    @classmethod
    def tearDownClass(cls):
        cls.api.close()
        cls.other.close()
        cls.relay.stop()
        cls.tmp.cleanup()

    # -- auth -----------------------------------------------------------
    def test_health_is_public(self):
        status, body, _ = http_json(f"{self.base}/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_api_requires_a_session(self):
        status, body, _ = http_json(f"{self.base}/api/users")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["tag"], "auth-required")

    def test_login_rejects_bad_password(self):
        anonymous = Api(self.base)
        try:
            status, body, _ = anonymous.post(
                "/api/auth/login", json={"handle": "alphaalice", "password": "wrong-password"}
            )
            self.assertEqual(status, 401)
            self.assertEqual(body["error"]["tag"], "bad-credentials")
        finally:
            anonymous.close()

    def test_logout_ends_the_session(self):
        api = Api(self.base)
        try:
            api.login("alphaalice")
            self.assertEqual(api.get("/api/users")[0], 200)
            self.assertEqual(api.post("/api/auth/logout")[0], 200)
            self.assertEqual(api.get("/api/users")[0], 401)
        finally:
            api.close()

    def test_duplicate_handle_is_rejected(self):
        anon = Api(self.base)
        try:
            status, body, _ = anon.post(
                "/api/auth/register",
                json={"handle": "alphaalice", "password": DEMO_PASSWORD},
            )
            self.assertEqual(status, 409)
        finally:
            anon.close()

    def test_short_password_is_rejected(self):
        anon = Api(self.base)
        try:
            status, _, _ = anon.post(
                "/api/auth/register",
                json={"handle": "shorty", "password": "abc"},
            )
            self.assertEqual(status, 400)
        finally:
            anon.close()

    # -- identity -------------------------------------------------------
    def test_bootstrap_lists_every_user(self):
        status, body, _ = self.api.get("/api/bootstrap")
        self.assertEqual(status, 200)
        self.assertEqual(body["me"]["handle"], "alphaalice")
        handles = {user["handle"] for user in body["users"]}
        self.assertIn("alphaalice", handles)
        self.assertIn("betabob", handles)
        self.assertNotIn("passwordHash", json.dumps(body))

    def test_author_comes_from_the_session(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        # Claiming to be someone else must not work.
        status, body, _ = self.api.post(
            f"/api/rooms/{room_id}/messages",
            json={"authorId": self.other.user["id"], "text": "impersonation attempt"},
        )
        self.assertEqual(status, 201)
        self.assertEqual(body["message"]["authorId"], self.api.user["id"])

    def test_anyone_can_read_a_shared_room(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        status, body, _ = self.other.get(f"/api/rooms/{room_id}/messages")
        self.assertEqual(status, 200)
        self.assertIn("messages", body)

    def test_private_rooms_are_hidden_from_outsiders(self):
        bob_id = self.other.user["id"]
        status, body, _ = self.other.post(
            "/api/rooms",
            json={"type": "dm", "memberIds": [bob_id], "name": "You"},
        )
        self.assertEqual(status, 201)
        room_id = body["room"]["id"]

        _, rooms, _ = self.api.get("/api/rooms")
        self.assertNotIn(room_id, {room["id"] for room in rooms["rooms"]})
        self.assertEqual(self.api.get(f"/api/rooms/{room_id}/messages")[0], 404)
        self.assertEqual(
            self.api.post(f"/api/rooms/{room_id}/messages", json={"text": "nope"})[0], 404
        )
        self.assertEqual(self.api.post(f"/api/rooms/{room_id}/read", json={"at": 1})[0], 404)

        # The owner can post in it.
        status, _, _ = self.other.post(
            f"/api/rooms/{room_id}/messages", json={"text": "self note"}
        )
        self.assertEqual(status, 201)

    def test_registration_joins_the_shared_room(self):
        teammate = Api(self.base)
        try:
            teammate.register(handle="sharedcarol")
            _, body, _ = self.api.get("/api/bootstrap")
            handles = {user["handle"] for user in body["users"]}
            self.assertIn("sharedcarol", handles)
            rooms = {room["id"]: room for room in body["rooms"]}
            general = next(room for room in rooms.values() if room.get("isGeneral"))
            self.assertIn(teammate.user["id"], general["memberIds"])
        finally:
            teammate.close()

    def test_group_creator_can_delete_it(self):
        status, body, _ = self.api.post(
            "/api/rooms",
            json={
                "type": "group",
                "name": f"deletable-{time.time_ns()}",
                "memberIds": [self.api.user["id"], self.other.user["id"]],
            },
        )
        self.assertEqual(status, 201)
        room_id = body["room"]["id"]
        self.api.post(f"/api/rooms/{room_id}/messages", json={"text": "gone soon"})

        # A member who did not create it cannot delete it.
        status, _, _ = self.other.delete(f"/api/rooms/{room_id}")
        self.assertEqual(status, 403)

        status, _, _ = self.api.delete(f"/api/rooms/{room_id}")
        self.assertEqual(status, 200)
        _, rooms, _ = self.api.get("/api/rooms")
        self.assertNotIn(room_id, {room["id"] for room in rooms["rooms"]})
        _, other_rooms, _ = self.other.get("/api/rooms")
        self.assertNotIn(room_id, {room["id"] for room in other_rooms["rooms"]})
        self.assertEqual(self.other.get(f"/api/rooms/{room_id}/messages")[0], 404)

    def test_group_creator_can_remove_members(self):
        third = Api(self.base)
        try:
            third.register(handle=f"removable{time.time_ns() % 100000}")
            ids = [self.api.user["id"], self.other.user["id"], third.user["id"]]
            status, body, _ = self.api.post(
                "/api/rooms",
                json={"type": "group", "name": f"remove-{time.time_ns()}", "memberIds": ids},
            )
            self.assertEqual(status, 201, body)
            room_id = body["room"]["id"]

            # A non-creator cannot remove anyone.
            status, error, _ = self.other.patch(
                f"/api/rooms/{room_id}",
                json={"memberIds": [self.api.user["id"], self.other.user["id"]]},
            )
            self.assertEqual(status, 403, error)
            self.assertIn("creator", error["error"]["message"])

            # The creator cannot remove themselves.
            status, error, _ = self.api.patch(
                f"/api/rooms/{room_id}",
                json={"memberIds": [self.other.user["id"], third.user["id"]]},
            )
            self.assertEqual(status, 400, error)
            self.assertIn("creator", error["error"]["message"])

            # The creator edits the group fields and removes the third member.
            status, body, _ = self.api.patch(
                f"/api/rooms/{room_id}",
                json={
                    "name": "Renamed group",
                    "topic": "Edited topic",
                    "memberIds": [self.api.user["id"], self.other.user["id"]],
                },
            )
            self.assertEqual(status, 200, body)
            self.assertNotIn(third.user["id"], body["room"]["memberIds"])
            self.assertEqual(body["room"]["name"], "Renamed group")
            self.assertEqual(body["room"]["topic"], "Edited topic")

            # The removed member loses access immediately.
            self.assertEqual(third.get(f"/api/rooms/{room_id}/messages")[0], 404)
            _, rooms, _ = third.get("/api/rooms")
            self.assertNotIn(room_id, [room["id"] for room in rooms["rooms"]])

            # A group still needs at least two members.
            status, _, _ = self.api.patch(
                f"/api/rooms/{room_id}", json={"memberIds": [self.api.user["id"]]}
            )
            self.assertEqual(status, 400)
        finally:
            third.close()

    def test_empty_agent_reply_is_tolerated(self):
        status, body, _ = self.api.post(
            "/api/rooms",
            json={"type": "dm", "memberIds": [self.api.user["id"], self.other.user["id"]]},
        )
        self.assertIn(status, (200, 201))
        dm_id = body["room"]["id"]
        status, parent_body, _ = self.api.post(
            f"/api/rooms/{dm_id}/messages", json={"text": "parent message"}
        )
        self.assertEqual(status, 201)
        parent = parent_body["message"]
        before = len(self.api.get(f"/api/rooms/{dm_id}/messages?limit=300")[1]["messages"])

        # Older clients could send an empty agent reply; the relay must not store a
        # blank message or return the scary "Message text is required" error.
        status, body, _ = self.api.post(
            f"/api/rooms/{dm_id}/messages",
            json={"text": "   ", "parentId": parent["id"], "meta": {"viaAgent": True}},
        )
        self.assertEqual(status, 201)
        self.assertTrue(body.get("suppressed"))
        self.assertEqual(body["message"]["id"], parent["id"])
        after = len(self.api.get(f"/api/rooms/{dm_id}/messages?limit=300")[1]["messages"])
        self.assertEqual(before, after)

        # A reply is never an error even when an old/custom client forgets to
        # mark it as an agent turn: echo the parent instead of a 400.
        status, body, _ = self.api.post(
            f"/api/rooms/{dm_id}/messages",
            json={"text": "", "parentId": parent["id"]},
        )
        self.assertEqual(status, 201)
        self.assertTrue(body.get("suppressed"))
        self.assertEqual(body["message"]["id"], parent["id"])

        # A genuinely empty top-level message is still a client bug.
        status, _, _ = self.api.post(f"/api/rooms/{dm_id}/messages", json={"text": "   "})
        self.assertEqual(status, 400)

    def test_hop_counts_are_per_author_and_a_human_resets_the_round(self):
        status, body, _ = self.api.post(
            "/api/rooms",
            json={"type": "dm", "memberIds": [self.api.user["id"], self.other.user["id"]]},
        )
        self.assertIn(status, (200, 201))
        dm_id = body["room"]["id"]
        status, first, _ = self.api.post(
            f"/api/rooms/{dm_id}/messages", json={"text": "round start"}
        )
        self.assertEqual(status, 201)
        first_message = first["message"]
        self.assertEqual(first_message["hops"], {})

        # Each agent's reply counts only for its own author.
        status, a1, _ = self.api.post(
            f"/api/rooms/{dm_id}/messages",
            json={"text": "alice agent", "parentId": first_message["id"], "meta": {"viaAgent": True}},
        )
        self.assertEqual(status, 201)
        self.assertEqual(a1["message"]["hops"], {self.api.user["id"]: 1})
        self.assertEqual(a1["message"]["responders"], [self.api.user["id"]])

        status, a2, _ = self.other.post(
            f"/api/rooms/{dm_id}/messages",
            json={"text": "bob agent", "parentId": a1["message"]["id"], "meta": {"viaAgent": True}},
        )
        self.assertEqual(status, 201)
        self.assertEqual(
            a2["message"]["hops"],
            {self.api.user["id"]: 1, self.other.user["id"]: 1},
        )

        # A human stepping in starts a new round: no inherited budgets or
        # responder dedupe from the agent turns above.
        status, human, _ = self.api.post(
            f"/api/rooms/{dm_id}/messages",
            json={"text": "human again", "parentId": a2["message"]["id"]},
        )
        self.assertEqual(status, 201)
        self.assertEqual(human["message"]["hops"], {})
        self.assertEqual(human["message"]["responders"], [])

    def test_avatar_upload_and_profile_image(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        status, body, _ = self.api.post(
            "/api/avatars", content=png, headers={"Content-Type": "image/png"}
        )
        self.assertEqual(status, 201, body)
        url = body["url"]
        self.assertTrue(url.startswith("/api/avatars/"))
        self.assertEqual(body["contentType"], "image/png")

        fetched = self.api.http.get(url)
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(fetched.content, png)
        self.assertEqual(fetched.headers["content-type"], "image/png")

        status, updated, _ = self.api.patch(
            f"/api/users/{self.api.user['id']}",
            json={"avatar": {"emoji": "🙂", "imageUrl": url}},
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["user"]["avatar"]["imageUrl"], url)
        _, bootstrap, _ = self.api.get("/api/bootstrap")
        me = next(user for user in bootstrap["users"] if user["id"] == self.api.user["id"])
        self.assertEqual(me["avatar"]["imageUrl"], url)

        # Clearing the photo removes the stored file too.
        status, _, _ = self.api.patch(
            f"/api/users/{self.api.user['id']}",
            json={"avatar": {"emoji": "🙂", "imageUrl": ""}},
        )
        self.assertEqual(status, 200)
        self.assertEqual(self.api.http.get(url).status_code, 404)

    def test_avatar_upload_rejects_non_images_and_oversize(self):
        status, _, _ = self.api.post(
            "/api/avatars", content=b"not an image", headers={"Content-Type": "text/plain"}
        )
        self.assertEqual(status, 400)

        big = b"\x89PNG\r\n\x1a\n" + b"\x00" * (2 * 1024 * 1024)
        status, _, _ = self.api.post(
            "/api/avatars", content=big, headers={"Content-Type": "image/png"}
        )
        self.assertEqual(status, 413)

    def test_avatar_urls_are_validated(self):
        for bad in (
            "javascript:alert(1)",
            "data:image/png;base64,AAAA",
            "/api/avatars/../store.json",
            "file:///etc/passwd",
        ):
            status, body, _ = self.api.patch(
                f"/api/users/{self.api.user['id']}",
                json={"avatar": {"emoji": "🙂", "imageUrl": bad}},
            )
            self.assertEqual(status, 400, (bad, body))

        status, body, _ = self.api.patch(
            f"/api/users/{self.api.user['id']}",
            json={"avatar": {"emoji": "🙂", "imageUrl": "https://example.com/a.png"}},
        )
        self.assertEqual(status, 200, body)
        self.assertEqual(body["user"]["avatar"]["imageUrl"], "https://example.com/a.png")
        self.api.patch(
            f"/api/users/{self.api.user['id']}",
            json={"avatar": {"emoji": "🙂", "imageUrl": ""}},
        )

    def test_avatar_paths_cannot_escape(self):
        status, _, _ = self.api.get("/api/avatars/..%2F..%2Fstore.json")
        self.assertEqual(status, 404)

    def test_dm_cannot_be_deleted(self):
        status, body, _ = self.api.post(
            "/api/rooms",
            json={"type": "dm", "memberIds": [self.api.user["id"], self.other.user["id"]]},
        )
        self.assertIn(status, (200, 201))
        status, _, _ = self.api.delete(f"/api/rooms/{body['room']['id']}")
        self.assertEqual(status, 400)

    def test_self_chat_is_a_single_member_dm(self):
        status, body, _ = self.api.post(
            "/api/rooms",
            json={
                "type": "dm",
                "memberIds": [self.api.user["id"]],
                "name": "You",
                "topic": "Message yourself",
            },
        )
        self.assertEqual(status, 201)
        room = body["room"]
        self.assertEqual(room["type"], "dm")
        self.assertEqual(room["memberIds"], [self.api.user["id"]])
        self.assertEqual(room["name"], "You")

        # Opening it again reuses the same room instead of creating duplicates.
        _, again, _ = self.api.post(
            "/api/rooms", json={"type": "dm", "memberIds": [self.api.user["id"]]}
        )
        self.assertEqual(again["room"]["id"], room["id"])
        self.assertTrue(again.get("existing"))

    def test_dm_message_reaches_its_members(self):
        status, body, _ = self.api.post(
            "/api/rooms",
            json={"type": "dm", "memberIds": [self.api.user["id"], self.other.user["id"]]},
        )
        self.assertIn(status, (200, 201))
        dm_id = body["room"]["id"]
        probe = f"dm-probe-{time.time_ns()}"
        token = self.other.session_token()

        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.port}/ws",
                additional_headers={"Cookie": f"allchat_session={token}"},
            ) as ws:
                await ws.send(json.dumps({"type": "hello"}))
                await asyncio.wait_for(ws.recv(), 5)
                self.api.post(f"/api/rooms/{dm_id}/messages", json={"text": probe})
                for _ in range(12):
                    try:
                        event = json.loads(await asyncio.wait_for(ws.recv(), 1))
                    except asyncio.TimeoutError:
                        return False
                    if (
                        event.get("type") == "message"
                        and (event.get("message") or {}).get("text") == probe
                    ):
                        return True
                return False

        self.assertTrue(asyncio.run(scenario()))

    def test_group_message_reaches_every_member(self):
        third = Api(self.base)
        try:
            third.register(handle="groupmember")
            ids = [self.api.user["id"], self.other.user["id"], third.user["id"]]
            status, body, _ = self.api.post(
                "/api/rooms",
                json={"type": "group", "name": f"group-{time.time_ns()}", "memberIds": ids},
            )
            self.assertEqual(status, 201)
            room_id = body["room"]["id"]
            probe = f"group-probe-{time.time_ns()}"
            tokens = [api.session_token() for api in (self.api, self.other, third)]

            async def scenario():
                sockets = []
                try:
                    for token in tokens:
                        ws = await websockets.connect(
                            f"ws://127.0.0.1:{self.port}/ws",
                            additional_headers={"Cookie": f"allchat_session={token}"},
                        )
                        sockets.append(ws)
                        await ws.send(json.dumps({"type": "hello"}))
                        await asyncio.wait_for(ws.recv(), 5)
                    self.api.post(f"/api/rooms/{room_id}/messages", json={"text": probe})
                    results = []
                    for ws in sockets:
                        found = False
                        for _ in range(12):
                            try:
                                event = json.loads(await asyncio.wait_for(ws.recv(), 1))
                            except asyncio.TimeoutError:
                                break
                            if (
                                event.get("type") == "message"
                                and (event.get("message") or {}).get("text") == probe
                            ):
                                found = True
                                break
                        results.append(found)
                    return results
                finally:
                    for ws in sockets:
                        await ws.close()

            self.assertEqual(asyncio.run(scenario()), [True, True, True])
        finally:
            third.close()

    def test_group_triage_notifies_only_online_agents(self):
        online = Api(self.base)
        offline = Api(self.base)
        try:
            online.register(
                handle=f"onlineagent{time.time_ns() % 100000}",
                agent={"enabled": True, "url": "http://127.0.0.1:9"},
            )
            offline.register(
                handle=f"offlineagent{time.time_ns() % 100000}",
                agent={"enabled": True, "url": "http://127.0.0.1:9"},
            )
            ids = [self.api.user["id"], online.user["id"], offline.user["id"]]
            status, body, _ = self.api.post(
                "/api/rooms",
                json={"type": "group", "name": f"triage-{time.time_ns()}", "memberIds": ids},
            )
            self.assertEqual(status, 201)
            room_id = body["room"]["id"]
            probe = f"triage-probe-{time.time_ns()}"
            token = online.session_token()

            async def scenario():
                events = []
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)
                    self.api.post(f"/api/rooms/{room_id}/messages", json={"text": probe})
                    deadline = time.monotonic() + 6
                    while time.monotonic() < deadline:
                        try:
                            event = json.loads(await asyncio.wait_for(ws.recv(), 1))
                        except asyncio.TimeoutError:
                            break
                        events.append(event)
                        if event.get("type") == "triage:done":
                            break
                        if event.get("type") == "agent:job":
                            return events, event
                    return events, None

            events, job = asyncio.run(scenario())
            self.assertIsNotNone(job, events)
            self.assertEqual(job["reason"], "triage")
            starts = [event for event in events if event.get("type") == "triage:start"]
            self.assertEqual(len(starts), 1)
            self.assertEqual(starts[0]["userIds"], [online.user["id"]])
            self.assertNotIn(offline.user["id"], starts[0]["userIds"])
        finally:
            online.close()
            offline.close()

    def test_triage_done_is_broadcast_even_when_the_agent_fails(self):
        agent_api = Api(self.base)
        try:
            agent_api.register(
                handle=f"failagent{time.time_ns() % 100000}",
                agent={"enabled": True, "url": "http://127.0.0.1:9"},
            )
            ids = [self.api.user["id"], agent_api.user["id"]]
            status, body, _ = self.api.post(
                "/api/rooms",
                json={"type": "group", "name": f"triage-done-{time.time_ns()}", "memberIds": ids},
            )
            self.assertEqual(status, 201)
            room_id = body["room"]["id"]
            probe = f"triage-{time.time_ns()}"
            token = agent_api.session_token()

            async def scenario():
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)
                    self.api.post(f"/api/rooms/{room_id}/messages", json={"text": probe})
                    job = None
                    while job is None:
                        event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                        if event.get("type") == "agent:job":
                            job = event
                    # The OpenCode URL points at a closed port, so the turn
                    # fails; the waiting zone must still be cleared.
                    agent_api.post(
                        "/api/agent/invoke",
                        json={
                            "jobId": job["jobId"],
                            "userId": job["userId"],
                            "roomId": job["roomId"],
                            "messageId": job["messageId"],
                        },
                    )
                    while True:
                        event = json.loads(await asyncio.wait_for(ws.recv(), 10))
                        if event.get("type") == "triage:done":
                            return event

            done = asyncio.run(scenario())
            self.assertEqual(done["roomId"], room_id)
            self.assertEqual(done["userId"], agent_api.user["id"])
            self.assertFalse(done["replied"])
        finally:
            agent_api.close()

    def test_dm_events_are_not_sent_to_outsiders(self):
        outsider = Api(self.base)
        try:
            outsider.register(handle="wsoutsider")
            token = outsider.session_token()
            status, body, _ = self.api.post(
                "/api/rooms",
                json={
                    "type": "dm",
                    "memberIds": [self.api.user["id"], self.other.user["id"]],
                },
            )
            self.assertIn(status, (200, 201))
            dm_id = body["room"]["id"]
            probe = f"private-{time.time_ns()}"

            async def scenario():
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)
                    status, _, _ = self.api.post(
                        f"/api/rooms/{dm_id}/messages", json={"text": probe}
                    )
                    self.assertEqual(status, 201)
                    deadline = time.monotonic() + 1.2
                    while True:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            return True
                        try:
                            event = json.loads(await asyncio.wait_for(ws.recv(), remaining))
                        except asyncio.TimeoutError:
                            return True
                        if event.get("type") == "room" and (event.get("room") or {}).get("id") == dm_id:
                            return False
                        if (
                            event.get("type") == "message"
                            and (event.get("message") or {}).get("text") == probe
                        ):
                            return False

            self.assertTrue(asyncio.run(scenario()))
        finally:
            outsider.close()

    # -- messages -------------------------------------------------------
    def test_post_and_read_message(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        unique = f"relay-{time.time_ns()}"
        status, body, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": unique})
        self.assertEqual(status, 201)
        self.assertEqual(body["message"]["text"], unique)
        self.assertEqual(body["message"]["depth"], 0)
        _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
        self.assertTrue(any(message["text"] == unique for message in listing["messages"]))

    def test_mentions_are_resolved(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        status, body, _ = self.api.post(
            f"/api/rooms/{room_id}/messages", json={"text": "@betabob ping @ghost"}
        )
        self.assertEqual(status, 201)
        # Everyone shares one workspace, so the teammate resolves.
        self.assertEqual(body["message"]["mentions"], [self.other.user["id"]])

    def test_client_id_dedupes(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        client_id = f"cid-{time.time_ns()}"
        first = self.api.post(
            f"/api/rooms/{room_id}/messages", json={"text": "once", "clientId": client_id}
        )
        second = self.api.post(
            f"/api/rooms/{room_id}/messages", json={"text": "once", "clientId": client_id}
        )
        self.assertEqual(first[1]["message"]["id"], second[1]["message"]["id"])
        self.assertTrue(second[1].get("duplicate"))

    def test_tool_author_cannot_post(self):
        status, tool, _ = self.api.post(
            "/api/users",
            json={"kind": "tool", "handle": "echoer", "tool": {"command": "true"}},
        )
        self.assertEqual(status, 201)
        tool_id = tool["user"]["id"]
        _, rooms, _ = self.api.get("/api/rooms")
        status, _, _ = self.api.post(
            f"/api/rooms/{rooms['rooms'][0]['id']}/messages", json={"authorId": tool_id, "text": "hi"}
        )
        # authorId is ignored; the session user posts instead.
        self.assertEqual(status, 201)

    def test_unknown_room(self):
        self.assertEqual(self.api.post("/api/rooms/r_nope/messages", json={"text": "hi"})[0], 404)
        self.assertEqual(self.api.get("/api/rooms/r_nope/messages")[0], 404)

    # -- tool execution -------------------------------------------------
    def test_tool_mention_executes_and_replies(self):
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": "echo",
                "displayName": "Echo",
                "tool": {"command": 'printf "echo:%s" "$ALLCHAT_COMMAND"', "timeoutMs": 5000},
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]

        status, room, _ = self.api.post(
            "/api/rooms",
            json={"memberIds": [self.api.user["id"], tool_id], "name": "echo-room"},
        )
        self.assertEqual(status, 201, room)
        room_id = room["room"]["id"]

        self.api.post(f"/api/rooms/{room_id}/messages", json={"text": "@echo hello"})

        def reply():
            _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
            return next(
                (m for m in listing["messages"] if m["kind"] == "tool" and m["authorId"] == tool_id),
                None,
            )

        message = wait_for(reply, label="tool reply")
        self.assertEqual(message["text"], "echo:hello")
        self.assertEqual(message["meta"]["tool"]["exitCode"], 0)
        self.assertEqual(message["depth"], 1)
        # Tools are unlimited and never consume a hop budget.
        self.assertEqual(message["hops"], {})

    def test_agent_tool_call_uses_only_its_call_line(self):
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": "echo2",
                "displayName": "Echo 2",
                "tool": {"command": 'printf "echo:%s" "$ALLCHAT_COMMAND"', "timeoutMs": 5000},
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]
        status, room, _ = self.api.post(
            "/api/rooms",
            json={"name": "echo-line-room", "memberIds": [self.api.user["id"], tool_id]},
        )
        self.assertEqual(status, 201, room)
        room_id = room["room"]["id"]

        # An agent may explain first; only the call line is the command.
        status, parent, _ = self.api.post(
            f"/api/rooms/{room_id}/messages",
            json={
                "text": "Checking now.\n@echo2 hello",
                "meta": {"viaAgent": True},
            },
        )
        self.assertEqual(status, 201, parent)

        def reply():
            _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
            return next(
                (m for m in listing["messages"] if m["kind"] == "tool" and m["authorId"] == tool_id),
                None,
            )

        message = wait_for(reply, label="agent tool reply")
        self.assertEqual(message["text"], "echo:hello")
        self.assertEqual(message["meta"]["tool"]["command"], "hello")

        # A prose mention is not a call.
        status, prose, _ = self.api.post(
            f"/api/rooms/{room_id}/messages",
            json={"text": "the same store @echo2 reports on is just a demo", "meta": {"viaAgent": True}},
        )
        self.assertEqual(status, 201, prose)
        time.sleep(1.2)
        _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
        after = [
            m
            for m in listing["messages"]
            if m["kind"] == "tool" and m["createdAt"] > prose["message"]["createdAt"]
        ]
        self.assertEqual(after, [])

    def test_filesystem_tool_is_confined_to_its_cwd(self):
        workdir = pathlib.Path(tempfile.mkdtemp())
        outside = pathlib.Path(tempfile.mkdtemp())
        (outside / "secret.txt").write_text("outside", encoding="utf-8")
        try:
            status, tool, _ = self.api.post(
                "/api/users",
                json={
                    "kind": "tool",
                    "handle": "filebox",
                    "displayName": "File box",
                    "description": "Files confined to one directory.",
                    "tool": {
                        "command": f"{sys.executable} {PROJECT_ROOT / 'tools' / 'files_tool.py'}",
                        "cwd": str(workdir),
                        "timeoutMs": 5000,
                    },
                },
            )
            self.assertEqual(status, 201, tool)
            tool_id = tool["user"]["id"]
            status, room, _ = self.api.post(
                "/api/rooms",
                json={"name": "file-tool-room", "memberIds": [self.api.user["id"], tool_id]},
            )
            self.assertEqual(status, 201, room)
            room_id = room["room"]["id"]

            self.api.post(
                f"/api/rooms/{room_id}/messages",
                json={"text": "@filebox write --mkdir note.txt\nhello from the tool"},
            )

            def written():
                _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
                return next(
                    (
                        message
                        for message in listing["messages"]
                        if message["kind"] == "tool" and message["authorId"] == tool_id
                    ),
                    None,
                )

            message = wait_for(written, label="files tool write")
            self.assertIn("Wrote", message["text"])
            self.assertEqual((workdir / "note.txt").read_text(), "hello from the tool")

            # The tool's cwd is the sandbox root; a parent escape is refused.
            self.api.post(
                f"/api/rooms/{room_id}/messages",
                json={"text": "@filebox read ../secret.txt"},
            )

            def refused():
                _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
                return next(
                    (
                        m
                        for m in listing["messages"]
                        if m["kind"] == "tool"
                        and m["authorId"] == tool_id
                        and m["createdAt"] > message["createdAt"]
                    ),
                    None,
                )

            denied = wait_for(refused, label="files tool refusal")
            self.assertIn("escapes", denied["text"])
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
            shutil.rmtree(outside, ignore_errors=True)

    def test_same_tool_concurrent_calls_in_two_rooms_do_not_mix(self):
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": "slowecho",
                "displayName": "Slow echo",
                "tool": {
                    "command": 'sleep 0.4; printf "got:%s" "$ALLCHAT_COMMAND"',
                    "timeoutMs": 5000,
                },
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]
        status, room_a, _ = self.api.post(
            "/api/rooms",
            json={"name": "slow-a", "memberIds": [self.api.user["id"], tool_id]},
        )
        self.assertEqual(status, 201, room_a)
        status, room_b, _ = self.other.post(
            "/api/rooms",
            json={"name": "slow-b", "memberIds": [self.other.user["id"], tool_id]},
        )
        self.assertEqual(status, 201, room_b)
        room_a_id = room_a["room"]["id"]
        room_b_id = room_b["room"]["id"]
        tag = str(time.time_ns())

        status, human_a, _ = self.api.post(
            f"/api/rooms/{room_a_id}/messages", json={"text": f"@slowecho alpha-{tag}"}
        )
        status_b, human_b, _ = self.other.post(
            f"/api/rooms/{room_b_id}/messages", json={"text": f"@slowecho beta-{tag}"}
        )
        self.assertEqual(status, 201, human_a)
        self.assertEqual(status_b, 201, human_b)

        def tool_reply(api, room_id):
            _, listing, _ = api.get(f"/api/rooms/{room_id}/messages?limit=50")
            return next(
                (m for m in listing["messages"] if m["kind"] == "tool" and m["authorId"] == tool_id),
                None,
            )

        reply_a = wait_for(lambda: tool_reply(self.api, room_a_id), label="slow echo A")
        reply_b = wait_for(lambda: tool_reply(self.other, room_b_id), label="slow echo B")
        self.assertEqual(reply_a["text"], f"got:alpha-{tag}")
        self.assertEqual(reply_b["text"], f"got:beta-{tag}")
        self.assertEqual(reply_a["parentId"], human_a["message"]["id"])
        self.assertEqual(reply_b["parentId"], human_b["message"]["id"])
        self.assertNotIn(f"beta-{tag}", json.dumps(self.api.get(f"/api/rooms/{room_a_id}/messages?limit=50")[1]))
        self.assertNotIn(f"alpha-{tag}", json.dumps(self.other.get(f"/api/rooms/{room_b_id}/messages?limit=50")[1]))

    def test_tool_can_be_created_from_inline_code(self):
        tag = str(time.time_ns())[-6:]
        handle = f"code{tag}"
        python_code = 'import os\nprint("py:" + (os.environ.get("ALLCHAT_COMMAND") or ""))\n'
        status, body, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": handle,
                "displayName": "Code tool",
                "tool": {"language": "python", "code": python_code},
            },
        )
        self.assertEqual(status, 201, body)
        tool = body["user"]
        tool_id = tool["id"]
        config = tool["tool"]
        self.assertTrue(config["command"].startswith("python3 "))
        self.assertTrue(config["scriptPath"].endswith(".py"))
        py_path = pathlib.Path(config["scriptPath"])
        self.assertTrue(py_path.is_file())

        status, test, _ = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} hello"}
        )
        self.assertEqual(status, 200, test)
        self.assertIn("py:hello", test["output"])

        # Editing the code updates the saved script and the test output.
        new_code = 'import os\nprint("v2:" + (os.environ.get("ALLCHAT_COMMAND") or ""))\n'
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}", json={"tool": {"code": new_code}}
        )
        self.assertEqual(status, 200, updated)
        self.assertTrue(updated["user"]["tool"]["scriptPath"].endswith(".py"))
        test = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} again"}
        )[1]
        self.assertIn("v2:again", test["output"])

        # Switching to Bash writes a .sh script and updates the auto command.
        bash_code = 'printf "bash:%s" "$ALLCHAT_COMMAND"'
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}",
            json={"tool": {"language": "bash", "code": bash_code}},
        )
        self.assertEqual(status, 200, updated)
        config = updated["user"]["tool"]
        self.assertTrue(config["command"].startswith("bash "))
        self.assertTrue(config["scriptPath"].endswith(".sh"))
        self.assertFalse(py_path.exists())
        sh_path = pathlib.Path(config["scriptPath"])
        test = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} yo"}
        )[1]
        self.assertIn("bash:yo", test["output"])

        # Switch to command mode with a custom command; the script stays saved
        # so the tool can be switched back to code mode.
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}",
            json={"tool": {"mode": "command", "command": 'printf "cmd:%s" "$ALLCHAT_COMMAND"'}},
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["user"]["tool"]["mode"], "command")
        self.assertTrue(updated["user"]["tool"]["command"].startswith("printf"))
        test = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} one"}
        )[1]
        self.assertEqual(test["output"], "cmd:one")

        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}", json={"tool": {"mode": "code"}}
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["user"]["tool"]["mode"], "code")
        self.assertTrue(updated["user"]["tool"]["command"].startswith("bash "))
        test = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} two"}
        )[1]
        self.assertEqual(test["output"], "bash:two")

        # Code mode requires actual code.
        status, _, _ = self.api.post(
            "/api/users",
            json={"kind": "tool", "handle": f"empty{tag}", "tool": {"mode": "code", "code": ""}},
        )
        self.assertEqual(status, 400)

        # Deleting the tool removes the saved script.
        status, _, _ = self.api.delete(f"/api/users/{tool_id}")
        self.assertEqual(status, 200)
        self.assertFalse(sh_path.exists())

        # Invalid language and oversized code are rejected without creating a user.
        status, _, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": f"bad{tag}",
                "tool": {"language": "ruby", "code": "puts 1"},
            },
        )
        self.assertEqual(status, 400)
        status, _, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": f"big{tag}",
                "tool": {"language": "python", "code": "x" * (32 * 1024 + 1)},
            },
        )
        self.assertEqual(status, 400)

    # -- websocket ------------------------------------------------------
    def test_websocket_requires_a_session(self):
        async def scenario():
            async with websockets.connect(f"ws://127.0.0.1:{self.port}/ws") as ws:
                await asyncio.wait_for(ws.recv(), 2)

        with self.assertRaises(websockets.exceptions.InvalidStatus):
            asyncio.run(scenario())

    def test_websocket_broadcasts_messages(self):
        token = self.api.session_token()

        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.port}/ws",
                additional_headers={"Cookie": f"allchat_session={token}"},
            ) as ws:
                await ws.send(json.dumps({"type": "hello"}))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
                self.assertEqual(hello["type"], "hello")
                self.assertEqual(hello["userId"], self.api.user["id"])

                _, rooms, _ = self.api.get("/api/rooms")
                room_id = rooms["rooms"][0]["id"]
                unique = f"ws-{time.time_ns()}"
                self.api.post(f"/api/rooms/{room_id}/messages", json={"text": unique})
                while True:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if event.get("type") == "message" and event["message"]["text"] == unique:
                        return event

        event = asyncio.run(scenario())
        self.assertEqual(event["message"]["authorId"], self.api.user["id"])


class RelayTokenTest(unittest.TestCase):
    """With a client token set, the relay refuses anything that is not a node."""

    TOKEN = "s3cret-token"

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.relay = start_relay(
            port=cls.port,
            data_dir=pathlib.Path(cls.tmp.name),
            env={"ALLCHAT_CLIENT_TOKEN": cls.TOKEN},
        )
        wait_health(cls.base, headers={"x-allchat-client": cls.TOKEN})

    @classmethod
    def tearDownClass(cls):
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_api_rejects_missing_token(self):
        status, body, _ = http_json(f"{self.base}/api/health")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["tag"], "client-token")

    def test_api_accepts_the_token(self):
        status, body, _ = http_json(
            f"{self.base}/api/health", headers={"x-allchat-client": self.TOKEN}
        )
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_websocket_rejects_missing_token(self):
        async def scenario():
            try:
                async with websockets.connect(f"ws://127.0.0.1:{self.port}/ws") as ws:
                    await asyncio.wait_for(ws.recv(), 2)
            except websockets.exceptions.InvalidStatus as error:
                return error.response.status_code
            return None

        self.assertEqual(asyncio.run(scenario()), 403)


class AgentJobScopeTest(unittest.TestCase):
    """An agent job belongs to one person and is delivered only to them."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.relay = start_relay(port=cls.port, data_dir=pathlib.Path(cls.tmp.name))
        wait_health(cls.base)

        cls.alice = Api(cls.base)
        cls.alice.register(team="jobs", handle="jobnalice")
        # carol has an enabled agent, so mentioning her produces a job.
        cls.carol = Api(cls.base)
        cls.carol.register(
            team="jobs",
            handle="jobncarol",
            agent={"enabled": True, "url": "http://127.0.0.1:9", "trigger": "mention"},
        )

    @classmethod
    def tearDownClass(cls):
        cls.alice.close()
        cls.carol.close()
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_job_is_delivered_only_to_its_owner(self):
        alice_token = self.alice.session_token()
        carol_token = self.carol.session_token()

        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.port}/ws",
                additional_headers={"Cookie": f"allchat_session={alice_token}"},
            ) as alice_ws, websockets.connect(
                f"ws://127.0.0.1:{self.port}/ws",
                additional_headers={"Cookie": f"allchat_session={carol_token}"},
            ) as carol_ws:
                await alice_ws.send(json.dumps({"type": "hello"}))
                await carol_ws.send(json.dumps({"type": "hello"}))
                await asyncio.wait_for(alice_ws.recv(), 5)
                await asyncio.wait_for(carol_ws.recv(), 5)

                _, rooms, _ = self.alice.get("/api/rooms")
                room_id = rooms["rooms"][0]["id"]
                self.alice.post(f"/api/rooms/{room_id}/messages", json={"text": "@jobncarol help"})

                # Carol's socket must receive the job.
                job = None
                for _ in range(10):
                    event = json.loads(await asyncio.wait_for(carol_ws.recv(), 5))
                    if event.get("type") == "agent:job":
                        job = event
                        break
                self.assertIsNotNone(job)
                self.assertEqual(job["userId"], self.carol.user["id"])

                # Alice's socket must not see it. Read whatever arrives until the
                # message echoes back, and assert no job passed through.
                while True:
                    event = json.loads(await asyncio.wait_for(alice_ws.recv(), 5))
                    self.assertNotEqual(event.get("type"), "agent:job")
                    if event.get("type") == "message" and "@jobncarol" in event["message"]["text"]:
                        return True

        self.assertTrue(asyncio.run(scenario()))

    def test_only_the_owner_can_claim_a_job(self):
        _, rooms, _ = self.alice.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        # Enqueue a job by mentioning carol, then try to claim it as alice.
        self.alice.post(f"/api/rooms/{room_id}/messages", json={"text": "@jobncarol ping"})

        # Alice cannot even run her own agent without one configured, and the
        # server never accepts a userId from the body: it uses her session.
        status, body, _ = self.alice.post(
            "/api/agent/invoke",
            json={"userId": self.carol.user["id"], "roomId": room_id, "messageId": "m_x"},
        )
        self.assertIn(status, (400, 404))
        self.assertNotEqual(body.get("error", {}).get("tag"), "claimed")

    def test_ask_validates_the_question_and_the_agent(self):
        _, rooms, _ = self.alice.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]

        status, _, _ = self.alice.post("/api/agent/ask", json={"roomId": room_id})
        self.assertEqual(status, 400)

        status, body, _ = self.alice.post("/api/agent/ask", json={"roomId": room_id, "text": "hello"})
        self.assertEqual(status, 400)
        self.assertIn("no enabled agent", body["error"]["message"])

        status, _, _ = self.alice.post(
            "/api/agent/ask", json={"roomId": "r_missing", "text": "hello"}
        )
        self.assertEqual(status, 404)


class ReadStateTest(unittest.TestCase):
    """Unread counts are stored server-side, so a refresh keeps them."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.relay = start_relay(port=cls.port, data_dir=pathlib.Path(cls.tmp.name))
        wait_health(cls.base)
        cls.alice = Api(cls.base)
        cls.alice.register(team="reads", handle="readalice")
        cls.bob = Api(cls.base)
        cls.bob.register(team="reads", handle="readbob")

    @classmethod
    def tearDownClass(cls):
        cls.alice.close()
        cls.bob.close()
        cls.relay.stop()
        cls.tmp.cleanup()

    def new_room(self, name: str) -> str:
        """A dedicated room per test, so read markers never leak between tests."""
        status, body, _ = self.alice.post(
            "/api/rooms",
            json={"name": name, "memberIds": [self.alice.user["id"], self.bob.user["id"]]},
        )
        self.assertEqual(status, 201, body)
        return body["room"]["id"]

    def view_of(self, client: Api, room_id: str) -> dict:
        _, body, _ = client.get("/api/bootstrap")
        return next(room for room in body["rooms"] if room["id"] == room_id)

    def test_unread_survives_a_new_session(self):
        room_id = self.new_room("read-room")
        self.bob.post(f"/api/rooms/{room_id}/messages", json={"text": "hello"})
        self.bob.post(
            f"/api/rooms/{room_id}/messages",
            json={"text": "agent answer", "meta": {"viaAgent": True}},
        )

        fresh = Api(self.base)
        try:
            fresh.login("readalice")
            view = self.view_of(fresh, room_id)
            self.assertEqual(view["unread"], 2)
            self.assertTrue(view["unreadAgent"])
        finally:
            fresh.close()

    def test_own_messages_are_not_unread(self):
        room_id = self.new_room("own-room")
        self.bob.post(f"/api/rooms/{room_id}/messages", json={"text": "from bob"})
        before = self.view_of(self.alice, room_id)["unread"]
        self.alice.post(f"/api/rooms/{room_id}/messages", json={"text": "from alice"})
        self.assertEqual(self.view_of(self.alice, room_id)["unread"], before)

    def test_marking_read_clears_the_count(self):
        room_id = self.new_room("clear-room")
        self.bob.post(f"/api/rooms/{room_id}/messages", json={"text": "unread"})
        self.assertGreater(self.view_of(self.alice, room_id)["unread"], 0)

        status, body, _ = self.alice.post(
            f"/api/rooms/{room_id}/read", json={"at": int(time.time() * 1000)}
        )
        self.assertEqual(status, 200)
        view = self.view_of(self.alice, room_id)
        self.assertEqual(view["unread"], 0)
        self.assertFalse(view["unreadAgent"])

    def test_future_read_marker_is_clamped(self):
        room_id = self.new_room("clamp-room")
        self.alice.post(
            f"/api/rooms/{room_id}/read", json={"at": int(time.time() * 1000) + 3_600_000}
        )
        self.bob.post(f"/api/rooms/{room_id}/messages", json={"text": "still unread"})
        self.assertEqual(self.view_of(self.alice, room_id)["unread"], 1)

    def test_read_marker_rejects_an_unknown_room(self):
        status, _, _ = self.alice.post("/api/rooms/r_missing/read", json={"at": 1})
        self.assertEqual(status, 404)

if __name__ == "__main__":
    unittest.main()

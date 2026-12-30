"""End-to-end tests against a real relay: auth, tenancy, messages, tools, WS."""

from __future__ import annotations

import asyncio
import http.server
import json
import pathlib
import shutil
import sys
import tempfile
import threading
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
    start_client,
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
        cls.client_port = free_port()
        cls.relay_base = f"http://127.0.0.1:{cls.port}"
        cls.base = f"http://127.0.0.1:{cls.client_port}"
        cls.relay = start_relay(port=cls.port, data_dir=cls.data_dir / "relay")
        wait_health(cls.relay_base)
        cls.client = start_client(
            port=cls.client_port,
            relay=cls.relay_base,
            data_dir=cls.data_dir / "client",
        )
        wait_for(
            lambda: http_json(f"{cls.base}/__client")[1].get("ok"),
            label="client node",
        )

        cls.api = Api(cls.base)
        cls.api.register(team="alpha", handle="alphaalice", displayName="Alice A", role="Engineer")
        cls.other = Api(cls.base)
        cls.other.register(team="beta", handle="betabob", displayName="Bob B")

    @classmethod
    def tearDownClass(cls):
        cls.api.close()
        cls.other.close()
        cls.client.stop()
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

    def test_group_triage_events_are_broadcast_to_the_room(self):
        agent_api = Api(self.base)
        try:
            agent_api.register(
                handle=f"onlineagent{time.time_ns() % 100000}",
                agent={"enabled": True, "url": "http://127.0.0.1:9"},
            )
            ids = [self.api.user["id"], agent_api.user["id"]]
            status, body, _ = self.api.post(
                "/api/rooms",
                json={"type": "group", "name": f"triage-{time.time_ns()}", "memberIds": ids},
            )
            self.assertEqual(status, 201)
            room_id = body["room"]["id"]
            probe = f"triage-probe-{time.time_ns()}"
            token = self.api.session_token()

            async def scenario():
                events = []
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)
                    self.api.post(f"/api/rooms/{room_id}/messages", json={"text": probe})
                    deadline = time.monotonic() + 8
                    while time.monotonic() < deadline:
                        try:
                            event = json.loads(await asyncio.wait_for(ws.recv(), 1))
                        except asyncio.TimeoutError:
                            break
                        events.append(event)
                        if event.get("type") == "triage:done":
                            break
                    return events

            events = asyncio.run(scenario())
            starts = [event for event in events if event.get("type") == "triage:start"]
            self.assertEqual(len(starts), 1)
            self.assertIn(agent_api.user["id"], starts[0]["userIds"])
            done = [event for event in events if event.get("type") == "triage:done"]
            self.assertTrue(done)
            self.assertEqual(done[0]["userId"], agent_api.user["id"])
            self.assertFalse(done[0]["replied"])
        finally:
            agent_api.close()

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
            token = self.api.session_token()

            async def scenario():
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)
                    self.api.post(f"/api/rooms/{room_id}/messages", json={"text": probe})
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
    def test_clear_room_history(self):
        tag = str(time.time_ns())[-6:]
        status, body, _ = self.api.post(
            "/api/rooms",
            json={
                "type": "group",
                "name": f"clearable-{tag}",
                "memberIds": [self.api.user["id"], self.other.user["id"]],
            },
        )
        self.assertEqual(status, 201, body)
        room_id = body["room"]["id"]
        self.api.post(f"/api/rooms/{room_id}/messages", json={"text": "first"})
        self.other.post(f"/api/rooms/{room_id}/messages", json={"text": "second"})
        _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
        self.assertEqual(len(listing["messages"]), 2)

        # Any effective member can clear the room history for everyone.
        status, cleared, _ = self.other.delete(f"/api/rooms/{room_id}/messages")
        self.assertEqual(status, 200, cleared)
        self.assertTrue(cleared["ok"])
        _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
        self.assertEqual(listing["messages"], [])
        _, rooms, _ = self.other.get("/api/rooms")
        room = next(item for item in rooms["rooms"] if item["id"] == room_id)
        self.assertIsNone(room["lastMessage"])

        # The conversation itself stays usable after clearing.
        status, _, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": "fresh"})
        self.assertEqual(status, 201)
        _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
        self.assertEqual([m["text"] for m in listing["messages"]], ["fresh"])

        # Outsiders cannot clear a room they do not belong to.
        outsider = Api(self.base)
        try:
            outsider.register(handle=f"clearout{tag}")
            self.assertEqual(outsider.delete(f"/api/rooms/{room_id}/messages")[0], 404)
        finally:
            outsider.close()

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

    def test_default_tool_templates_are_listed(self):
        status, body, _ = self.api.get("/api/tool-templates")
        self.assertEqual(status, 200, body)
        templates = {item["id"]: item for item in body["templates"]}
        for template_id in ("files", "pg", "redis", "ci", "ops"):
            self.assertIn(template_id, templates)
            template = templates[template_id]
            self.assertRegex(template["handle"], r"^[a-z0-9][a-z0-9_-]{1,31}$")
            self.assertTrue(template["displayName"])
            self.assertTrue(template["description"])
            tool = template["tool"]
            self.assertEqual(tool["mode"], "code")
            self.assertEqual(tool["language"], "python")
            self.assertIn("ALLCHAT_COMMAND", tool["code"])
            self.assertGreater(len(tool["code"]), 100)
        self.assertEqual(templates["pg"]["tool"]["env"]["PGDATABASE"], "allchat_demo")
        self.assertEqual(templates["redis"]["tool"]["env"]["REDIS_PORT"], "6379")
        self.assertEqual(templates["files"]["tool"]["env"], {})

        # The suggested handle is unique, and a tool can be created from the
        # template as a starting point then customized by its new owner.
        files = templates["files"]
        status, created, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": files["handle"],
                "displayName": "My Filesystem",
                "role": files["role"],
                "description": files["description"],
                "tool": {
                    "mode": "code",
                    "language": "python",
                    "code": files["tool"]["code"],
                    "timeoutMs": files["tool"]["timeoutMs"],
                },
            },
        )
        self.assertEqual(status, 201, created)
        self.assertEqual(created["user"]["handle"], files["handle"])
        self.assertEqual(created["user"]["tool"]["code"], files["tool"]["code"])

        # A fresh listing suggests a new non-colliding handle.
        _, again, _ = self.api.get("/api/tool-templates")
        new_files = next(item for item in again["templates"] if item["id"] == "files")
        self.assertNotEqual(new_files["handle"], files["handle"])

    def test_tool_env_is_configurable_and_passed(self):
        tag = str(time.time_ns())[-6:]
        handle = f"envtool{tag}"
        status, body, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": handle,
                "displayName": "Env tool",
                "tool": {
                    "command": 'printf "%s:%s" "$MY_HOST" "$MY_PORT"',
                    "env": {"MY_HOST": "db.local", "MY_PORT": "5433"},
                },
            },
        )
        self.assertEqual(status, 201, body)
        tool_id = body["user"]["id"]
        self.assertEqual(body["user"]["tool"]["env"], {"MY_HOST": "db.local", "MY_PORT": "5433"})

        test = self.api.post(f"/api/tools/{tool_id}/test", json={"text": "help"})[1]
        self.assertEqual(test["output"], "db.local:5433")
        self.assertEqual(test["result"]["exitCode"], 0)

        # Customizing the config persists and changes execution.
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}",
            json={"tool": {"env": {"MY_HOST": "cache.internal", "MY_PORT": "6380"}}},
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["user"]["tool"]["env"], {"MY_HOST": "cache.internal", "MY_PORT": "6380"})
        test = self.api.post(f"/api/tools/{tool_id}/test", json={"text": "help"})[1]
        self.assertEqual(test["output"], "cache.internal:6380")

        # Patching unrelated fields keeps the saved env.
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}", json={"tool": {"timeoutMs": 9000}}
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["user"]["tool"]["env"]["MY_HOST"], "cache.internal")

        # Invalid names, overly long values and reserved ALLCHAT_* are rejected.
        for bad_env in (
            {"1BAD": "x"},
            {"BAD-NAME": "x"},
            {"ALLCHAT_COMMAND": "x"},
            {"OK": "x" * 2001},
        ):
            status, bad, _ = self.api.patch(
                f"/api/users/{tool_id}", json={"tool": {"env": bad_env}}
            )
            self.assertEqual(status, 400, (bad_env, bad))

    def test_message_text_limit_is_1mb(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        # Messages beyond the old 20k cap are accepted up to 1 MB of UTF-8 text.
        long_text = "a" * 30_000
        status, body, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": long_text})
        self.assertEqual(status, 201, body)
        self.assertEqual(len(body["message"]["text"]), 30_000)
        one_mb = "b" * (1024 * 1024)
        status, body, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": one_mb})
        self.assertEqual(status, 201, body)
        self.assertEqual(len(body["message"]["text"]), 1024 * 1024)
        # One byte over the limit is rejected with a clear 413 error.
        over = "c" * (1024 * 1024 + 1)
        status, body, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": over})
        self.assertEqual(status, 413)
        self.assertEqual(body["error"]["tag"], "message-too-long")
        # The limit is bytes, not characters: multibyte text counts by UTF-8 size.
        multibyte = "é" * 600_000
        status, body, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": multibyte})
        self.assertEqual(status, 413)
        self.assertEqual(body["error"]["tag"], "message-too-long")

    def test_image_upload_is_excluded_from_message_limit(self):
        # A >1 MB image is still accepted by the avatar upload endpoint (2 MB cap).
        big = b"\x89PNG\r\n\x1a\n" + b"\x00" * (1536 * 1024)
        status, body, _ = self.api.post(
            "/api/avatars", content=big, headers={"Content-Type": "image/png"}
        )
        self.assertEqual(status, 201, body)
        self.assertTrue(body["url"].startswith("/api/avatars/"))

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

    def test_tools_are_private_to_their_owner(self):
        tag = str(time.time_ns())[-6:]
        handle = f"owned{tag}"
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": handle,
                "displayName": "Owned tool",
                "tool": {"command": 'printf "owned"'},
            },
        )
        self.assertEqual(status, 201, tool)
        self.assertEqual(tool["user"]["ownerId"], self.api.user["id"])
        tool_id = tool["user"]["id"]

        # My tool list includes it; Bob's list/bootstrap do not.
        _, mine, _ = self.api.get("/api/users")
        self.assertIn(tool_id, [user["id"] for user in mine["users"]])
        _, theirs, _ = self.other.get("/api/users")
        self.assertNotIn(tool_id, [user["id"] for user in theirs["users"]])
        _, theirs_boot, _ = self.other.get("/api/bootstrap")
        self.assertNotIn(tool_id, [user["id"] for user in theirs_boot["users"]])

        # Bob cannot edit, test or delete my tool.
        self.assertEqual(
            self.other.patch(f"/api/users/{tool_id}", json={"tool": {"command": "true"}})[0],
            404,
        )
        self.assertEqual(
            self.other.post(f"/api/tools/{tool_id}/test", json={"text": "hi"})[0], 404
        )
        self.assertEqual(self.other.delete(f"/api/users/{tool_id}")[0], 404)

        # Mixing a human and a tool in one group is rejected, even for the owner.
        status, error, _ = self.api.post(
            "/api/rooms",
            json={
                "name": f"mix-tool-{tag}",
                "memberIds": [self.api.user["id"], tool_id],
            },
        )
        self.assertEqual(status, 400, error)
        self.assertIn("never a mix", error["error"]["message"])

        # Bob cannot add Alice's tool to a tool group.
        status, error, _ = self.other.post(
            "/api/rooms", json={"name": f"steal-{tag}", "memberIds": [tool_id]}
        )
        self.assertEqual(status, 403, error)

        # The owner creates a tool-only group; Bob cannot see or read it.
        status, room, _ = self.api.post(
            "/api/rooms", json={"name": f"owned-room-{tag}", "memberIds": [tool_id]}
        )
        self.assertEqual(status, 201, room)
        room_id = room["room"]["id"]
        self.assertEqual(room["room"]["memberIds"], [tool_id])
        _, bob_rooms, _ = self.other.get("/api/rooms")
        self.assertNotIn(room_id, [item["id"] for item in bob_rooms["rooms"]])
        self.assertEqual(self.other.get(f"/api/rooms/{room_id}/messages")[0], 404)

        # Bob mentioning the private handle in a shared room does not resolve it.
        status, shared, _ = self.api.post(
            "/api/rooms",
            json={
                "name": f"shared-{tag}",
                "memberIds": [self.api.user["id"], self.other.user["id"]],
            },
        )
        self.assertEqual(status, 201, shared)
        status, message, _ = self.other.post(
            f"/api/rooms/{shared['room']['id']}/messages",
            json={"text": f"@{handle} hello"},
        )
        self.assertEqual(status, 201, message)
        self.assertEqual(message["message"]["mentions"], [])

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
            json={"memberIds": [tool_id], "name": "echo-room"},
        )
        self.assertEqual(status, 201, room)
        self.assertEqual(room["room"]["memberIds"], [tool_id])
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

    def test_single_tool_conversation_auto_accepts_without_mention(self):
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": "autotool",
                "displayName": "Auto tool",
                "tool": {
                    "command": 'printf "auto:%s" "$ALLCHAT_COMMAND"',
                    "timeoutMs": 5000,
                },
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]
        status, room, _ = self.api.post(
            "/api/rooms",
            json={"name": "Auto tool", "memberIds": [tool_id]},
        )
        self.assertEqual(status, 201, room)
        room_id = room["room"]["id"]

        # No @mention: in a one-to-one tool conversation the tool runs anyway.
        status, sent, _ = self.api.post(
            f"/api/rooms/{room_id}/messages",
            json={"text": "hello world"},
        )
        self.assertEqual(status, 201, sent)

        def reply():
            _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
            return next(
                (
                    m
                    for m in listing["messages"]
                    if m["kind"] == "tool" and m["authorId"] == tool_id
                ),
                None,
            )

        message = wait_for(reply, label="auto tool reply")
        self.assertEqual(message["text"], "auto:hello world")
        self.assertEqual(message["parentId"], sent["message"]["id"])
        self.assertEqual(message["meta"]["tool"]["command"], "hello world")

    def test_single_tool_room_agent_loop_wakes_only_for_agent_calls(self):
        tag = str(time.time_ns())[-6:]
        handle = f"loop{tag}"
        owner = Api(self.base)
        try:
            owner.register(
                handle=f"loopowner{tag}",
                agent={"enabled": True, "url": "http://127.0.0.1:9", "trigger": "mention"},
            )
            status, tool, _ = owner.post(
                "/api/users",
                json={
                    "kind": "tool",
                    "handle": handle,
                    "displayName": "Loop echo",
                    "tool": {
                        "command": 'printf "echo:%s" "$ALLCHAT_COMMAND"',
                        "timeoutMs": 5000,
                    },
                },
            )
            self.assertEqual(status, 201, tool)
            tool_id = tool["user"]["id"]
            status, room, _ = owner.post(
                "/api/rooms",
                json={"name": f"loop-room-{tag}", "memberIds": [tool_id]},
            )
            self.assertEqual(status, 201, room)
            room_id = room["room"]["id"]
            owner_id = owner.user["id"]
            token = owner.session_token()

            async def scenario():
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)

                    async def wait_until(predicate, timeout=6.0):
                        events = []
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            remaining = max(0.05, deadline - time.monotonic())
                            try:
                                raw = await asyncio.wait_for(ws.recv(), min(1.0, remaining))
                            except asyncio.TimeoutError:
                                continue
                            event = json.loads(raw)
                            events.append(event)
                            if predicate(event, events):
                                return events
                        raise AssertionError(f"timeout; last events={events[-5:]}")

                    async def assert_no_event(predicate, timeout=0.6):
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            remaining = deadline - time.monotonic()
                            try:
                                raw = await asyncio.wait_for(ws.recv(), max(0.05, remaining))
                            except asyncio.TimeoutError:
                                return
                            event = json.loads(raw)
                            if predicate(event):
                                raise AssertionError(f"unexpected event: {event}")

                    # 1. Human message -> tool runs, no agent:job is delivered.
                    status, human_sent, _ = owner.post(
                        f"/api/rooms/{room_id}/messages", json={"text": "human one"}
                    )
                    self.assertEqual(status, 201)
                    human_id = human_sent["message"]["id"]
                    events = await wait_until(
                        lambda event, _: event.get("type") == "message"
                        and event["message"].get("kind") == "tool"
                        and event["message"].get("parentId") == human_id
                    )
                    self.assertFalse(any(e.get("type") == "agent:error" or (e.get("type") == "agent:typing" and e.get("kind") == "agent") for e in events))
                    await assert_no_event(lambda event: event.get("type") == "agent:error" or (event.get("type") == "agent:typing" and event.get("kind") == "agent"))

                    # 2. Agent calls tool with @handle -> tool reply wakes agent.
                    status, agent_sent, _ = owner.post(
                        f"/api/rooms/{room_id}/messages",
                        json={
                            "text": f"Checking.\n@{handle} second",
                            "meta": {"viaAgent": True},
                        },
                    )
                    self.assertEqual(status, 201)
                    agent_id = agent_sent["message"]["id"]
                    events = await wait_until(
                        lambda event, _: event.get("type") == "agent:error"
                        and event.get("userId") == owner_id
                    )
                    tool_reply = next(
                        event["message"]
                        for event in events
                        if event.get("type") == "message"
                        and event["message"].get("kind") == "tool"
                        and event["message"].get("parentId") == agent_id
                    )
                    self.assertEqual(tool_reply["text"], "echo:second")
                    error = next(event for event in events if event.get("type") == "agent:error")
                    self.assertEqual(error["roomId"], room_id)
                    self.assertEqual(error["messageId"], tool_reply["id"])

                    # 3. Agent completes with no '@' -> no tool run and no agent turn.
                    status, _, _ = owner.post(
                        f"/api/rooms/{room_id}/messages",
                        json={"text": "Final answer — done.", "meta": {"viaAgent": True}},
                    )
                    self.assertEqual(status, 201)
                    await assert_no_event(
                        lambda event: event.get("type") == "agent:error"
                        or (event.get("type") == "agent:typing" and event.get("kind") == "agent")
                        or (
                            event.get("type") == "message"
                            and event["message"].get("kind") == "tool"
                        )
                    )
                    _, listing, _ = owner.get(f"/api/rooms/{room_id}/messages?limit=100")
                    replies = [m for m in listing["messages"] if m.get("kind") == "tool"]
                    self.assertEqual(len(replies), 2)

            asyncio.run(scenario())
        finally:
            owner.close()

    def test_tool_group_agent_loop_wakes_agent_for_tool_replies(self):
        tag = str(time.time_ns())[-6:]
        owner = Api(self.base)
        try:
            owner.register(
                handle=f"groupowner{tag}",
                agent={"enabled": True, "url": "http://127.0.0.1:9", "trigger": "mention"},
            )
            tool_ids = []
            handles = []
            for index in (1, 2):
                handle = f"gtool{index}{tag}"
                status, tool, _ = owner.post(
                    "/api/users",
                    json={
                        "kind": "tool",
                        "handle": handle,
                        "displayName": f"Group tool {index}",
                        "tool": {
                            "command": 'printf "group:%s" "$ALLCHAT_COMMAND"',
                            "timeoutMs": 5000,
                        },
                    },
                )
                self.assertEqual(status, 201, tool)
                tool_ids.append(tool["user"]["id"])
                handles.append(handle)
            status, room, _ = owner.post(
                "/api/rooms",
                json={"name": f"tool-group-{tag}", "memberIds": tool_ids},
            )
            self.assertEqual(status, 201, room)
            room_id = room["room"]["id"]
            owner_id = owner.user["id"]
            token = owner.session_token()

            async def scenario():
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)

                    async def wait_until(predicate, timeout=6.0):
                        events = []
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            remaining = max(0.05, deadline - time.monotonic())
                            try:
                                raw = await asyncio.wait_for(ws.recv(), min(1.0, remaining))
                            except asyncio.TimeoutError:
                                continue
                            event = json.loads(raw)
                            events.append(event)
                            if predicate(event, events):
                                return events
                        raise AssertionError(f"timeout; last events={events[-5:]}")

                    async def assert_no_event(predicate, timeout=0.6):
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            remaining = deadline - time.monotonic()
                            try:
                                raw = await asyncio.wait_for(ws.recv(), max(0.05, remaining))
                            except asyncio.TimeoutError:
                                return
                            event = json.loads(raw)
                            if predicate(event):
                                raise AssertionError(f"unexpected event: {event}")

                    # Human @mention runs the tool; its reply must not wake the agent.
                    status, human_sent, _ = owner.post(
                        f"/api/rooms/{room_id}/messages",
                        json={"text": f"@{handles[0]} human"},
                    )
                    self.assertEqual(status, 201)
                    human_id = human_sent["message"]["id"]
                    events = await wait_until(
                        lambda event, _: event.get("type") == "message"
                        and event["message"].get("kind") == "tool"
                        and event["message"].get("parentId") == human_id
                    )
                    self.assertFalse(any(e.get("type") == "agent:error" or (e.get("type") == "agent:typing" and e.get("kind") == "agent") for e in events))
                    await assert_no_event(lambda event: event.get("type") == "agent:error" or (event.get("type") == "agent:typing" and event.get("kind") == "agent"))

                    # Agent @mention runs the tool; the reply wakes the owner agent.
                    status, agent_sent, _ = owner.post(
                        f"/api/rooms/{room_id}/messages",
                        json={
                            "text": f"Checking.\n@{handles[0]} agent",
                            "meta": {"viaAgent": True},
                        },
                    )
                    self.assertEqual(status, 201)
                    events = await wait_until(
                        lambda event, _: event.get("type") == "agent:error"
                        and event.get("userId") == owner_id
                    )
                    tool_reply = next(
                        event["message"]
                        for event in events
                        if event.get("type") == "message"
                        and event["message"].get("kind") == "tool"
                        and event["message"].get("parentId") == agent_sent["message"]["id"]
                    )
                    self.assertEqual(tool_reply["text"], "group:agent")
                    error = next(event for event in events if event.get("type") == "agent:error")
                    self.assertEqual(error["roomId"], room_id)
                    self.assertEqual(error["messageId"], tool_reply["id"])

            asyncio.run(scenario())
        finally:
            owner.close()

    def test_cancel_running_agent_reply(self):
        prompt_started = threading.Event()
        abort_called = threading.Event()

        class FakeOpencode(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                return

            def _json(self, payload, status=200):
                data = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except OSError:
                    pass

            def do_GET(self):
                if self.path.startswith("/api/event"):
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    return
                if "/message" in self.path:
                    self._json({"data": []})
                    return
                self._json({}, 404)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                if self.path == "/api/session":
                    self._json({"data": {"id": "ses_cancel"}})
                elif self.path.endswith("/prompt"):
                    prompt_started.set()
                    abort_called.wait(timeout=10)
                    self._json({"data": {}})
                elif self.path.endswith("/abort"):
                    abort_called.set()
                    self._json({"data": True})
                else:
                    self._json({}, 404)

        fake_port = free_port()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", fake_port), FakeOpencode)
        server.daemon_threads = True
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        owner = Api(self.base)
        asker = Api(self.base)
        try:
            owner.register(
                handle=f"cancelowner{time.time_ns() % 100000}",
                agent={
                    "enabled": True,
                    "url": f"http://127.0.0.1:{fake_port}",
                    "trigger": "mention",
                },
            )
            status, room, _ = owner.post(
                "/api/rooms",
                json={"type": "dm", "memberIds": [owner.user["id"]]},
            )
            self.assertEqual(status, 201, room)
            room_id = room["room"]["id"]
            asker.http.cookies.set("allchat_session", owner.session_token())
            result: dict = {}

            def run_ask():
                result["response"] = asker.post(
                    "/api/agent/ask", json={"roomId": room_id, "text": "long task"}
                )

            worker = threading.Thread(target=run_ask, daemon=True)
            worker.start()
            wait_for(prompt_started.is_set, timeout=5, label="fake OpenCode prompt")
            status, cancelled, _ = owner.post(
                "/api/agent/cancel", json={"roomId": room_id}
            )
            self.assertEqual(status, 200, cancelled)
            self.assertTrue(cancelled["ok"])
            self.assertTrue(cancelled["cancelled"])
            wait_for(lambda: "response" in result, timeout=5, label="cancelled ask response")
            status, body, _ = result["response"]
            self.assertEqual(status, 200, body)
            self.assertTrue(body.get("cancelled"))
            self.assertTrue(body.get("suppressed"))
            self.assertEqual(body.get("text"), "")
            self.assertTrue(abort_called.wait(timeout=2))

            # Cancelling again with nothing active is a harmless no-op.
            status, again, _ = owner.post("/api/agent/cancel", json={"roomId": room_id})
            self.assertEqual(status, 200)
            self.assertFalse(again["cancelled"])
            _, listing, _ = owner.get(f"/api/rooms/{room_id}/messages?limit=20")
            self.assertEqual(listing["messages"], [])
        finally:
            asker.close()
            owner.close()
            server.shutdown()
            server.server_close()

    def test_multi_tool_message_runs_per_line_and_coalesces_agent_callback(self):
        tag = str(time.time_ns())[-6:]
        owner = Api(self.base)
        try:
            owner.register(
                handle=f"fanowner{tag}",
                agent={"enabled": True, "url": "http://127.0.0.1:9", "trigger": "mention"},
            )
            tool_ids = []
            handles = []
            for index in (1, 2):
                handle = f"fan{index}{tag}"
                status, tool, _ = owner.post(
                    "/api/users",
                    json={
                        "kind": "tool",
                        "handle": handle,
                        "displayName": f"Fan tool {index}",
                        "tool": {
                            "command": f'printf "t{index}:%s" "$ALLCHAT_COMMAND"',
                            "timeoutMs": 5000,
                        },
                    },
                )
                self.assertEqual(status, 201, tool)
                tool_ids.append(tool["user"]["id"])
                handles.append(handle)
            status, room, _ = owner.post(
                "/api/rooms",
                json={"name": f"fan-group-{tag}", "memberIds": tool_ids},
            )
            self.assertEqual(status, 201, room)
            room_id = room["room"]["id"]
            owner_id = owner.user["id"]
            token = owner.session_token()

            async def scenario():
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.port}/ws",
                    additional_headers={"Cookie": f"allchat_session={token}"},
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 5)

                    async def wait_until(predicate, timeout=6.0):
                        events = []
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            remaining = max(0.05, deadline - time.monotonic())
                            try:
                                raw = await asyncio.wait_for(ws.recv(), min(1.0, remaining))
                            except asyncio.TimeoutError:
                                continue
                            event = json.loads(raw)
                            events.append(event)
                            if predicate(event, events):
                                return events
                        raise AssertionError(f"timeout; last events={events[-5:]}")

                    async def collect_for(duration=0.7):
                        events = []
                        deadline = time.monotonic() + duration
                        while time.monotonic() < deadline:
                            remaining = deadline - time.monotonic()
                            try:
                                raw = await asyncio.wait_for(ws.recv(), max(0.05, remaining))
                            except asyncio.TimeoutError:
                                continue
                            events.append(json.loads(raw))
                        return events

                    # 1. Human multi-tool message: each tool gets its own call line;
                    #    both replies appear, and no agent job is triggered.
                    status, human_sent, _ = owner.post(
                        f"/api/rooms/{room_id}/messages",
                        json={"text": f"@{handles[0]} alpha\n@{handles[1]} beta"},
                    )
                    self.assertEqual(status, 201)
                    human_id = human_sent["message"]["id"]
                    events = await wait_until(
                        lambda event, evs: len(
                            [
                                e for e in evs
                                if e.get("type") == "message"
                                and e["message"].get("kind") == "tool"
                                and e["message"].get("parentId") == human_id
                            ]
                        ) >= 2
                    )
                    human_replies = {
                        e["message"]["text"]
                        for e in events
                        if e.get("type") == "message"
                        and e["message"].get("kind") == "tool"
                        and e["message"].get("parentId") == human_id
                    }
                    self.assertEqual(human_replies, {"t1:alpha", "t2:beta"})
                    extra = await collect_for()
                    self.assertFalse(any(e.get("type") == "agent:error" for e in extra))

                    # 2. Agent multi-tool message: both tools get their own line and
                    #    the two replies produce exactly ONE coalesced tool-result job.
                    status, agent_sent, _ = owner.post(
                        f"/api/rooms/{room_id}/messages",
                        json={
                            "text": f"Checking both.\n@{handles[0]} gamma\n@{handles[1]} delta",
                            "meta": {"viaAgent": True},
                        },
                    )
                    self.assertEqual(status, 201)
                    agent_id = agent_sent["message"]["id"]
                    events = await wait_until(
                        lambda event, evs: event.get("type") == "agent:error"
                        and event.get("userId") == owner_id
                    )
                    agent_replies = [
                        e["message"]
                        for e in events
                        if e.get("type") == "message"
                        and e["message"].get("kind") == "tool"
                        and e["message"].get("parentId") == agent_id
                    ]
                    self.assertEqual({m["text"] for m in agent_replies}, {"t1:gamma", "t2:delta"})
                    errors = [e for e in events if e.get("type") == "agent:error"]
                    self.assertEqual(len(errors), 1)
                    self.assertEqual(errors[0]["roomId"], room_id)
                    self.assertIn(errors[0]["messageId"], {m["id"] for m in agent_replies})
                    # Let both tool jobs finish and ensure no second callback arrives.
                    late_events = await collect_for(0.8)
                    self.assertFalse(
                        any(e.get("type") == "agent:error" for e in late_events),
                        late_events,
                    )

            asyncio.run(scenario())
        finally:
            owner.close()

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
        status, peer, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": "echo2peer",
                "displayName": "Echo 2 peer",
                "tool": {"command": 'printf "peer"', "timeoutMs": 5000},
            },
        )
        self.assertEqual(status, 201, peer)
        # Use a multi-tool room: the one-to-one auto-accept shortcut does not
        # apply here, so an agent's prose mention must still stay inert.
        status, room, _ = self.api.post(
            "/api/rooms",
            json={
                "name": "echo-line-room",
                "memberIds": [tool_id, peer["user"]["id"]],
            },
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
                json={"name": "file-tool-room", "memberIds": [tool_id]},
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
            json={"name": "slow-a", "memberIds": [tool_id]},
        )
        self.assertEqual(status, 201, room_a)
        status, room_b, _ = self.api.post(
            "/api/rooms",
            json={"name": "slow-b", "memberIds": [tool_id]},
        )
        self.assertEqual(status, 201, room_b)
        room_a_id = room_a["room"]["id"]
        room_b_id = room_b["room"]["id"]
        tag = str(time.time_ns())

        status, human_a, _ = self.api.post(
            f"/api/rooms/{room_a_id}/messages", json={"text": f"@slowecho alpha-{tag}"}
        )
        status_b, human_b, _ = self.api.post(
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
        reply_b = wait_for(lambda: tool_reply(self.api, room_b_id), label="slow echo B")
        self.assertEqual(reply_a["text"], f"got:alpha-{tag}")
        self.assertEqual(reply_b["text"], f"got:beta-{tag}")
        self.assertEqual(reply_a["parentId"], human_a["message"]["id"])
        self.assertEqual(reply_b["parentId"], human_b["message"]["id"])
        self.assertNotIn(f"beta-{tag}", json.dumps(self.api.get(f"/api/rooms/{room_a_id}/messages?limit=50")[1]))
        self.assertNotIn(f"alpha-{tag}", json.dumps(self.api.get(f"/api/rooms/{room_b_id}/messages?limit=50")[1]))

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
        self.assertNotIn("scriptPath", config)
        # The script is saved per user on both the relay (authoritative user data)
        # and the client node (local execution copy).
        server_tools_dir = self.data_dir / "relay" / "users" / self.api.user["id"] / "tools"
        tools_dir = self.data_dir / "client" / "users" / self.api.user["id"] / "tools"
        py_path = tools_dir / f"{handle}.py"
        server_py = server_tools_dir / f"{handle}.py"
        wait_for(lambda: py_path.is_file(), label="client tool script saved")
        self.assertEqual(py_path.read_text(encoding="utf-8"), python_code)
        self.assertEqual(py_path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(server_py.is_file())
        self.assertEqual(server_py.read_text(encoding="utf-8"), python_code)
        self.assertEqual(server_py.stat().st_mode & 0o777, 0o600)

        status, test, _ = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} hello"}
        )
        self.assertEqual(status, 200, test)
        self.assertIn("py:hello", test["output"])

        # Editing the code updates the saved client script and the test output.
        new_code = 'import os\nprint("v2:" + (os.environ.get("ALLCHAT_COMMAND") or ""))\n'
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}", json={"tool": {"code": new_code}}
        )
        self.assertEqual(status, 200, updated)
        self.assertNotIn("scriptPath", updated["user"]["tool"])
        wait_for(
            lambda: py_path.is_file() and "v2:" in py_path.read_text(encoding="utf-8"),
            label="client tool script updated",
        )
        self.assertTrue(server_py.is_file())
        self.assertEqual(server_py.read_text(encoding="utf-8"), new_code)
        test = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} again"}
        )[1]
        self.assertIn("v2:again", test["output"])

        # Switching to Bash writes a .sh script and removes the old .py file.
        bash_code = 'printf "bash:%s" "$ALLCHAT_COMMAND"'
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}",
            json={"tool": {"language": "bash", "code": bash_code}},
        )
        self.assertEqual(status, 200, updated)
        config = updated["user"]["tool"]
        self.assertTrue(config["command"].startswith("bash "))
        sh_path = tools_dir / f"{handle}.sh"
        server_sh = server_tools_dir / f"{handle}.sh"
        wait_for(lambda: sh_path.is_file(), label="client bash tool script saved")
        self.assertFalse(py_path.exists())
        self.assertTrue(server_sh.is_file())
        self.assertFalse(server_py.exists())
        test = self.api.post(
            f"/api/tools/{tool_id}/test", json={"text": f"@{handle} yo"}
        )[1]
        self.assertIn("bash:yo", test["output"])

        # Switch to command mode with a custom command; code stays stored so
        # the tool can switch back, while the client removes the script file.
        status, updated, _ = self.api.patch(
            f"/api/users/{tool_id}",
            json={"tool": {"mode": "command", "command": 'printf "cmd:%s" "$ALLCHAT_COMMAND"'}},
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["user"]["tool"]["mode"], "command")
        self.assertTrue(updated["user"]["tool"]["command"].startswith("printf"))
        self.assertIn("code", updated["user"]["tool"])
        wait_for(lambda: not sh_path.exists(), label="client script removed in command mode")
        self.assertFalse(server_sh.exists())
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
        wait_for(lambda: sh_path.is_file(), label="client script restored in code mode")
        self.assertTrue(server_sh.is_file())

        # Code mode requires actual code.
        status, _, _ = self.api.post(
            "/api/users",
            json={"kind": "tool", "handle": f"empty{tag}", "tool": {"mode": "code", "code": ""}},
        )
        self.assertEqual(status, 400)

        # Deleting the tool removes the saved client script.
        status, _, _ = self.api.delete(f"/api/users/{tool_id}")
        self.assertEqual(status, 200)
        wait_for(lambda: not sh_path.exists(), label="client script removed with tool")
        self.assertFalse(server_sh.exists())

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

    def test_group_members_are_either_people_or_groups(self):
        tag = str(time.time_ns())[-6:]
        status, sub, _ = self.api.post(
            "/api/rooms",
            json={
                "name": f"sub-{tag}",
                "memberIds": [self.api.user["id"], self.other.user["id"]],
            },
        )
        self.assertEqual(status, 201, sub)
        sub_id = sub["room"]["id"]
        self.assertTrue(sub["room"].get("handle"))

        # A group cannot mix people/tools with groups.
        status, error, _ = self.api.post(
            "/api/rooms",
            json={"name": f"mix-{tag}", "memberIds": [self.api.user["id"], sub_id]},
        )
        self.assertEqual(status, 400, error)
        self.assertIn("never a mix", error["error"]["message"])

        status, normal, _ = self.api.post(
            "/api/rooms",
            json={
                "name": f"normal-{tag}",
                "memberIds": [self.api.user["id"], self.other.user["id"]],
            },
        )
        self.assertEqual(status, 201, normal)
        status, error, _ = self.api.patch(
            f"/api/rooms/{normal['room']['id']}",
            json={
                "memberIds": [
                    self.api.user["id"],
                    self.other.user["id"],
                    sub_id,
                ]
            },
        )
        self.assertEqual(status, 400, error)

        # Only members of a subgroup can add it to a groups-only group.
        outsider = Api(self.base)
        try:
            outsider.register(handle=f"grpout{tag}")
            status, error, _ = outsider.post(
                "/api/rooms", json={"name": f"out-{tag}", "memberIds": [sub_id]}
            )
            self.assertEqual(status, 403, error)

            status, parent, _ = self.api.post(
                "/api/rooms", json={"name": f"groups-{tag}", "memberIds": [sub_id]}
            )
            self.assertEqual(status, 201, parent)
            parent_id = parent["room"]["id"]
            self.assertEqual(parent["room"]["memberIds"], [sub_id])
            self.assertTrue(parent["room"].get("handle"))

            # Effective membership: someone in a subgroup can open the parent
            # group; an outsider cannot.
            _, rooms, _ = self.api.get("/api/rooms")
            self.assertIn(parent_id, [room["id"] for room in rooms["rooms"]])
            _, rooms, _ = outsider.get("/api/rooms")
            self.assertNotIn(parent_id, [room["id"] for room in rooms["rooms"]])
            self.assertEqual(outsider.get(f"/api/rooms/{parent_id}/messages")[0], 404)

            # A user in a child group can send in the groups-only parent.
            status, message, _ = self.api.post(
                f"/api/rooms/{parent_id}/messages", json={"text": f"hello-{tag}"}
            )
            self.assertEqual(status, 201, message)

            # A groups-only group keeps at least one group, and cycles are rejected.
            status, error, _ = self.api.patch(
                f"/api/rooms/{parent_id}", json={"memberIds": []}
            )
            self.assertEqual(status, 400, error)
            status, parent2, _ = self.api.post(
                "/api/rooms", json={"name": f"groups2-{tag}", "memberIds": [parent_id]}
            )
            self.assertEqual(status, 201, parent2)
            status, error, _ = self.api.patch(
                f"/api/rooms/{parent_id}", json={"memberIds": [parent2["room"]["id"]]}
            )
            self.assertEqual(status, 400, error)
            self.assertIn("cycle", error["error"]["message"])
        finally:
            outsider.close()

    def test_messages_forward_between_parent_and_subgroup(self):
        tag = str(time.time_ns())[-6:]
        tool_handle = f"fwd{tag}"
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": tool_handle,
                "displayName": "Fwd echo",
                "tool": {"command": 'printf "echo:%s" "$ALLCHAT_COMMAND"'},
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]

        status, sub, _ = self.api.post(
            "/api/rooms",
            json={
                "name": f"fwd-sub-{tag}",
                "memberIds": [tool_id],
            },
        )
        self.assertEqual(status, 201, sub)
        sub_id = sub["room"]["id"]

        # Parent is a groups-only group containing the subgroup.
        status, parent, _ = self.api.post(
            "/api/rooms",
            json={"name": f"fwd-parent-{tag}", "memberIds": [sub_id]},
        )
        self.assertEqual(status, 201, parent)
        parent_id = parent["room"]["id"]

        status, original, _ = self.api.post(
            f"/api/rooms/{parent_id}/messages",
            json={"text": f"@{tool_handle} hello"},
        )
        self.assertEqual(status, 201, original)
        original_id = original["message"]["id"]

        def listing(api, room_id):
            return api.get(f"/api/rooms/{room_id}/messages?limit=100")[1]["messages"]

        # The parent message is forwarded into the subgroup with the same author,
        # without the final-answer forward tag.
        def forwarded_copy():
            return next(
                (
                    m
                    for m in listing(self.api, sub_id)
                    if (m.get("meta") or {}).get("forwardedFrom")
                    == {"roomId": parent_id, "messageId": original_id}
                ),
                None,
            )

        copy = wait_for(forwarded_copy, label="forwarded message in subgroup")
        self.assertEqual(copy["authorId"], self.api.user["id"])
        self.assertEqual(copy["kind"], "human")
        self.assertEqual(copy["text"], f"@{tool_handle} hello")
        self.assertFalse((copy.get("meta") or {}).get("forwardedAnswer"))

        # The subgroup answers as the group itself in the parent group; in the
        # subgroup the tool reply remains its own message.
        def answer_in_parent():
            return next(
                (
                    m
                    for m in listing(self.api, parent_id)
                    if (m.get("meta") or {}).get("forwardedAnswer")
                ),
                None,
            )

        answer = wait_for(answer_in_parent, label="group answer in parent")
        self.assertEqual(answer["authorId"], sub_id)
        self.assertEqual(answer["kind"], "group")
        self.assertEqual(answer["text"], "echo:hello")
        self.assertEqual(answer["parentId"], original_id)
        self.assertEqual(answer["meta"]["forwardedFrom"]["roomId"], sub_id)
        self.assertTrue(answer["meta"]["forwardedAnswer"])

        tool_reply = next(
            m for m in listing(self.api, sub_id) if m["kind"] == "tool" and m["authorId"] == tool_id
        )
        self.assertEqual(answer["meta"]["forwardedFrom"]["messageId"], tool_reply["id"])

        # Replying inside the subgroup keeps the parent thread; the parent copy
        # is again from the subgroup.
        status, follow_up, _ = self.api.post(
            f"/api/rooms/{sub_id}/messages",
            json={"text": f"follow-up-{tag}", "parentId": copy["id"]},
        )
        self.assertEqual(status, 201, follow_up)

        def follow_up_in_parent():
            return next(
                (m for m in listing(self.api, parent_id) if m["text"] == f"follow-up-{tag}"),
                None,
            )

        mapped = wait_for(follow_up_in_parent, label="follow-up in parent")
        self.assertEqual(mapped["authorId"], sub_id)
        self.assertEqual(mapped["kind"], "group")
        self.assertEqual(mapped["parentId"], original_id)
        self.assertTrue(mapped["meta"]["forwardedAnswer"])

    def test_group_mention_routes_and_author_membership(self):
        tag = str(time.time_ns())[-6:]
        status, tool, _ = self.other.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": f"grouptool{tag}",
                "displayName": "Route tool",
                "tool": {"command": 'printf "ok"'},
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]

        # S includes self.api + self.other; T includes self.other + the tool
        # (self.api is not a member of T).
        status, s_room, _ = self.api.post(
            "/api/rooms",
            json={
                "name": f"route-s-{tag}",
                "memberIds": [self.api.user["id"], self.other.user["id"]],
            },
        )
        self.assertEqual(status, 201, s_room)
        s_id = s_room["room"]["id"]
        s_handle = s_room["room"]["handle"]
        status, t_room, _ = self.other.post(
            "/api/rooms",
            json={
                "name": f"route-t-{tag}",
                "memberIds": [tool_id],
            },
        )
        self.assertEqual(status, 201, t_room)
        t_id = t_room["room"]["id"]
        t_handle = t_room["room"]["handle"]
        self.assertNotEqual(s_handle, t_handle)

        # self.other belongs to both groups, so they can create the parent.
        status, parent, _ = self.other.post(
            "/api/rooms", json={"name": f"route-q-{tag}", "memberIds": [s_id, t_id]}
        )
        self.assertEqual(status, 201, parent)
        parent_id = parent["room"]["id"]

        def listing(api, room_id):
            return api.get(f"/api/rooms/{room_id}/messages?limit=100")[1]["messages"]

        def has_text(room_id, text):
            api = self.api if room_id == s_id else self.other
            return any(m.get("text") == text for m in listing(api, room_id))

        # self.api is only in S, so their message is forwarded to S only.
        status, _, _ = self.api.post(
            f"/api/rooms/{parent_id}/messages", json={"text": f"plain-{tag}"}
        )
        self.assertEqual(status, 201)
        wait_for(lambda: has_text(s_id, f"plain-{tag}"), label="plain message in S")
        self.assertFalse(has_text(t_id, f"plain-{tag}"))

        # Mentioning a group addresses just that subgroup.
        status, _, _ = self.other.post(
            f"/api/rooms/{parent_id}/messages",
            json={"text": f"@{s_handle} only-s-{tag}"},
        )
        self.assertEqual(status, 201)
        wait_for(
            lambda: any(f"only-s-{tag}" in (m.get("text") or "") for m in listing(self.api, s_id)),
            label="mentioned group S receives message",
        )
        self.assertFalse(
            any(f"only-s-{tag}" in (m.get("text") or "") for m in listing(self.other, t_id))
        )

        status, _, _ = self.other.post(
            f"/api/rooms/{parent_id}/messages",
            json={"text": f"@{t_handle} only-t-{tag}"},
        )
        self.assertEqual(status, 201)
        wait_for(
            lambda: any(f"only-t-{tag}" in (m.get("text") or "") for m in listing(self.other, t_id)),
            label="mentioned group T receives message",
        )
        self.assertFalse(
            any(f"only-t-{tag}" in (m.get("text") or "") for m in listing(self.api, s_id))
        )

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
    """Agent runtime is client-node owned; browser gets presentation events only."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.data_dir = pathlib.Path(cls.tmp.name)
        cls.port = free_port()
        cls.client_port = free_port()
        cls.relay_base = f"http://127.0.0.1:{cls.port}"
        cls.base = f"http://127.0.0.1:{cls.client_port}"
        cls.relay = start_relay(port=cls.port, data_dir=cls.data_dir / "relay")
        wait_health(cls.relay_base)
        cls.client = start_client(
            port=cls.client_port, relay=cls.relay_base, data_dir=cls.data_dir / "client"
        )
        wait_for(lambda: http_json(f"{cls.base}/__client")[1].get("ok"), label="client node")
        cls.alice = Api(cls.base)
        cls.alice.register(team="jobs", handle="jobnalice")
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
        cls.client.stop()
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_runtime_handles_mentions_without_browser_job_protocol(self):
        alice_token = self.alice.session_token()

        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.port}/ws",
                additional_headers={"Cookie": f"allchat_session={alice_token}"},
            ) as ws:
                await ws.send(json.dumps({"type": "hello"}))
                await asyncio.wait_for(ws.recv(), 5)
                _, rooms, _ = self.alice.get("/api/rooms")
                room_id = rooms["rooms"][0]["id"]
                self.alice.post(f"/api/rooms/{room_id}/messages", json={"text": "@jobncarol help"})

                saw_error = False
                saw_message = False
                while True:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 8))
                    self.assertNotEqual(event.get("type"), "agent:job")
                    if (
                        event.get("type") == "agent:error"
                        and event.get("userId") == self.carol.user["id"]
                    ):
                        saw_error = True
                    if event.get("type") == "message" and "@jobncarol" in event["message"]["text"]:
                        saw_message = True
                    if saw_error and saw_message:
                        return True

        self.assertTrue(asyncio.run(scenario()))

    def test_agent_invoke_uses_the_session_actor(self):
        _, rooms, _ = self.alice.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        _, listing, _ = self.alice.get(f"/api/rooms/{room_id}/messages?limit=20")
        message_id = listing["messages"][0]["id"]
        status, body, _ = self.alice.post(
            "/api/agent/invoke",
            json={"userId": self.carol.user["id"], "roomId": room_id, "messageId": message_id},
        )
        self.assertEqual(status, 400, body)
        self.assertIn("no enabled agent", body["error"]["message"])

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


class BugfixRegressionTest(unittest.TestCase):
    """Regression coverage for privacy, validation and lifecycle fixes."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.relay = start_relay(port=cls.port, data_dir=pathlib.Path(cls.tmp.name))
        wait_health(cls.base)
        cls.alice = Api(cls.base)
        cls.alice.register(handle="fixalice")
        cls.bob = Api(cls.base)
        cls.bob.register(handle="fixbob")
        cls.carol = Api(cls.base)
        cls.carol.register(handle="fixcarol")

    @classmethod
    def tearDownClass(cls):
        for api in (cls.alice, cls.bob, cls.carol):
            api.close()
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_dm_members_cannot_be_swapped(self):
        status, body, _ = self.alice.post(
            "/api/rooms",
            json={"type": "dm", "memberIds": [self.alice.user["id"], self.bob.user["id"]]},
        )
        self.assertIn(status, (200, 201), body)
        room_id = body["room"]["id"]
        self.alice.post(f"/api/rooms/{room_id}/messages", json={"text": "private detail"})

        status, error, _ = self.alice.patch(
            f"/api/rooms/{room_id}",
            json={"memberIds": [self.alice.user["id"], self.carol.user["id"]]},
        )
        self.assertEqual(status, 400, error)
        self.assertIn("DM", error["error"]["message"])
        self.assertEqual(self.carol.get(f"/api/rooms/{room_id}/messages")[0], 404)
        self.assertEqual(self.bob.get(f"/api/rooms/{room_id}/messages")[0], 200)

    def test_avatar_is_kept_while_another_user_references_it(self):
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        status, uploaded, _ = self.alice.post(
            "/api/avatars", content=png, headers={"content-type": "image/png"}
        )
        self.assertEqual(status, 201, uploaded)
        url = uploaded["url"]

        self.assertEqual(self.alice.patch(f"/api/users/{self.alice.user['id']}", json={"avatar": {"imageUrl": url}})[0], 200)
        self.assertEqual(self.bob.patch(f"/api/users/{self.bob.user['id']}", json={"avatar": {"imageUrl": url}})[0], 200)
        self.assertEqual(self.bob.patch(f"/api/users/{self.bob.user['id']}", json={"avatar": {"imageUrl": ""}})[0], 200)
        # Alice still uses the file, so Bob clearing his avatar must not delete it.
        self.assertEqual(self.alice.get(url)[0], 200)
        self.assertEqual(self.alice.patch(f"/api/users/{self.alice.user['id']}", json={"avatar": {"imageUrl": ""}})[0], 200)
        self.assertEqual(self.alice.get(url)[0], 404)

    def test_group_handle_cannot_be_reused_as_user_or_tool_handle(self):
        tag = f"gh{time.time_ns() % 10_000_000}"
        status, body, _ = self.alice.post(
            "/api/rooms",
            json={
                "name": tag,
                "memberIds": [self.alice.user["id"], self.bob.user["id"]],
            },
        )
        self.assertEqual(status, 201, body)
        handle = body["room"]["handle"]
        self.assertTrue(handle)

        newcomer = Api(self.base)
        try:
            status, error, _ = newcomer.post(
                "/api/auth/register",
                json={"handle": handle, "password": DEMO_PASSWORD},
            )
            self.assertEqual(status, 409, error)
        finally:
            newcomer.close()
        status, error, _ = self.alice.post(
            "/api/users",
            json={"kind": "tool", "handle": handle, "tool": {"command": "true"}},
        )
        self.assertEqual(status, 409, error)

    def test_malformed_field_types_are_rejected_with_400(self):
        status, body, _ = self.alice.post(
            "/api/rooms",
            json={"name": f"shape-{time.time_ns()}", "memberIds": [self.alice.user["id"], self.bob.user["id"]]},
        )
        self.assertEqual(status, 201, body)
        room_id = body["room"]["id"]

        self.assertEqual(
            self.alice.post(f"/api/rooms/{room_id}/messages", json={"text": "hi", "meta": "x"})[0], 400
        )
        self.assertEqual(
            self.alice.patch(f"/api/users/{self.alice.user['id']}", json={"avatar": "x"})[0], 400
        )
        self.assertEqual(
            self.alice.patch(f"/api/users/{self.alice.user['id']}", json={"agent": "x"})[0], 400
        )
        self.assertEqual(
            self.alice.patch(f"/api/users/{self.alice.user['id']}", json={"tool": "x"})[0], 400
        )
        self.assertEqual(
            self.alice.post(
                "/api/users",
                json={"kind": "tool", "handle": f"to{time.time_ns() % 10_000_000}", "tool": {"command": "true", "timeoutMs": "abc"}},
            )[0],
            400,
        )
        newcomer = Api(self.base)
        try:
            self.assertEqual(
                newcomer.post(
                    "/api/auth/register",
                    json={"handle": f"reg{time.time_ns() % 10_000_000}", "password": DEMO_PASSWORD, "avatar": "x"},
                )[0],
                400,
            )
        finally:
            newcomer.close()

    def test_read_markers_are_not_exposed_to_other_users(self):
        status, body, _ = self.alice.post(
            "/api/rooms",
            json={"name": f"reads-{time.time_ns()}", "memberIds": [self.alice.user["id"], self.bob.user["id"]]},
        )
        self.assertEqual(status, 201, body)
        self.bob.post(f"/api/rooms/{body['room']['id']}/read", json={"at": int(time.time() * 1000)})
        _, boot, _ = self.alice.get("/api/bootstrap")
        bob_view = next(user for user in boot["users"] if user["id"] == self.bob.user["id"])
        self.assertNotIn("reads", bob_view)
        _, listing, _ = self.alice.get("/api/users")
        self.assertTrue(all("reads" not in user for user in listing["users"]))

    def test_deleting_an_account_hands_groups_to_a_remaining_member(self):
        owner = Api(self.base)
        try:
            owner.register(handle=f"own{time.time_ns() % 10_000_000}")
            status, body, _ = owner.post(
                "/api/rooms",
                json={
                    "name": f"handoff-{time.time_ns()}",
                    "memberIds": [owner.user["id"], self.bob.user["id"]],
                },
            )
            self.assertEqual(status, 201, body)
            room_id = body["room"]["id"]
            self.assertEqual(owner.delete(f"/api/users/{owner.user['id']}")[0], 200)
            _, rooms, _ = self.bob.get("/api/rooms")
            room = next(room for room in rooms["rooms"] if room["id"] == room_id)
            self.assertEqual(room["createdBy"], self.bob.user["id"])
            self.assertEqual(self.bob.delete(f"/api/rooms/{room_id}")[0], 200)
        finally:
            owner.close()

    def test_model_and_agent_id_can_be_cleared(self):
        user = Api(self.base)
        try:
            user.register(handle=f"mod{time.time_ns() % 10_000_000}")
            status, body, _ = user.patch(
                f"/api/users/{user.user['id']}",
                json={"agent": {"model": "openai/gpt-4o", "agentID": "build"}},
            )
            self.assertEqual(status, 200, body)
            self.assertEqual(body["user"]["agent"]["model"], {"providerID": "openai", "id": "gpt-4o"})
            self.assertEqual(body["user"]["agent"]["agentID"], "build")

            status, body, _ = user.patch(
                f"/api/users/{user.user['id']}",
                json={"agent": {"model": "", "agentID": ""}},
            )
            self.assertEqual(status, 200, body)
            self.assertIsNone(body["user"]["agent"]["model"])
            self.assertIsNone(body["user"]["agent"]["agentID"])
        finally:
            user.close()


if __name__ == "__main__":
    unittest.main()

"""End-to-end tests against a real relay process."""

from __future__ import annotations

import asyncio
import json
import pathlib
import tempfile
import time
import unittest

import websockets

from tests.helpers import free_port, http_json, start_relay, wait_for, wait_health


class RelayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.data_dir = pathlib.Path(cls.tmp.name)
        cls.port = free_port()
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.relay = start_relay(port=cls.port, data_dir=cls.data_dir)
        wait_health(cls.base)

    @classmethod
    def tearDownClass(cls):
        cls.relay.stop()
        cls.tmp.cleanup()

    def post(self, room_id: str, body: dict):
        return http_json(f"{self.base}/api/rooms/{room_id}/messages", method="POST", body=body)

    def messages(self, room_id: str, limit: int = 50):
        status, body, _ = http_json(f"{self.base}/api/rooms/{room_id}/messages?limit={limit}")
        self.assertEqual(status, 200)
        return body["messages"]

    # -- basics ---------------------------------------------------------
    def test_health(self):
        status, body, _ = http_json(f"{self.base}/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["users"], 8)
        self.assertGreaterEqual(body["uptime"], 0)
        self.assertLess(body["uptime"], 3600)

    def test_bootstrap_shape(self):
        status, body, _ = http_json(f"{self.base}/api/bootstrap?userId=u_bob")
        self.assertEqual(status, 200)
        self.assertEqual(body["me"]["id"], "u_bob")
        self.assertNotIn("password", json.dumps(body["users"]))
        self.assertEqual(len(body["rooms"]), 3)
        self.assertIn("maxHops", body["settings"])

    def test_unknown_api_is_json(self):
        status, body, headers = http_json(f"{self.base}/api/does-not-exist")
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["status"], 404)

    def test_relay_serves_no_web_ui(self):
        """The relay is infrastructure: browsers must use a client node."""
        status, body, _headers = http_json(f"{self.base}/")
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["tag"], "relay-only")
        self.assertIn("client node", body["error"]["hint"])
        # An asset path must not leak the UI either.
        for asset in ("/index.html", "/js/app.js", "/css/styles.css"):
            status, _body, _headers = http_json(f"{self.base}{asset}")
            self.assertEqual(status, 404, asset)

    # -- messages -------------------------------------------------------
    def test_post_and_read_message(self):
        unique = f"relay-{time.time_ns()}"
        status, body, _ = self.post("r_dev", {"authorId": "u_alice", "text": unique})
        self.assertEqual(status, 201)
        self.assertEqual(body["message"]["text"], unique)
        self.assertEqual(body["message"]["depth"], 0)
        self.assertTrue(any(m["text"] == unique for m in self.messages("r_dev")))

    def test_mentions_are_resolved(self):
        status, body, _ = self.post("r_dev", {"authorId": "u_alice", "text": "@bob ping @ghost"})
        self.assertEqual(status, 201)
        self.assertEqual(body["message"]["mentions"], ["u_bob"])

    def test_client_id_dedupes(self):
        client_id = f"cid-{time.time_ns()}"
        first = self.post("r_dev", {"authorId": "u_alice", "text": "once", "clientId": client_id})
        second = self.post("r_dev", {"authorId": "u_alice", "text": "once", "clientId": client_id})
        self.assertEqual(first[1]["message"]["id"], second[1]["message"]["id"])
        self.assertTrue(second[1].get("duplicate"))

    def test_tool_author_cannot_post(self):
        status, body, _ = self.post("r_dev", {"authorId": "u_ops", "text": "hi"})
        self.assertEqual(status, 403)

    def test_unknown_room(self):
        status, body, _ = self.post("r_nope", {"authorId": "u_alice", "text": "hi"})
        self.assertEqual(status, 404)

    # -- tool execution -------------------------------------------------
    def test_tool_mention_executes_and_replies(self):
        created = http_json(
            f"{self.base}/api/users",
            method="POST",
            body={
                "kind": "tool",
                "handle": "echoer",
                "displayName": "Echoer",
                "tool": {"command": 'printf "echo:%s" "$ALLCHAT_COMMAND"', "timeoutMs": 5000},
            },
        )
        self.assertEqual(created[0], 201)
        tool_id = created[1]["user"]["id"]

        room = http_json(
            f"{self.base}/api/rooms",
            method="POST",
            body={"memberIds": ["u_alice", tool_id], "name": "echo-room", "createdBy": "u_alice"},
        )[1]["room"]

        self.post(room["id"], {"authorId": "u_alice", "text": "@echoer hello"})

        def reply():
            return next(
                (m for m in self.messages(room["id"]) if m["kind"] == "tool" and m["authorId"] == tool_id),
                None,
            )

        message = wait_for(reply, label="tool reply")
        self.assertEqual(message["text"], "echo:hello")
        self.assertEqual(message["meta"]["tool"]["exitCode"], 0)
        self.assertEqual(message["depth"], 1)

    # -- websocket ------------------------------------------------------
    def test_websocket_broadcast(self):
        async def scenario():
            async with websockets.connect(f"ws://127.0.0.1:{self.port}/ws") as ws:
                await ws.send(json.dumps({"type": "hello", "userId": "u_alice"}))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
                self.assertEqual(hello["type"], "hello")
                unique = f"ws-{time.time_ns()}"
                self.post("r_dev", {"authorId": "u_bob", "text": unique})
                while True:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if event.get("type") == "message" and event["message"]["text"] == unique:
                        return event
                    self.assertNotEqual(event.get("type"), "error")

        event = asyncio.run(scenario())
        self.assertEqual(event["message"]["authorId"], "u_bob")


if __name__ == "__main__":
    unittest.main()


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
        status, body, _ = http_json(f"{self.base}/api/health", headers={"x-allchat-client": self.TOKEN})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_websocket_rejects_missing_token(self):
        """Without the token the relay refuses the upgrade (HTTP 403)."""

        async def scenario():
            try:
                async with websockets.connect(f"ws://127.0.0.1:{self.port}/ws") as ws:
                    await asyncio.wait_for(ws.recv(), 2)
            except websockets.exceptions.InvalidStatus as error:
                return error.response.status_code
            return None

        self.assertEqual(asyncio.run(scenario()), 403)

    def test_websocket_accepts_the_token(self):
        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.port}/ws",
                additional_headers={"x-allchat-client": self.TOKEN},
            ) as ws:
                await ws.send(json.dumps({"type": "hello", "userId": "u_alice"}))
                reply = json.loads(await asyncio.wait_for(ws.recv(), 5))
                return reply["type"]

        self.assertEqual(asyncio.run(scenario()), "hello")

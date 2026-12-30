"""End-to-end tests for the split deployment: relay + client node."""

from __future__ import annotations

import asyncio
import json
import pathlib
import subprocess
import tempfile
import time
import unittest

import websockets

from tests.helpers import PROJECT_ROOT, Api, free_port, http_json, start_client, start_relay, wait_for, wait_health


class ClientNodeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.relay_port = free_port()
        cls.client_port = free_port()
        cls.relay_base = f"http://127.0.0.1:{cls.relay_port}"
        cls.client_base = f"http://127.0.0.1:{cls.client_port}"
        cls.relay = start_relay(port=cls.relay_port, data_dir=pathlib.Path(cls.tmp.name))
        wait_health(cls.relay_base)
        cls.client = start_client(port=cls.client_port, relay=cls.relay_base)
        wait_for(
            lambda: http_json(f"{cls.client_base}/__client")[1].get("ok"),
            label="client node",
        )
        # Registration goes through the node; the session cookie it sets is
        # host-scoped, so the same client object works for both origins.
        cls.api = Api(cls.client_base)
        cls.api.register(team="edge", handle="erin")

    @classmethod
    def tearDownClass(cls):
        cls.api.close()
        cls.client.stop()
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_serves_the_web_ui_from_its_own_origin(self):
        status, _body, headers = http_json(f"{self.client_base}/")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("content-type", ""))

    def test_serves_the_login_page(self):
        status, _body, headers = http_json(f"{self.client_base}/login.html")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("content-type", ""))

    def test_reports_its_relay(self):
        status, body, _ = http_json(f"{self.client_base}/__client")
        self.assertEqual(status, 200)
        self.assertEqual(body["role"], "client")
        self.assertEqual(body["relay"], self.relay_base)
        self.assertEqual(body["port"], self.client_port)
        self.assertGreaterEqual(body.get("runtimes", 0), 1)

    def test_runtime_runs_tools_without_any_browser_tab(self):
        # Registration captured the session in the client node; the runtime
        # connects to the relay directly, so no browser WebSocket is needed.
        status, tool, _ = self.api.post(
            "/api/users",
            json={
                "kind": "tool",
                "handle": f"nodetab{time.time_ns() % 100000}",
                "displayName": "Node tab tool",
                "tool": {"command": 'printf "node:%s" "$ALLCHAT_COMMAND"'},
            },
        )
        self.assertEqual(status, 201, tool)
        tool_id = tool["user"]["id"]
        status, room, _ = self.api.post(
            "/api/rooms",
            json={"name": f"node-tab-room-{time.time_ns()}", "memberIds": [tool_id]},
        )
        self.assertEqual(status, 201, room)
        room_id = room["room"]["id"]
        status, _, _ = self.api.post(
            f"/api/rooms/{room_id}/messages", json={"text": "no-browser"}
        )
        self.assertEqual(status, 201)

        def reply():
            _, listing, _ = self.api.get(f"/api/rooms/{room_id}/messages?limit=50")
            return next(
                (
                    message
                    for message in listing["messages"]
                    if message.get("kind") == "tool" and message.get("authorId") == tool_id
                ),
                None,
            )

        message = wait_for(reply, timeout=10.0, label="client runtime tool reply")
        self.assertEqual(message["text"], "node:no-browser")

    def test_proxies_api_reads(self):
        status, body, _ = self.api.get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_second_login_reuses_the_same_runtime(self):
        before = http_json(f"{self.client_base}/__client")[1]["runtimes"]
        second = Api(self.client_base)
        try:
            second.login("erin")
            after = http_json(f"{self.client_base}/__client")[1]["runtimes"]
            self.assertEqual(before, after)
            self.assertEqual(second.post("/api/auth/logout")[0], 200)
            still = http_json(f"{self.client_base}/__client")[1]["runtimes"]
            self.assertEqual(still, before)
        finally:
            second.close()

    def test_proxies_api_writes_to_the_relay(self):
        _, rooms, _ = self.api.get("/api/rooms")
        room_id = rooms["rooms"][0]["id"]
        unique = f"via-client-{time.time_ns()}"
        status, body, _ = self.api.post(f"/api/rooms/{room_id}/messages", json={"text": unique})
        self.assertEqual(status, 201, body)

        _, relay_body, _ = self.api.get(f"{self.relay_base}/api/rooms/{room_id}/messages?limit=50")
        self.assertTrue(any(m["text"] == unique for m in relay_body["messages"]))

    def test_unauthenticated_requests_are_rejected(self):
        status, body, _ = http_json(f"{self.client_base}/api/users")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["tag"], "auth-required")

    def test_proxies_error_shapes(self):
        status, body, _ = self.api.get("/api/does-not-exist")
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["status"], 404)

    def test_tool_generate_endpoint_requires_a_description(self):
        status, body, _ = self.api.post("/api/tools/generate", json={"description": ""})
        self.assertEqual(status, 400)
        self.assertIn("Describe the tool", body["error"]["message"])

    def test_tool_fix_endpoint_rejects_unknown_tool(self):
        status, body, _ = self.api.post("/api/tools/t_missing/fix", json={"problem": "broken"})
        self.assertEqual(status, 404)
        self.assertIn("Unknown tool", body["error"]["message"])

    def test_proxy_caps_json_but_allows_image_uploads(self):
        # Oversized non-avatar JSON bodies are rejected at the client node.
        huge = "x" * (3 * 1024 * 1024 + 1)
        status, body, _ = self.api.post("/api/auth/session", json={"text": huge})
        self.assertEqual(status, 413)
        self.assertEqual(body["error"]["tag"], "body-too-large")
        # Avatar uploads are excluded from the JSON/message limit.
        big_png = b"\x89PNG\r\n\x1a\n" + b"\x00" * (1536 * 1024)
        status, body, _ = self.api.post(
            "/api/avatars", content=big_png, headers={"Content-Type": "image/png"}
        )
        self.assertEqual(status, 201, body)

    def test_tunnels_the_websocket(self):
        token = self.api.session_token()

        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.client_port}/ws",
                additional_headers={"Cookie": f"allchat_session={token}"},
            ) as ws:
                await ws.send(json.dumps({"type": "hello"}))
                hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
                self.assertEqual(hello["type"], "hello")

                _, rooms, _ = self.api.get("/api/rooms")
                room_id = rooms["rooms"][0]["id"]
                unique = f"ws-client-{time.time_ns()}"
                self.api.post(f"/api/rooms/{room_id}/messages", json={"text": unique})
                while True:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 5))
                    if event.get("type") == "message" and event["message"]["text"] == unique:
                        return True

        self.assertTrue(asyncio.run(scenario()))

    def test_websocket_rejects_a_cross_origin_browser(self):
        token = self.api.session_token()

        async def scenario():
            try:
                async with websockets.connect(
                    f"ws://127.0.0.1:{self.client_port}/ws",
                    additional_headers={
                        "Cookie": f"allchat_session={token}",
                        "Origin": "http://evil.example",
                    },
                ) as ws:
                    await ws.send(json.dumps({"type": "hello"}))
                    await asyncio.wait_for(ws.recv(), 2)
                return False
            except Exception:
                return True

        self.assertTrue(asyncio.run(scenario()))

    def test_static_path_escape_serves_index_not_other_files(self):
        status, body, headers = http_json(f"{self.client_base}/%2e%2e/server/app.py")
        self.assertEqual(status, 200)
        self.assertIn("text/html", headers.get("content-type", ""))
        self.assertNotIn("create_app", str(body))

    def test_reports_502_and_still_serves_ui_when_relay_is_down(self):
        self.relay.stop()
        try:
            status, body, _ = http_json(f"{self.client_base}/api/health")
            self.assertEqual(status, 502)
            self.assertIn("relay unreachable", body["error"]["message"])

            status, _body, headers = http_json(f"{self.client_base}/")
            self.assertEqual(status, 200)
            self.assertIn("text/html", headers.get("content-type", ""))
        finally:
            self.relay = start_relay(port=self.relay_port, data_dir=pathlib.Path(self.tmp.name))
            wait_health(self.relay_base)


class ToolBuilderRuntimeTest(unittest.TestCase):
    def test_generate_tool_calls_agent_and_creates_tool(self):
        from unittest.mock import patch

        from client.runtime import RuntimeManager, UserRuntime

        tmp = tempfile.TemporaryDirectory()
        manager = RuntimeManager(relay="http://relay.invalid", data_dir=pathlib.Path(tmp.name))
        posted = []
        deleted = []

        class FakeOpencode:
            def __init__(self, url, username, password):
                self.url = url

            async def create_session(self, **kwargs):
                return {"id": "sess-tool-1"}

            async def prompt(self, session_id, text):
                self.prompt_text = text
                return {}

            async def wait_for_reply(self, session_id, **kwargs):
                self.session_id = session_id
                return {
                    "partial": False,
                    "text": (
                        '{"handle": "json_keys", "displayName": "JSON Keys", '
                        '"description": "Print JSON keys", "tool": {"mode": "code", '
                        '"language": "python", "code": "print(\\"ok\\")"}}'
                    ),
                }

            async def delete_session(self, session_id):
                deleted.append(session_id)

        runtime = UserRuntime(
            manager=manager, relay="http://relay.invalid", token="tok", user_id="u_test", handle="tester"
        )

        async def fake_request(method, path, *, body=None, **kwargs):
            if method == "GET" and path == "/api/runtime/config":
                return {
                    "agent": {"enabled": True, "url": "http://opencode.invalid"},
                    "user": {"id": "u_test", "handle": "tester"},
                }
            if method == "GET" and path == "/api/users":
                return {"users": [{"id": "u_old", "handle": "ops", "kind": "tool"}]}
            if method == "POST" and path == "/api/users":
                posted.append(body)
                return {
                    "user": {
                        "id": "t_new",
                        "handle": body["handle"],
                        "displayName": body["displayName"],
                        "kind": "tool",
                        "ownerId": "u_test",
                        "tool": body["tool"],
                    }
                }
            raise AssertionError(f"unexpected request {method} {path}")

        runtime.request = fake_request  # type: ignore[method-assign]
        with patch("client.runtime.OpencodeClient", FakeOpencode):
            result = asyncio.run(runtime.generate_tool("Print JSON keys"))
        self.assertEqual(result["user"]["handle"], "json_keys")
        self.assertEqual(len(posted), 1)
        self.assertEqual(posted[0]["kind"], "tool")
        self.assertEqual(posted[0]["tool"]["mode"], "code")
        self.assertEqual(posted[0]["tool"]["code"], 'print("ok")')
        self.assertEqual(deleted, ["sess-tool-1"])
        script_path = pathlib.Path(tmp.name) / "users" / "u_test" / "tools" / "json_keys.py"
        self.assertTrue(script_path.is_file())
        self.assertEqual(script_path.read_text(encoding="utf-8"), 'print("ok")')
        asyncio.run(runtime.stop())
        tmp.cleanup()

    def test_fix_tool_calls_agent_and_patches_tool(self):
        from unittest.mock import patch

        from client.runtime import UserRuntime

        patched = []
        prompts = []
        deleted = []

        existing_tool = {
            "id": "t_1",
            "handle": "json_keys",
            "displayName": "JSON Keys",
            "kind": "tool",
            "ownerId": "u_test",
            "tool": {"mode": "code", "language": "python", "code": "print('old')", "timeoutMs": 20000},
        }

        class FakeOpencode:
            def __init__(self, url, username, password):
                self.url = url

            async def create_session(self, **kwargs):
                return {"id": "sess-fix-1"}

            async def prompt(self, session_id, text):
                prompts.append(text)
                return {}

            async def wait_for_reply(self, session_id, **kwargs):
                return {
                    "partial": False,
                    "text": (
                        '{"handle": "ignored", "displayName": "JSON Keys", '
                        '"description": "Print JSON keys", "tool": {"mode": "code", '
                        '"language": "python", "code": "print(\\"fixed\\")", "timeoutMs": 20000}}'
                    ),
                }

            async def delete_session(self, session_id):
                deleted.append(session_id)

        runtime = UserRuntime(
            manager=None, relay="http://relay.invalid", token="tok", user_id="u_test", handle="tester"
        )

        async def fake_request(method, path, *, body=None, **kwargs):
            if method == "GET" and path == "/api/runtime/config":
                return {
                    "agent": {"enabled": True, "url": "http://opencode.invalid"},
                    "user": {"id": "u_test", "handle": "tester"},
                }
            if method == "GET" and path == "/api/users":
                return {"users": [existing_tool]}
            if method == "PATCH" and path == "/api/users/t_1":
                patched.append(body)
                updated = {**existing_tool, "tool": {**existing_tool["tool"], **body["tool"]}}
                return {"user": updated}
            raise AssertionError(f"unexpected request {method} {path}")

        runtime.request = fake_request  # type: ignore[method-assign]
        with patch("client.runtime.OpencodeClient", FakeOpencode):
            result = asyncio.run(runtime.fix_tool("t_1", "prints old value", "old output"))
        self.assertEqual(result["user"]["tool"]["code"], 'print("fixed")')
        self.assertEqual(len(patched), 1)
        self.assertEqual(patched[0]["tool"]["code"], 'print("fixed")')
        self.assertNotIn("handle", patched[0])
        self.assertIn("prints old value", prompts[0])
        self.assertIn("old output", prompts[0])
        self.assertEqual(deleted, ["sess-fix-1"])
        asyncio.run(runtime.stop())


class ClientTokenTest(unittest.TestCase):
    """A token-protected relay only works through a node that knows the token."""

    TOKEN = "node-shared-token"

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.relay_port = free_port()
        cls.client_port = free_port()
        cls.bare_port = free_port()
        cls.relay_base = f"http://127.0.0.1:{cls.relay_port}"
        cls.client_base = f"http://127.0.0.1:{cls.client_port}"
        cls.bare_base = f"http://127.0.0.1:{cls.bare_port}"
        cls.relay = start_relay(
            port=cls.relay_port,
            data_dir=pathlib.Path(cls.tmp.name),
            env={"ALLCHAT_CLIENT_TOKEN": cls.TOKEN},
        )
        wait_health(cls.relay_base, headers={"x-allchat-client": cls.TOKEN})
        cls.client = start_client(port=cls.client_port, relay=cls.relay_base, token=cls.TOKEN)
        cls.bare_client = start_client(port=cls.bare_port, relay=cls.relay_base)
        wait_for(lambda: http_json(f"{cls.client_base}/__client")[1].get("ok"), label="token client")
        wait_for(lambda: http_json(f"{cls.bare_base}/__client")[1].get("ok"), label="bare client")
        cls.api = Api(cls.client_base)
        cls.api.register(team="token-team", handle="tina")

    @classmethod
    def tearDownClass(cls):
        cls.api.close()
        cls.bare_client.stop()
        cls.client.stop()
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_relay_refuses_a_browser_directly(self):
        status, body, _ = http_json(f"{self.relay_base}/api/health")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["tag"], "client-token")

    def test_node_with_token_works(self):
        status, body, _ = self.api.get("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])

    def test_node_without_token_is_refused(self):
        status, body, _ = http_json(f"{self.bare_base}/api/health")
        self.assertEqual(status, 401)
        self.assertEqual(body["error"]["tag"], "client-token")

    def test_websocket_works_through_the_token_node(self):
        token = self.api.session_token()

        async def scenario():
            async with websockets.connect(
                f"ws://127.0.0.1:{self.client_port}/ws",
                additional_headers={"Cookie": f"allchat_session={token}"},
            ) as ws:
                await ws.send(json.dumps({"type": "hello"}))
                return json.loads(await asyncio.wait_for(ws.recv(), 5))["type"]

        self.assertEqual(asyncio.run(scenario()), "hello")


class DetectCredentialsTest(unittest.TestCase):
    """The detected OpenCode password stays on the client node."""

    SECRET = "detected-secret-xyz"

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.relay_port = free_port()
        cls.client_port = free_port()
        cls.relay_base = f"http://127.0.0.1:{cls.relay_port}"
        cls.client_base = f"http://127.0.0.1:{cls.client_port}"
        cls.opencode_url = f"http://127.0.0.1:{free_port()}"
        cls.relay = start_relay(port=cls.relay_port, data_dir=pathlib.Path(cls.tmp.name))
        wait_health(cls.relay_base)
        cls.client = start_client(
            port=cls.client_port,
            relay=cls.relay_base,
            env={
                "ALLCHAT_DISABLE_AUTODETECT": "0",
                "OPENCODE_URL": cls.opencode_url,
                "OPENCODE_PASSWORD": cls.SECRET,
            },
        )
        wait_for(lambda: http_json(f"{cls.client_base}/__client")[1].get("ok"), label="detect client")
        cls.api = Api(cls.client_base)
        cls.api.register(handle="detector")

    @classmethod
    def tearDownClass(cls):
        cls.api.close()
        cls.client.stop()
        cls.relay.stop()
        cls.tmp.cleanup()

    def test_detect_returns_metadata_but_never_the_password(self):
        status, body, _ = self.api.post("/api/opencode/detect", json={})
        self.assertEqual(status, 200, body)
        self.assertEqual(body["url"], self.opencode_url)
        self.assertTrue(body["hasPassword"])
        self.assertNotIn("password", body)
        self.assertNotIn(self.SECRET, json.dumps(body))

    def test_saving_detected_credentials_uses_them_server_side(self):
        # A mismatched URL cannot borrow the detected password.
        status, body, _ = self.api.patch(
            f"/api/users/{self.api.user['id']}",
            json={
                "agent": {
                    "url": "http://127.0.0.1:1",
                    "username": "opencode",
                    "useDetectedCredentials": True,
                }
            },
        )
        self.assertEqual(status, 400, body)
        self.assertEqual(body["error"]["tag"], "detect-missing")

        status, body, _ = self.api.patch(
            f"/api/users/{self.api.user['id']}",
            json={
                "agent": {
                    "enabled": True,
                    "url": self.opencode_url,
                    "username": "opencode",
                    "useDetectedCredentials": True,
                }
            },
        )
        self.assertEqual(status, 200, body)
        self.assertTrue(body["user"]["agent"]["hasPassword"])
        self.assertNotIn("useDetectedCredentials", body["user"]["agent"])
        self.assertNotIn(self.SECRET, json.dumps(body))


class InstallerTest(unittest.TestCase):
    def run_installer(self, script: str, *args: str):
        return subprocess.run(
            ["bash", f"deploy/{script}", *args],
            cwd=PROJECT_ROOT,
            capture_output=True,
            text=True,
        )

    def test_server_unit(self):
        result = self.run_installer("install-server.sh", "--dry-run", "--port", "9911")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("[Unit]", result.stdout)
        self.assertIn("Description=AllChat relay", result.stdout)
        self.assertIn("Environment=PORT=9911", result.stdout)
        self.assertIn("Environment=HOST=0.0.0.0", result.stdout)
        self.assertIn("Environment=DATA_DIR=/var/lib/allchat", result.stdout)
        self.assertIn("ExecStart=", result.stdout)
        self.assertIn("WantedBy=multi-user.target", result.stdout)

    def test_client_unit(self):
        result = self.run_installer(
            "install-client.sh", "--dry-run", "--relay", "http://10.0.0.5:8899", "--port", "9912"
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Description=AllChat client node", result.stdout)
        self.assertIn("Environment=ALLCHAT_RELAY=http://10.0.0.5:8899", result.stdout)
        self.assertIn("Environment=PORT=9912", result.stdout)
        self.assertIn("Environment=CLIENT_DATA_DIR=/var/lib/allchat/client", result.stdout)

    def test_invalid_port_is_rejected(self):
        result = self.run_installer("install-server.sh", "--dry-run", "--port", "abc")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("port must be a number", result.stderr)


if __name__ == "__main__":
    unittest.main()

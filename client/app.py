"""The AllChat client node.

Serves the web UI from this host's own origin, proxies the relay, and hosts the
agent/tool runtime for signed-in users. Canonical chat state lives in the relay;
the client keeps only local runtime state (captured sessions + OpenCode session
map) so agents/tools keep working even when no browser tab is open.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import os
import pathlib
import re
import time
import urllib.parse
from contextlib import asynccontextmanager
from typing import Any

import httpx
import uvicorn
import websockets
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response

from client.opencode import OpencodeClient, OpencodeError, detect_local_opencode
from client.runtime import RuntimeApiError, RuntimeManager
from shared.config import CLIENT_DATA_DIR, DEFAULT_CLIENT_PORT, MAX_JSON_BODY_BYTES, PROJECT_ROOT, VERSION, WEB_ROOT, listen_hosts

log = logging.getLogger("allchat.client")

def ws_header_kwargs(headers: dict | None) -> dict:
    """Name the handshake-headers argument the installed `websockets` expects.

    websockets >= 14 renamed ``extra_headers`` to ``additional_headers``; Debian
    ships 10.x, so both spellings have to work.
    """
    if not headers:
        return {}
    try:
        major = int(websockets.__version__.split(".")[0])
    except (AttributeError, ValueError):
        major = 0
    pairs = list(headers.items())
    return {"additional_headers": pairs} if major >= 14 else {"extra_headers": pairs}


NO_CACHE = {"Cache-Control": "no-cache, must-revalidate"}

HOP_BY_HOP = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
}


CLIENT_TOKEN_HEADER = "x-allchat-client"


def create_redirect_app(tls_port: int) -> FastAPI:
    """Plain HTTP side of a TLS deployment: send people to the HTTPS port.

    Without this, an old `http://host:8900` bookmark hits a TLS socket and the
    browser shows ERR_EMPTY_RESPONSE instead of anything useful.
    """
    from fastapi.responses import RedirectResponse

    app = FastAPI(title="AllChat client node (redirect)")

    @app.api_route("/{path:path}", methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
    async def redirect(request: Request):
        host = request.url.hostname or request.headers.get("host", "").split(":")[0]
        target = f"https://{host}:{tls_port}{request.url.path}"
        if request.url.query:
            target = f"{target}?{request.url.query}"
        return RedirectResponse(target, status_code=308)

    return app


def create_app(
    *, relay: str, port: int = DEFAULT_CLIENT_PORT, client_token: str = "", scheme: str = "http"
) -> FastAPI:
    relay_url = urllib.parse.urlsplit(relay)
    if relay_url.scheme not in ("http", "https"):
        raise SystemExit(f"relay URL must be http(s)://, got {relay_url.scheme}")
    relay_origin = f"{relay_url.scheme}://{relay_url.netloc}"
    relay_base = relay_url.path.rstrip("/")
    relay_ws_scheme = "wss" if relay_url.scheme == "https" else "ws"
    relay_ws = f"{relay_ws_scheme}://{relay_url.netloc}{relay_base}/ws"
    started_at = time.monotonic()

    data_dir = pathlib.Path(os.environ.get("CLIENT_DATA_DIR") or os.environ.get("ALLCHAT_CLIENT_DATA_DIR") or CLIENT_DATA_DIR)
    runtime_manager = RuntimeManager(relay=relay_origin, client_token=client_token, data_dir=data_dir)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await runtime_manager.start()
        try:
            yield
        finally:
            await runtime_manager.stop()

    app = FastAPI(title="AllChat client node", version=VERSION, lifespan=lifespan)
    app.state.relay = relay_origin
    app.state.runtimes = runtime_manager

    def runtime_error(error: Exception) -> JSONResponse:
        status = getattr(error, "status", 502)
        return JSONResponse(
            status_code=status,
            content={
                "error": {
                    "status": status,
                    "message": getattr(error, "message", str(error)),
                    "tag": getattr(error, "tag", None),
                }
            },
        )

    async def runtime_for_request(request: Request):
        token = request.cookies.get("allchat_session")
        if not token:
            raise RuntimeApiError("Sign in to continue.", 401, "auth-required")
        runtime = await runtime_manager.runtime_for_token(token)
        if runtime is None:
            raise RuntimeApiError("Sign in to continue.", 401, "auth-required")
        return runtime

    async def request_json(request: Request) -> dict:
        try:
            data = await request.json()
        except Exception:
            raise RuntimeApiError("Invalid JSON body.", 400) from None
        if not isinstance(data, dict):
            raise RuntimeApiError("Invalid JSON body.", 400)
        return data

    @app.post("/api/agent/invoke")
    async def agent_invoke(request: Request):
        try:
            runtime = await runtime_for_request(request)
            body = await request_json(request)
            room_id = str(body.get("roomId") or "").strip()
            message_id = str(body.get("messageId") or "").strip()
            if not room_id or not message_id:
                raise RuntimeApiError("roomId and messageId are required.", 400)
            if body.get("jobId"):
                raise RuntimeApiError("Unknown or expired agent job.", 404)
            result = await runtime.run_manual(room_id, message_id)
            return JSONResponse(result)
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.post("/api/agent/ask")
    async def agent_ask(request: Request):
        try:
            runtime = await runtime_for_request(request)
            body = await request_json(request)
            result = await runtime.ask(str(body.get("roomId") or ""), str(body.get("text") or ""))
            return JSONResponse(result)
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.post("/api/agent/cancel")
    async def agent_cancel(request: Request):
        try:
            runtime = await runtime_for_request(request)
            body = await request_json(request)
            room_id = str(body.get("roomId") or "").strip()
            if not room_id:
                raise RuntimeApiError("roomId is required.", 400)
            result = await runtime.cancel(room_id)
            return JSONResponse(result)
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.post("/api/tools/generate")
    async def tool_generate(request: Request):
        try:
            runtime = await runtime_for_request(request)
            body = await request_json(request)
            result = await runtime.generate_tool(str(body.get("description") or ""))
            return JSONResponse(result)
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.post("/api/tools/{tool_id}/fix")
    async def tool_fix(tool_id: str, request: Request):
        try:
            runtime = await runtime_for_request(request)
            body = await request_json(request)
            result = await runtime.fix_tool(
                tool_id,
                str(body.get("problem") or ""),
                str(body.get("context") or ""),
            )
            return JSONResponse(result)
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.post("/api/tools/{tool_id}/test")
    async def tool_test(tool_id: str, request: Request):
        try:
            runtime = await runtime_for_request(request)
            body = await request_json(request)
            result = await runtime.tool_test(tool_id, str(body.get("text") or ""))
            return JSONResponse(result)
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.get("/api/opencode/capabilities")
    async def opencode_capabilities(request: Request):
        try:
            runtime = await runtime_for_request(request)
            user_id = request.query_params.get("userId")
            return JSONResponse(await runtime.opencode_capabilities(user_id))
        except (RuntimeApiError, OpencodeError) as error:
            return runtime_error(error)

    @app.post("/api/opencode/detect")
    async def opencode_detect(request: Request):
        try:
            await runtime_for_request(request)
        except RuntimeApiError as error:
            return runtime_error(error)
        found = await detect_local_opencode()
        reachable = None
        info = None
        if found["url"]:
            try:
                client = OpencodeClient(found["url"], found["username"], found["password"])
                info = await client.info()
                reachable = True
            except OpencodeError as error:
                reachable = False
                info = {"error": error.message}
        # Never send the local OpenCode password to the browser. The client
        # node can apply it server-side when the user saves detected settings.
        public = {key: value for key, value in found.items() if key != "password"}
        public["hasPassword"] = bool(found["password"])
        return JSONResponse(
            {**public, "found": bool(found["url"]), "reachable": reachable, "info": info}
        )

    @app.get("/__client")
    async def identity() -> dict:
        return {
            "ok": True,
            "role": "client",
            "version": VERSION,
            "relay": relay_origin,
            "port": port,
            "scheme": scheme,
            "uptime": round(time.monotonic() - started_at),
            "runtimes": len({id(runtime) for runtime in runtime_manager.runtimes.values()}),
        }

    @app.api_route(
        "/api/{path:path}",
        methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS", "HEAD"],
    )
    async def proxy(path: str, request: Request) -> Response:
        if path.startswith("runtime/") or path == "runtime":
            return JSONResponse(
                status_code=403,
                content={"error": {"status": 403, "message": "Runtime endpoints are internal to the client node.", "tag": None}},
            )
        token = request.cookies.get("allchat_session")
        if token and token not in runtime_manager.runtimes:
            await runtime_manager.runtime_for_token(token)
        target = f"{relay_origin}{relay_base}{request.url.path}"
        if request.url.query:
            target = f"{target}?{request.url.query}"
        if path == "avatars":
            # Image uploads are excluded from the JSON/message body cap.
            body = await request.body()
        else:
            chunks: list[bytes] = []
            total = 0
            async for chunk in request.stream():
                total += len(chunk)
                if total > MAX_JSON_BODY_BYTES:
                    return JSONResponse(
                        status_code=413,
                        content={"error": {"status": 413, "message": "Request body is too large.", "tag": "body-too-large"}},
                    )
                chunks.append(chunk)
            body = b"".join(chunks)
        if request.method == "PATCH" and path.startswith("users/") and body:
            try:
                payload = json.loads(body.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                payload = None
            agent_in = payload.get("agent") if isinstance(payload, dict) else None
            if isinstance(agent_in, dict) and agent_in.pop("useDetectedCredentials", False):
                found = await detect_local_opencode()
                wanted_url = str(agent_in.get("url") or "").strip()
                wanted_user = str(agent_in.get("username") or "").strip()
                matches = (
                    bool(found["url"])
                    and bool(found["password"])
                    and (not wanted_url or wanted_url == found["url"])
                    and (not wanted_user or wanted_user == found["username"])
                )
                if not matches:
                    return JSONResponse(
                        status_code=400,
                        content={
                            "error": {
                                "status": 400,
                                "message": "No matching local OpenCode credentials were detected.",
                                "tag": "detect-missing",
                            }
                        },
                    )
                # Fill the local credential server-side so it never reaches the browser.
                agent_in["url"] = found["url"]
                agent_in["username"] = found["username"]
                agent_in["password"] = found["password"]
                body = json.dumps(payload).encode("utf-8")
        headers = {
            key: value
            for key, value in request.headers.items()
            if key.lower() not in HOP_BY_HOP and key.lower() != "content-length"
        }
        if client_token:
            headers[CLIENT_TOKEN_HEADER] = client_token
        try:
            async with httpx.AsyncClient(timeout=60.0) as client:
                upstream = await client.request(request.method, target, content=body, headers=headers)
        except httpx.HTTPError as error:
            return JSONResponse(
                status_code=502,
                content={
                    "error": {
                        "status": 502,
                        "message": f"relay unreachable at {relay_origin}: {type(error).__name__}",
                        "tag": None,
                    }
                },
            )
        # Capture login/register session cookies so the client runtime can keep
        # working even after the browser closes (and reconnect after restart).
        if request.url.path in ("/api/auth/login", "/api/auth/register") and upstream.status_code < 400:
            try:
                payload = json.loads(upstream.content.decode("utf-8"))
            except Exception:
                payload = {}
            user = payload.get("user") if isinstance(payload, dict) else None
            for header_value in upstream.headers.get_list("set-cookie"):
                match = re.search(r"allchat_session=([^;\s]+)", header_value)
                if match and user and user.get("id"):
                    await runtime_manager.add_session(match.group(1), user["id"], user.get("handle") or "")
        elif request.url.path == "/api/auth/logout" and upstream.status_code < 400 and token:
            runtime_manager.remove_session(token)
        out_headers = {
            key: value
            for key, value in upstream.headers.items()
            if key.lower() not in HOP_BY_HOP and key.lower() != "content-length"
        }
        return Response(content=upstream.content, status_code=upstream.status_code, headers=out_headers)

    @app.websocket("/ws")
    async def ws_bridge(ws: WebSocket) -> None:
        origin = ws.headers.get("origin")
        if origin:
            host = ws.headers.get("host") or ""
            try:
                origin_host = urllib.parse.urlsplit(origin).netloc
            except ValueError:
                origin_host = ""
            if not host or origin_host.lower() != host.lower():
                await ws.close(code=1008)
                return
        await ws.accept()
        try:
            headers: dict[str, str] = {}
            if client_token:
                headers[CLIENT_TOKEN_HEADER] = client_token
            # The session cookie is what the relay authenticates; without it the
            # tunnel would be anonymous.
            cookie = ws.headers.get("cookie")
            if cookie:
                headers["Cookie"] = cookie
            async with websockets.connect(
                relay_ws, open_timeout=10, max_size=None, **ws_header_kwargs(headers)
            ) as upstream:

                async def client_to_relay() -> None:
                    while True:
                        message = await ws.receive_text()
                        await upstream.send(message)

                async def relay_to_client() -> None:
                    async for message in upstream:
                        await ws.send_text(message if isinstance(message, str) else message.decode())

                tasks = [asyncio.create_task(client_to_relay()), asyncio.create_task(relay_to_client())]
                try:
                    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                finally:
                    for task in tasks:
                        task.cancel()
                    with contextlib.suppress(Exception):
                        await ws.close()
        except (WebSocketDisconnect, OSError, websockets.WebSocketException):
            with contextlib.suppress(Exception):
                await ws.close(code=1011)

    @app.get("/{full_path:path}")
    async def serve_web(full_path: str):
        if full_path.startswith("api/") or full_path == "api":
            return JSONResponse(
                status_code=404,
                content={
                    "error": {
                        "status": 404,
                        "message": f"Unknown API route: GET /{full_path}",
                        "tag": None,
                    }
                },
            )
        web_root = WEB_ROOT.resolve()
        candidate = (web_root / full_path).resolve()
        if full_path and candidate.is_relative_to(web_root) and candidate.is_file():
            return FileResponse(candidate, headers=NO_CACHE)
        return FileResponse(WEB_ROOT / "index.html", headers=NO_CACHE)

    return app


def main() -> None:
    parser = argparse.ArgumentParser(prog="allchat-client", description="AllChat client node")
    parser.add_argument("--relay", default=os.environ.get("ALLCHAT_RELAY") or os.environ.get("RELAY_URL") or "http://127.0.0.1:8899")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT") or DEFAULT_CLIENT_PORT))
    parser.add_argument("--host", default=os.environ.get("HOST") or "0.0.0.0")
    parser.add_argument(
        "--token",
        default=os.environ.get("ALLCHAT_CLIENT_TOKEN") or "",
        help="shared token presented to the relay (ALLCHAT_CLIENT_TOKEN)",
    )
    parser.add_argument(
        "--tls-cert",
        default=os.environ.get("ALLCHAT_TLS_CERT") or "",
        help="PEM certificate; enables HTTPS (browsers need HTTPS for notifications)",
    )
    parser.add_argument("--tls-key", default=os.environ.get("ALLCHAT_TLS_KEY") or "", help="PEM private key")
    parser.add_argument(
        "--tls-port",
        type=int,
        default=int(os.environ.get("ALLCHAT_TLS_PORT") or 0),
        help="Serve HTTPS on this port and redirect plain HTTP on --port to it",
    )
    args = parser.parse_args()
    if bool(args.tls_cert) != bool(args.tls_key):
        parser.error("--tls-cert and --tls-key must be provided together")

    logging.basicConfig(level=logging.INFO, format="[allchat-client] %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    scheme = "https" if args.tls_cert else "http"
    log.info("client node %s listening on %s:%s (%s)", VERSION, args.host, args.port, scheme)
    log.info("  relay %s%s", args.relay, "  (token set)" if args.token else "")
    for address in listen_hosts():
        log.info("  %s://%s:%s", scheme, address, args.port)
    if scheme == "http":
        log.warning("  plain HTTP: browsers only allow notifications on HTTPS or localhost")
    app = create_app(relay=args.relay, port=args.port, client_token=args.token, scheme=scheme)

    if args.tls_port and scheme == "https":
        # Two listeners: HTTPS where the app lives, plain HTTP only to redirect.
        import asyncio

        from uvicorn import Config, Server

        log.info("  serving HTTPS on %s, plain HTTP on %s redirects", args.tls_port, args.port)
        for address in listen_hosts():
            log.info("  https://%s:%s", address, args.tls_port)

        async def serve_both() -> None:
            https = Server(
                Config(
                    app,
                    host=args.host,
                    port=args.tls_port,
                    log_level="warning",
                    ssl_certfile=args.tls_cert,
                    ssl_keyfile=args.tls_key,
                )
            )
            redirects = Server(
                Config(create_redirect_app(args.tls_port), host=args.host, port=args.port, log_level="warning")
            )
            try:
                await asyncio.gather(https.serve(), redirects.serve())
            except SystemExit:
                # uvicorn exits the process when a bind fails; explain which port.
                log.error(
                    "could not bind: check that %s (HTTP) and %s (HTTPS) are free",
                    args.port,
                    args.tls_port,
                )
                raise SystemExit(1) from None

        asyncio.run(serve_both())
        return

    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        log_level="warning",
        ssl_certfile=args.tls_cert or None,
        ssl_keyfile=args.tls_key or None,
    )


if __name__ == "__main__":
    main()

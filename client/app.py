"""The AllChat client node.

Serves the web UI from this host's own origin and proxies the relay. It holds no
chat state: restarting it loses nothing, and every API call is answered by the
relay.
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import logging
import os
import pathlib
import time
import urllib.parse
from typing import Any

import httpx
import uvicorn
import websockets
from fastapi import FastAPI, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response

from shared.config import DEFAULT_CLIENT_PORT, PROJECT_ROOT, VERSION, WEB_ROOT, listen_hosts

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
    return {"additional_headers": headers} if major >= 14 else {"extra_headers": headers}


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


def create_app(*, relay: str, port: int = DEFAULT_CLIENT_PORT, client_token: str = "") -> FastAPI:
    relay_url = urllib.parse.urlsplit(relay)
    if relay_url.scheme not in ("http", "https"):
        raise SystemExit(f"relay URL must be http(s)://, got {relay_url.scheme}")
    relay_origin = f"{relay_url.scheme}://{relay_url.netloc}"
    relay_base = relay_url.path.rstrip("/")
    relay_ws_scheme = "wss" if relay_url.scheme == "https" else "ws"
    relay_ws = f"{relay_ws_scheme}://{relay_url.netloc}{relay_base}/ws"
    started_at = time.monotonic()

    app = FastAPI(title="AllChat client node", version=VERSION)
    app.state.relay = relay_origin

    @app.get("/__client")
    async def identity() -> dict:
        return {
            "ok": True,
            "role": "client",
            "version": VERSION,
            "relay": relay_origin,
            "port": port,
            "uptime": round(time.monotonic() - started_at),
        }

    @app.api_route(
        "/api/{path:path}",
        methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS", "HEAD"],
    )
    async def proxy(path: str, request: Request) -> Response:
        target = f"{relay_origin}{relay_base}{request.url.path}"
        if request.url.query:
            target = f"{target}?{request.url.query}"
        body = await request.body()
        headers = {
            key: value for key, value in request.headers.items() if key.lower() not in HOP_BY_HOP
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
        out_headers = {
            key: value
            for key, value in upstream.headers.items()
            if key.lower() not in HOP_BY_HOP and key.lower() != "content-length"
        }
        return Response(content=upstream.content, status_code=upstream.status_code, headers=out_headers)

    @app.websocket("/ws")
    async def ws_bridge(ws: WebSocket) -> None:
        await ws.accept()
        try:
            headers = {CLIENT_TOKEN_HEADER: client_token} if client_token else None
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
        candidate = (WEB_ROOT / full_path).resolve()
        if full_path and str(candidate).startswith(str(WEB_ROOT.resolve())) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(WEB_ROOT / "index.html")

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
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="[allchat-client] %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    log.info("client node %s listening on %s:%s", VERSION, args.host, args.port)
    log.info("  relay %s%s", args.relay, "  (token set)" if args.token else "")
    for address in listen_hosts():
        log.info("  http://%s:%s", address, args.port)
    uvicorn.run(
        create_app(relay=args.relay, port=args.port, client_token=args.token),
        host=args.host,
        port=args.port,
        log_level="warning",
    )


if __name__ == "__main__":
    main()

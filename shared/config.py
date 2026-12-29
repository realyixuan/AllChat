"""Static configuration shared by both roles."""

from __future__ import annotations

import os
import pathlib

from . import __version__

VERSION = __version__

PACKAGE_ROOT = pathlib.Path(__file__).resolve().parent
PROJECT_ROOT = PACKAGE_ROOT.parent
WEB_ROOT = PROJECT_ROOT / "web"

#: Where the relay persists its JSON store.
DATA_DIR = pathlib.Path(os.environ.get("DATA_DIR") or (PROJECT_ROOT / "data")).resolve()

MAX_HOPS = int(os.environ.get("ALLCHAT_MAX_HOPS") or 300) or 300
#: Client-node local state (captured sessions, runtime OpenCode session map).
CLIENT_DATA_DIR = pathlib.Path(
    os.environ.get("CLIENT_DATA_DIR") or os.environ.get("ALLCHAT_CLIENT_DATA_DIR") or (PROJECT_ROOT / "data" / "client")
).resolve()
MAX_TEXT = 20_000
#: Maximum UTF-8 byte size of a message's text (1 MB). Image/file uploads use
#: their own limits and are not counted against this cap.
MAX_MESSAGE_BYTES = 1024 * 1024
#: Maximum raw JSON request body (message text + escaping/meta headroom).
MAX_JSON_BODY_BYTES = 3 * 1024 * 1024
MAX_TOOL_OUTPUT = 16_000
DEFAULT_TOOL_TIMEOUT = 20_000
JOB_TTL_MS = 120_000
MAX_MESSAGES_PER_ROOM = 2_000

DEFAULT_RELAY_PORT = 8899
DEFAULT_CLIENT_PORT = 8900


def listen_hosts() -> list[str]:
    """Every non-loopback IPv4 address this host is reachable on."""
    import socket

    hosts: list[str] = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
            probe.connect(("192.0.2.1", 9))  # reserved address, no packets are sent
            hosts.append(probe.getsockname()[0])
    except OSError:
        pass

    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            address = info[4][0]
            if address not in hosts:
                hosts.append(address)
    except OSError:
        pass
    return [host for host in hosts if not host.startswith("127.")]

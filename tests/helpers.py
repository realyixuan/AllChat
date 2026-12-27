"""Shared helpers for the integration tests."""

from __future__ import annotations

import atexit
import ctypes
import json
import os
import pathlib
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request

import httpx

PROJECT_ROOT = pathlib.Path(__file__).resolve().parent.parent
PYTHON = str(PROJECT_ROOT / ".venv" / "bin" / "python")
if not pathlib.Path(PYTHON).exists():
    PYTHON = sys.executable

_TEST_PARENT_PID = os.getpid()
_LIVE_PROCESSES: set["Process"] = set()
_LIVE_LOCK = threading.Lock()


def _child_setup() -> None:
    """Make test children die with the test runner.

    The test runner may be killed with SIGKILL (timeout, cancelled agent session),
    in which case teardown never runs. On Linux, PR_SET_PDEATHSIG asks the kernel
    to send SIGTERM when the parent process disappears. Also check for the race
    where the parent died before prctl() was called.
    """
    if sys.platform.startswith("linux"):
        try:
            libc = ctypes.CDLL("libc.so.6", use_errno=True)
            libc.prctl(1, signal.SIGTERM)  # PR_SET_PDEATHSIG
        except Exception:  # noqa: BLE001 - best effort; start_new_session still helps
            pass
    if os.getppid() != _TEST_PARENT_PID:
        os._exit(1)


@atexit.register
def _stop_live_processes() -> None:
    with _LIVE_LOCK:
        live = list(_LIVE_PROCESSES)
    for process in live:
        try:
            process.stop()
        except Exception:  # noqa: BLE001 - cleanup must not mask the test result
            pass


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def wait_for(predicate, *, timeout: float = 20.0, interval: float = 0.1, label: str = "condition"):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            value = predicate()
            if value:
                return value
        except Exception as error:  # noqa: BLE001 - retries are the point
            last_error = error
        time.sleep(interval)
    raise TimeoutError(f"timed out waiting for {label}" + (f": {last_error}" if last_error else ""))


def _maybe_json(raw: str):
    if not raw:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return raw


def http_json(
    url: str,
    *,
    method: str = "GET",
    body: dict | None = None,
    timeout: float = 10.0,
    headers: dict | None = None,
):
    data = None if body is None else json.dumps(body).encode()
    request = urllib.request.Request(url, data=data, method=method)
    if data is not None:
        request.add_header("content-type", "application/json")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8", "replace")
            return response.status, _maybe_json(raw), dict(response.headers)
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
        return error.code, _maybe_json(raw), dict(error.headers)


class Process:
    """A child process with captured output.

    Each child runs in its own process group and receives PR_SET_PDEATHSIG on
    Linux, so killing the test runner or cancelling a test run cannot leave
    relay/client listeners behind. ``stop()`` also kills the whole group on
    timeout so nested tool subprocesses are cleaned up.
    """

    def __init__(self, argv: list[str], env: dict | None = None, cwd: pathlib.Path | None = None):
        self.output = ""
        self._stopped = False
        self.process = subprocess.Popen(
            argv,
            cwd=str(cwd or PROJECT_ROOT),
            env={**os.environ, **(env or {})},
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
            start_new_session=True,
            preexec_fn=_child_setup if os.name == "posix" else None,
        )
        with _LIVE_LOCK:
            _LIVE_PROCESSES.add(self)
        self._thread = threading.Thread(target=self._drain, daemon=True)
        self._thread.start()

    def _drain(self) -> None:
        assert self.process.stdout is not None
        try:
            for line in self.process.stdout:
                self.output += line
        except ValueError:
            pass

    def _signal_group(self, sig: int) -> None:
        try:
            os.killpg(self.process.pid, sig)
        except (ProcessLookupError, PermissionError):
            pass

    def stop(self) -> None:
        if not self._stopped:
            self._stopped = True
            with _LIVE_LOCK:
                _LIVE_PROCESSES.discard(self)
            if self.process.poll() is None:
                self._signal_group(signal.SIGTERM)
                try:
                    self.process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    self._signal_group(signal.SIGKILL)
                    try:
                        self.process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        pass
            else:
                # Even if the direct child exited, clean up any stragglers in its group.
                self._signal_group(signal.SIGKILL)
        if self.process.stdout is not None:
            try:
                self.process.stdout.close()
            except ValueError:
                pass

    def __enter__(self) -> "Process":
        return self

    def __exit__(self, *_exc) -> None:
        self.stop()


def start_relay(*, port: int, data_dir: pathlib.Path, env: dict | None = None) -> Process:
    return Process(
        [PYTHON, "-m", "server"],
        env={
            "PORT": str(port),
            "HOST": "127.0.0.1",
            "DATA_DIR": str(data_dir),
            "ALLCHAT_DISABLE_AUTODETECT": "1",
            **(env or {}),
        },
        cwd=PROJECT_ROOT,
    )


def start_client(
    *,
    port: int,
    relay: str,
    token: str | None = None,
    data_dir: pathlib.Path | None = None,
    env: dict | None = None,
) -> Process:
    if data_dir is None:
        import tempfile

        data_dir = pathlib.Path(tempfile.mkdtemp(prefix="allchat-client-"))
    argv = [PYTHON, "-m", "client", "--relay", relay, "--port", str(port), "--host", "127.0.0.1"]
    if token:
        argv += ["--token", token]
    return Process(
        argv,
        cwd=PROJECT_ROOT,
        env={
            "CLIENT_DATA_DIR": str(data_dir),
            "ALLCHAT_DISABLE_AUTODETECT": "1",
            **(env or {}),
        },
    )


def wait_health(base: str, headers: dict | None = None) -> None:
    wait_for(
        lambda: http_json(f"{base}/api/health", headers=headers)[1].get("ok"),
        label=f"relay health at {base}",
    )


DEMO_PASSWORD = "secret123"


class Api:
    """Authenticated JSON client. Cookies are kept by httpx."""

    def __init__(self, base: str):
        self.base = base
        self.http = httpx.Client(base_url=base, timeout=15.0)
        self.user: dict | None = None

    def request(self, method: str, path: str, **kwargs):
        response = self.http.request(method, path, **kwargs)
        try:
            body = response.json()
        except ValueError:
            body = response.text
        return response.status_code, body, dict(response.headers)

    def get(self, path, **kwargs):
        return self.request("GET", path, **kwargs)

    def post(self, path, **kwargs):
        return self.request("POST", path, **kwargs)

    def patch(self, path, **kwargs):
        return self.request("PATCH", path, **kwargs)

    def delete(self, path, **kwargs):
        return self.request("DELETE", path, **kwargs)

    def register(self, *, handle: str, password: str = DEMO_PASSWORD, team: str | None = None, **extra) -> dict:
        # `team` is accepted for older call sites; the relay has no teams any more.
        status, body, _ = self.post(
            "/api/auth/register",
            json={
                "handle": handle,
                "password": password,
                "displayName": extra.pop("displayName", handle.title()),
                **extra,
            },
        )
        assert status == 200, body
        self.user = body["user"]
        return body

    def login(self, handle: str, password: str = DEMO_PASSWORD) -> dict:
        status, body, _ = self.post("/api/auth/login", json={"handle": handle, "password": password})
        assert status == 200, body
        self.user = body["user"]
        return body

    def session_token(self) -> str:
        return self.http.cookies.get("allchat_session", "")

    def close(self) -> None:
        self.http.close()

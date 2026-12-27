# Deploying AllChat

AllChat can run as one process (laptop demo) or as two roles:

```
[ browser ] --http--> [ client node, port 8900 ] --proxy--> [ relay, port 8899 ]
   user's host              user's host                       one host anywhere
```

- **Relay** — stores users, rooms, messages and auth; switches messages/events between
  client nodes (including group forwarding). It runs no agents/tools/OpenCode. It is the
  only canonical chat-state source of truth.
- **Client node** — one per user host. Serves the web UI, forwards `/api/*` and `/ws`
  to the relay, and hosts the persistent per-user agent/tool runtime + OpenCode calls.
  It keeps only local runtime state (captured sessions + OpenCode session map under
  `CLIENT_DATA_DIR`, default `./data/client`; packaged installs use
  `/var/lib/allchat/client`, created for the `allchat` service user).

Users open `http://<their-own-host>:8900`. The relay does not need to be reachable
from their browser, and it deliberately serves no web UI: opening the relay port in a
browser returns a `404` that points at the client node.

Both roles are Python (FastAPI + uvicorn).

---

## 1. Requirements

| Item | Requirement |
|------|-------------|
| OS | Linux with systemd |
| Python | ≥ 3.10 with `venv` (`python3 -m venv --help`) |
| Privileges | `root` for the installers (`sudo`) |
| Network | Relay reachable from each client node on the relay port |

Optional, only for live agent replies:

- An OpenCode service reachable from the client node runtime (not the browser).
- Redis/PostgreSQL if you want the demo `@redis`/`@pg` tools to answer (tools run on
  the client-node host).

Node.js is **not** required at runtime. It is only used by the optional browser
smoke test (`npm run test:ui`).

---

## 2. Install the relay

On the machine that will switch messages:

```bash
git clone <repo> allchat && cd allchat
sudo ./deploy/install-server.sh --port 8899
```

Defaults: prefix `/opt/allchat`, service user `allchat`, data dir `/var/lib/allchat`.

Useful flags:

```bash
sudo ./deploy/install-server.sh --port 8899 --prefix /opt/allchat --user allchat
./deploy/install-server.sh --port 8899 --dry-run    # print the unit, change nothing
```

Verify:

```bash
curl -s http://127.0.0.1:8899/api/health
# {"ok":true,"version":"0.2.0",...}

systemctl status allchat-server --no-pager
journalctl -u allchat-server -f
```

The relay prints every LAN URL it is reachable on at boot, and binds `0.0.0.0`.

---

## 3. Install a client node

On each host where people chat:

```bash
git clone <repo> allchat && cd allchat
sudo ./deploy/install-client.sh --relay http://<relay-host>:8899 --port 8900
```

Verify the node and its uplink:

```bash
curl -s http://127.0.0.1:8900/__client
# {"ok":true,"role":"client","version":"0.2.0","relay":"http://...:8899",...}

curl -s http://127.0.0.1:8900/api/health   # proxied from the relay
```

Then open the UI from any machine that can reach the host:

```
http://<client-host>:8900
```

### Requiring a client token (recommended)

Give the relay a secret and the same secret to every client node:

```bash
TOKEN=$(openssl rand -hex 24)
sudo ./deploy/install-server.sh --port 8899 --token "$TOKEN"
sudo ./deploy/install-client.sh --relay http://<relay-host>:8899 --port 8900 --token "$TOKEN"
```

With a token set, the relay answers `401` (`tag: "client-token"`) to any `/api`
request without `x-allchat-client`, and refuses `/ws` upgrades with HTTP 403. A
client node adds the header automatically, so users still just open their own host.
Rotate by reinstalling both roles with a new token.

This is defence in depth, not a replacement for the firewall: keep the relay port
private to the client hosts.

---

## 4. What the installers do

1. Check root, `python3` ≥ 3.10 and `venv`.
2. Create the system service account (`allchat`, no login shell).
3. Copy the project to `/opt/allchat` (excluding `.git`, `.venv`, `node_modules`,
   `data`, `.artifacts`).
4. Create `/opt/allchat/.venv` and `pip install -r requirements.txt` into it.
5. Create `/var/lib/allchat` (mode `0750`, owned by the service user) — relay only.
6. Write `/etc/systemd/system/allchat-{server,client}.service`.
7. `systemctl daemon-reload` + `enable --now`.
8. Print the unit path, log command and restart command.

The rendered unit looks like:

```ini
[Unit]
Description=AllChat client node (web UI + relay uplink)
After=network-online.target

[Service]
Type=simple
User=allchat
Group=allchat
WorkingDirectory=/opt/allchat
Environment=ALLCHAT_RELAY=http://chat.lan:8899
Environment=PORT=8900
Environment=HOST=0.0.0.0
Environment=PYTHONUNBUFFERED=1
ExecStart=/opt/allchat/.venv/bin/python -m client
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
```

The interpreter is pinned to the virtualenv created at install time, so the service
never depends on a user's shell `PATH`.

---

## 4a. Accounts, teams and TLS

- Registration is open by default; anyone who can reach the client node can create
  an account. Restrict the network if that is not what you want.
- Registration is open and shared: every account joins one workspace and can see
  every participant and room. Restrict network access if the deployment is exposed.
- Sessions are `HttpOnly`, `SameSite=Lax` cookies, `Secure` only over HTTPS.
  **Terminate TLS in front of the client node** (Caddy/nginx) for anything beyond a
  trusted LAN, otherwise cookies travel in clear text.
- **Desktop notifications need HTTPS.** Chrome only exposes the Notification API in a
  secure context; `http://localhost` counts, but `http://192.168.x.x` does not, and
  the account menu will say "Needs HTTPS (or localhost)".
  The client node can serve TLS itself:

  ```bash
  sudo mkdir -p /etc/allchat/tls
  sudo openssl req -x509 -newkey rsa:2048 -nodes -days 825 \
    -keyout /etc/allchat/tls/key.pem -out /etc/allchat/tls/cert.pem \
    -subj "/CN=AllChat" \
    -addext "subjectAltName=IP:<this-host-ip>,DNS:localhost"

  # /etc/default/allchat-client
  ALLCHAT_TLS_CERT=/etc/allchat/tls/cert.pem
  ALLCHAT_TLS_KEY=/etc/allchat/tls/key.pem
  ALLCHAT_TLS_PORT=9443
  systemctl restart allchat-client
  ```

  With `ALLCHAT_TLS_PORT` set, the node serves HTTPS there and keeps the plain
  `PORT` (8900) alive only to redirect, so old `http://` bookmarks do not fail with
  `ERR_EMPTY_RESPONSE` — they get a `308` to the HTTPS port. Users then accept the
  certificate once and use `https://<host>:9443`.

  A self-signed certificate makes Chrome show **“your connection is not private”**
  (the issuer is unknown). Either click *Advanced → Proceed* once, or generate a
  locally trusted CA so the warning disappears for good:

  ```bash
  sudo ./deploy/tls.sh --ip <this-host-ip> --port 9443
  ```

  The script creates `data/tls/ca.pem` plus a server certificate signed by it, then
  installs the CA into the system store and the Chromium/Chrome NSS databases.
  **Restart the browser completely** afterwards — NSS entries are read at startup.
  Re-running keeps the existing CA, so already-trusted clients stay valid.
  Firefox keeps its own store; import `data/tls/ca.pem` there once.

  For a publicly trusted certificate, put Caddy/nginx with a real domain in front
  and leave the node on HTTP instead.
- Passwords are scrypt-hashed in `/var/lib/allchat/store.json` (mode 0600). Back it
  up accordingly; there is no password-reset flow yet.
- The relay port should stay reachable only by client nodes, and a
  `ALLCHAT_CLIENT_TOKEN` should be set (see §3).

## 5. Operations

```bash
# status / logs
systemctl status allchat-server
journalctl -u allchat-server -f --since today

# restart after changing a unit or config
systemctl restart allchat-client

# stop without disabling
systemctl stop allchat-client
```

Ports to open on the firewall:

| Host | Port | Protocol | Who connects |
|------|------|----------|--------------|
| relay | 8899 | TCP (HTTP + WS) | client nodes |
| client node | 8900 | TCP (HTTP + WS) | browsers |

Only the client port needs to be reachable by users. The relay port can stay on a
private network.

### Upgrading

```bash
cd allchat && git pull
sudo ./deploy/install-server.sh --port 8899      # or install-client.sh with its flags
systemctl restart allchat-server
```

The installer re-copies the tree, recreates the virtualenv if needed and reinstalls
`requirements.txt`. Chat data in `/var/lib/allchat` is not touched.

### Uninstalling

```bash
sudo ./deploy/install-server.sh --uninstall           # stop, disable, remove unit
sudo ./deploy/install-server.sh --uninstall --purge   # also delete /opt/allchat
```

`/var/lib/allchat` (message history) is never deleted automatically. Remove it by
hand if you really mean to.

---

## 6. Local two-role run

There is no single-process mode: the relay never serves the UI. For a laptop demo
start both roles together:

```bash
npm run setup     # once: creates .venv and installs requirements
npm run dev       # relay :8899 + client :8900; open :8900
```

`deploy/dev.sh` honours `RELAY_PORT`, `CLIENT_PORT`, `HOST` and
`ALLCHAT_CLIENT_TOKEN`. Or run the roles by hand:

```bash
.venv/bin/python -m server    # terminal 1
.venv/bin/python -m client --relay http://127.0.0.1:8899 --port 8900  # terminal 2
```

---

## 7. Packages and releases

Build a source tarball and a Debian package locally:

```bash
./deploy/package.sh                       # version from package.json
./deploy/package.sh --version 0.2.0 --outdir dist
```

Outputs `allchat-<version>.tar.gz` and `allchat_<version>_<arch>.deb`.

Install the package:

```bash
sudo apt-get install ./allchat_0.2.0_amd64.deb
```

It installs `/opt/allchat`, both systemd units, `/usr/bin/allchat-{server,client}`
and `/etc/default/allchat-{server,client}`, creates the `allchat` account and
`/var/lib/allchat`, then enables and starts both roles. The package depends on the
distro's `python3-fastapi`, `python3-uvicorn`, `python3-httpx` and
`python3-websockets`, so no virtualenv or network access is needed at install time.

The relay serves no UI; open the client node:

```bash
curl -s http://127.0.0.1:8900/__client
```

Edit `/etc/default/allchat-*` to change ports, the relay URL or the client token,
then `systemctl restart allchat-server allchat-client`.

Remove it with `sudo apt-get remove allchat`; `sudo apt-get purge allchat` also
deletes `/opt/allchat`, `/var/lib/allchat` and the service account.

### Automated releases

`.github/workflows/release.yml` runs on every `v*` tag:

1. installs the Python dependencies and runs the full test suite;
2. builds the tarball and the `.deb` with `deploy/package.sh`;
3. writes `SHA256SUMS`;
4. installs the `.deb` on the runner and checks that the client serves the UI while
   the relay refuses to;
5. uploads the artifacts and attaches them to a GitHub release for the tag.

```bash
git tag v0.2.0 && git push origin v0.2.0
```

A manual **release → Run workflow** builds the artifacts without publishing a release.

## 7. Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| Opening the relay port shows `404 relay-only` | expected: the relay has no UI | open the client node port instead |
| `401 client-token` in the UI | relay requires a token, node has none or wrong | reinstall the client with the matching `--token` |
| `ERR_EMPTY_RESPONSE` on the client port | plain HTTP aimed at a TLS-only port | set `ALLCHAT_TLS_PORT` so 8900 redirects, or open `https://…` explicitly |
| No desktop notification appears | permission off, or the message was in the room you are reading | open **Account → Desktop notifications**: it must say *On*; press *Send test*. Notifications never fire for your own messages or the room you are looking at |
| Notification menu says *Not enabled yet* | permission was never granted for **this origin** | click *Enable* and allow the prompt |
| Notification menu says *Blocked* | denied earlier in Chrome | `chrome://settings/content/notifications` → allow the origin |
| *Send test* works but real messages do not | the tab was focused on that same room | switch rooms or focus another app |
| Browser shows the UI but messages never load | client node cannot reach the relay | `curl http://<relay>:8899/api/health` from the client host; check `ALLCHAT_RELAY` in the unit |
| API returns `502 {"error": ... "relay unreachable"}` | relay down or URL wrong | `journalctl -u allchat-client`, then fix `ALLCHAT_RELAY` |
| `systemctl status` shows `EADDRINUSE` | port taken | reinstall with another `--port`, or stop the other process |
| Web UI works, WebSocket stays offline | proxy in the middle blocks upgrades | nothing should terminate the connection; the node bridges `/ws` |
| Agents never reply | client node runtime cannot reach OpenCode, or runtime has no captured session | check `CLIENT_DATA_DIR`, OpenCode URL/config, and `journalctl -u allchat-client`; sign in again through the client node |
| `python3-venv is missing` | distro splits venv out | `apt install python3-venv` (or the distro equivalent) then re-run |
| `pip install` fails behind a proxy | no package index access | pre-create `.venv` with a wheel cache, or set `PIP_INDEX_URL` |
| `port must be a number` | bad `--port` | pass a numeric port |
| Service exits with `ModuleNotFoundError` | venv not created | re-run the installer, or `cd /opt/allchat && sudo -u allchat .venv/bin/pip install -r requirements.txt` |

Check which relay a host is attached to at any time:

```bash
curl -s http://127.0.0.1:8900/__client
```

---

## 8. File map on a deployed host

```text
/opt/allchat/                         installed tree
  allchat/relay.py                    relay entry (python -m allchat relay), no UI
  allchat/client_node.py              client node entry (python -m client)
  allchat/…                           router, store, tools, OpenCode client
  web/                                web UI assets
  tools/*.py                          tool scripts
  requirements.txt                    runtime dependencies
  .venv/                              virtualenv used by systemd
  DEPLOY.md                           this file
/etc/systemd/system/allchat-server.service
/etc/systemd/system/allchat-client.service
/var/lib/allchat/store.json           relay data (mode 0600), relay only
/var/lib/allchat/client/runtime-sessions.json  client runtime local state (mode 0600)
```

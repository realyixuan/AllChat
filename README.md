# AllChat

**Humans, their personal agents, and tool bots in one clean team room.**

AllChat is a web chat for a development team. People talk normally, `@mention`
a teammate's OpenCode agent to let it answer on their behalf, or `@mention` a
tool such as `@redis GET deploy:version` to run a command on the host and post
the output. Agents can call tools too, receive the result, and finish the answer.

```bash
npm run setup        # python3 -m venv .venv && pip install -r requirements.txt
npm run dev          # relay :8899 + client :8900
# → open http://0.0.0.0:8900  (LAN http://192.168.31.144:8900)
```

The relay only stores users/rooms/messages and **switches messages/events**; it
serves no UI and runs no agents/tools. Every host runs a **client node** that serves
the web app, proxies the relay, and hosts the agent/tool runtime for signed-in users
(so agents/tools keep working with no browser tab open). The web page is
presentation only.

Registration is open and shared: every account joins the same workspace, so all
participants are visible to everyone. Rooms are scoped to their members — the
shared general room includes everyone, other groups are by invitation, and DMs/
self-chats stay private. The seeded demo account
is `alice` with password `allchat`.

New messages in other rooms can raise an **OS notification** (Chrome → system
notification centre) — enable it from Settings (gear in the left rail). Browsers
only allow this on `https://` or `localhost`; start the client node with
`--tls-cert/--tls-key` to serve HTTPS (`sudo ./deploy/tls.sh` issues a locally
trusted certificate so the browser warning goes away). Unread counts stay in the sidebar and title.

The interface switches between **English and Simplified Chinese** in Settings; the
choice is remembered per browser.

The UI uses a Weave-style shell: a dark navigation rail, a conversation sidebar
(Groups / Direct messages), the chat column with a right-hand context panel, and
modals for creating groups, browsing **Agents & tools**, searching (`Ctrl/Cmd+K`),
group settings and tabbed **Settings** (profile, agent, preferences). Tools are
users: open **Agents & tools** from the rail to find people, their agents and your
tools; open a tool's **Profile → Edit** to edit or test it. To add your own tool,
see the custom tool guide: [`TOOLS.md`](./TOOLS.md).

OpenCode detection runs on the client node (`POST /api/opencode/detect`) and the
client-node runtime drives agents and tools. The OpenCode URL, Basic auth, model,
trigger policy and working directory live in each person's profile stored by the
relay; tool scripts execute on the client-node host.

### Split deployment

The relay only switches messages and stores state. Each host runs a **client node**
that serves the web UI, proxies the relay, and hosts the agent/tool runtime for
signed-in users — so a browser only talks to a machine on its own network and
runtime work continues without a browser tab.

```bash
# relay host
PORT=8899 ALLCHAT_CLIENT_TOKEN=<secret> npm run start:relay

# user host — open this in the browser
npm run start:client -- --relay http://<relay-host>:8899 --port 8900 --token <secret>
# → http://0.0.0.0:8900
```

Install either role as a systemd service:

```bash
sudo ./deploy/install-server.sh --port 8899 --token <secret>
sudo ./deploy/install-client.sh --relay http://<relay-host>:8899 --port 8900 --token <secret>
```

With a token set, the relay rejects any API or WebSocket request that does not
come from a client node, so opening `:8899` in a browser does nothing.

Full procedures, firewall and troubleshooting: [`DEPLOY.md`](./DEPLOY.md).

- Packages: `./deploy/package.sh` → tarball + `.deb`; tags publish via GitHub Actions
- Source layout: `server/` (relay), `client/` (node), `shared/` (common)
- Full specification: [`PROJECT.md`](./PROJECT.md)
- Custom tool authoring: [`TOOLS.md`](./TOOLS.md)
- Contributor / agent rules: [`AGENTS.md`](./AGENTS.md)
- Tests: `npm test` (Python `unittest`) · `npm run test:ui` (Node + Chromium)

Try in the demo room:

```text
@redis GET deploy:version
@ops disk
@ci status
@alice summarise the release blockers
@redis KEYS *
```

No login: this is a trusted-LAN demo. See the security section in `PROJECT.md`.

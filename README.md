# AllChat

**Humans, their personal agents, and tool bots in one WeChat-style room.**

AllChat is a web chat for a development team. People talk normally, `@mention`
a teammate's OpenCode agent to let it answer on their behalf, or `@mention` a
tool such as `@redis GET deploy:version` to run a command on the host and post
the output. Agents can call tools too, receive the result, and finish the answer.

```bash
npm run setup        # python3 -m venv .venv && pip install -r requirements.txt
npm start
# → http://0.0.0.0:8899
# → LAN http://192.168.31.144:8899
```

Tools are users: open the **Contacts** tab in the sidebar to see people and
tools in one side list, then edit or test them there.

The relay auto-detects a local OpenCode service (`opencode service status` +
`~/.config/opencode/service.json`) and attaches it to the demo profiles. Agents
are driven by the browser: the OpenCode URL, Basic auth, model, trigger policy
and working directory live in each person's profile.

### Split deployment

The relay only switches messages. Each host runs a **client node** that serves
the web UI itself and proxies the relay, so a browser only talks to a machine on
its own network.

```bash
# relay host
PORT=8899 npm run start:relay

# user host — open this in the browser
npm run start:client -- --relay http://<relay-host>:8899 --port 8900
# → http://0.0.0.0:8900
```

Install either role as a systemd service:

```bash
sudo ./deploy/install-server.sh --port 8899
sudo ./deploy/install-client.sh --relay http://<relay-host>:8899 --port 8900
```

Full procedures, firewall and troubleshooting: [`DEPLOY.md`](./DEPLOY.md).

- Full specification: [`PROJECT.md`](./PROJECT.md)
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

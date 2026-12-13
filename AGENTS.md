# AGENTS.md — working rules for AllChat

AllChat is an **agent-oriented team chat**: humans, their personal OpenCode agents, and
scriptable tool bots share rooms. The authoritative description is [`PROJECT.md`](./PROJECT.md).
Read it before changing anything.

## Hard rule: keep the description in sync

**Every time a feature, behaviour, API, data field, protocol, UI element, config option,
or test workflow changes, `PROJECT.md` must be updated in the same change.**

- Update the affected section(s) **and** add a row to the
  [Change log](./PROJECT.md#14-change-log) with the date and a one-line summary.
- Keep the HTTP API table, data model, routing rules, and run instructions exact — they
  are used as the contract by the client, the runtime, and future agents.
- If a change contradicts the spec, change the spec first (or in the same commit) and
  explain why in the change log.
- `README.md` must stay a short, correct quick start; deep detail belongs in
  `PROJECT.md`.

This rule applies to humans and AI agents alike. A feature is not "done" until the
description matches the code.

## Architecture rules

1. **The relay does not host agents.** It stores chat state, routes messages, runs tools,
   and proxies OpenCode. Do not embed an LLM loop in the server.
2. **Agents are browser-driven in v1.** The client receives `agent:job` events and calls
   `POST /api/agent/invoke`; the server proxies credentials and talks to OpenCode. Keep
   this contract unless the roadmap item for a server-side runtime is implemented (then
   update `PROJECT.md`).
3. **Routing is server-authoritative.** Mention parsing, `depth`, `chainId`, and
   `responders` are computed in `server/router.py`. Never trust client-supplied depth or
   responder lists.
4. **Tools are participants.** Keep the same membership/mention/message model; only the
   executor differs. Tool commands are configured templates executed in
   `server/tools.py`.
5. **Python owns the runtime.** Relay and client node are FastAPI/uvicorn apps; do not
   reintroduce a Node server. Node is only test tooling for the browser smoke test.
6. **The client node is stateless.** `client/app.py` serves `web/` and proxies;
   never cache or replicate chat state there.
7. **The relay serves no UI.** `server/app.py` must never expose `web/` assets; it is
   infrastructure. Browsers reach chat only through a client node. Keep it that way when
   adding endpoints, and keep `ALLCHAT_CLIENT_TOKEN` enforcement working.
8. **No build step.** The web client is plain ES modules; vendor browser libraries under
   `web/vendor/`. `npm run setup && npm start` must always be enough.
9. **Bind `0.0.0.0`.** Never default a role to loopback. Print LAN URLs on boot.
10. **Safety.** Enforce `MAX_HOPS`, per-chain responder dedupe, tool timeouts and output
   truncation. Sanitise Markdown with DOMPurify. Never render raw HTML from users.
11. **Secrets.** OpenCode passwords live in `data/store.json` (mode 0600) and are never
   included in participant API responses. Do not commit `data/` or `.env` files.

## File map

```text
server/                 RELAY role (`python -m server`)
server/app.py           FastAPI app: REST, WebSocket hub, routing, agent calls (no UI)
server/store.py         JSON persistence (atomic, 0600) + debounce
server/seed.py          Demo team, rooms, tools, history
server/router.py        Mention parsing + trigger/loop policy
server/tools.py         Execute tool scripts safely, truncate, timeout
server/opencode.py      OpenCode V2 client, session map, polling, prompt contract

client/                 CLIENT role (`python -m client`)
client/app.py           FastAPI app: serves web/ and proxies a relay (stateless)

shared/                 code both roles import
shared/config.py        paths, limits, LAN address discovery
shared/util.py          ids, sanitisation, shell quote, SSRF guard
web/index.html          Shell markup
web/css/styles.css      Theme: base layout + refined override block
web/js/*.js             api, state, render, markdown, agent runtime, app
web/vendor/             marked + DOMPurify
tools/*.py              Demo tool scripts (redis, ops, ci, files)
tests/*.py              unittest: router, tools, relay, client node, installers
deploy/install-*.sh     systemd installers (venv + unit, --token)
deploy/dev.sh           run relay + client together for local work
deploy/package.sh       build the source tarball and the .deb
deploy/deb/             unit/default/postinst files used by the package
.github/workflows/      release workflow: test, package, smoke-test, publish
```

## Conventions

- Python 3.10+ only for the runtime; 4-space indent, type hints, `from __future__ import annotations`.
- Node/ESM is confined to `test/ui.test.mjs` (browser tooling).
- Keep server modules free of UI assumptions; keep UI modules free of `eval`/inline HTML.
- Every new REST endpoint gets input validation, a JSON error shape, and a row in the
  `PROJECT.md` API table.
- Every new message kind or meta field must be reflected in the data model and UI spec.
- **Identity comes from the session.** Never accept an author/actor id from a request
  body for authorization; use `request.state.user` (HTTP) or the session-bound socket.
  There is one shared workspace: do not reintroduce per-team partitioning.
- **Credentials stay server-side.** Passwords are scrypt hashes; never return them or
  log them. New auth logic needs tests for the 401 path and for authorisation failures.

- **Notifications are opt-in.** `web/js/notify.js` owns permission and preferences; never prompt on load, and never notify for the user's own messages or the room they are reading.
- **UI strings go through i18n.** Import `t()` from `web/js/i18n.js`; never hardcode
  a human phrase in `web/js/*`. Add the key to both `en` and `zh` (the browser smoke
  test fails when the dictionaries diverge). Static markup uses `data-i18n*`
  attributes. Server-side toasts carry `code` + `params` with an English `message`
  fallback instead of pre-translated text.
- Prefer small, composable functions and explicit names over clever one-liners.

## Testing before declaring done

```bash
npm run setup       # create .venv and install requirements (once)
npm test            # python -m unittest discover -s tests -v
npm run test:ui     # headless Chromium smoke (relay + client; needs Node + puppeteer-core)
npm run dev         # local relay + client, open the client port
./deploy/package.sh # artifacts for a release (CI does this on tags)
```

Add a test for every routing rule, parser edge case, or executor change. Run the UI smoke
test when touching `web/`, and verify markdown/code-block sanitisation.

## Git

- **Never commit without explicit permission from the user in the current conversation.**
- When asked to prepare a commit, build the diff report page first, summarize it, and
  wait for approval. Do not push unless separately asked.

## Secrets / local environment

- The local OpenCode service is auto-detected at boot (`opencode service status` plus
  `~/.config/opencode/service.json`). This is a convenience for the demo, not a
  production credential store.
- `data/` is gitignored. `data.example/` may be committed if a sample is needed.

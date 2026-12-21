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

1. **The relay only switches messages/stores state.** `server/` stores users, rooms,
   messages, sessions and auth, enforces membership/routing and switches
   messages/events between client nodes. It must not run agents, tools, triggers,
   OpenCode calls or embedding an LLM loop.
2. **The client node owns the runtime.** `client/runtime.py` hosts a persistent
   per-user runtime: it watches relay events, plans triggers
   (`client/runtime_router.py`), runs OpenCode (`client/opencode.py`) and tools
   (`client/tools.py`), streams runtime events and posts agent/tool messages back to
   the relay. Runtime keeps working with no browser tab open.
3. **The web is presentation only.** `web/` renders state and sends user actions to its
   same-origin client node. Do not reintroduce agent job handling, OpenCode calls or
   tool execution in the browser.
4. **Message metadata is server-authoritative.** Mention parsing uses
   `shared/messaging.py`; `depth`, `chainId`, `parentId`, `hops`, `responders` are
   computed in `server/app.py`; clients cannot forge a shallower chain. Trigger
   planning for a client's own agents/tools lives in `client/runtime_router.py`.
5. **Tools are participants.** Keep the same membership/mention/message model; only
   the executor differs (`client/tools.py`).
6. **Python owns the runtime.** Relay and client node are FastAPI/uvicorn apps; do not
   reintroduce a Node server. Node is only test tooling for the browser smoke test.
7. **The client node keeps only local runtime state.** `client/app.py` serves `web/`,
   proxies `/api/*`/`/ws`, and holds captured sessions + the OpenCode session map in
   `CLIENT_DATA_DIR`; canonical chat state remains in the relay.
8. **The relay serves no UI.** `server/app.py` must never expose `web/` assets; it is
   infrastructure. Browsers reach chat only through a client node. Keep it that way when
   adding endpoints, and keep `ALLCHAT_CLIENT_TOKEN` enforcement working.
9. **No build step.** The web client is plain ES modules; vendor browser libraries under
   `web/vendor/`. `npm run setup && npm start` must always be enough.
10. **Bind `0.0.0.0`.** Never default a role to loopback. Print LAN URLs on boot.
11. **Safety.** Enforce `MAX_HOPS`, per-chain responder dedupe, tool timeouts and output
   truncation. Sanitise Markdown with DOMPurify. Never render raw HTML from users.
12. **Secrets.** OpenCode passwords live in `data/store.json` (mode 0600) and are never
   included in participant API responses. Do not commit `data/` or `.env` files.

## File map

```text
server/                 RELAY role (`python -m server`)
server/app.py           FastAPI app: auth, store APIs, room/message switching, WS hub, runtime endpoints (no UI, no runtime)
server/store.py         JSON persistence (atomic, 0600) + debounce
server/seed.py          Demo team, rooms, tools, history

client/                 CLIENT role (`python -m client`)
client/app.py           FastAPI app: serves web/, proxies relay, local runtime endpoints, captures sessions
client/runtime.py       Persistent per-user agent/tool runtime (WS watch, dispatch, fan-in, streaming, cancel)
client/runtime_router.py Trigger/loop planning for agents/tools
client/tools.py         Execute tool scripts safely, truncate, timeout
client/opencode.py      OpenCode V2 client, session map, polling, prompt contract

shared/                 code both roles import
shared/config.py        paths, limits, LAN address discovery, CLIENT_DATA_DIR
shared/util.py          ids, sanitisation, shell quote, SSRF guard, model refs
shared/messaging.py     mention parsing, tool call-line extraction, stripping
web/index.html          Shell markup
web/css/styles.css      Weave design system tokens, shell, cards, modals, auth and extensions
web/js/*.js             api, presentation/render, markdown, i18n, notify, app (no runtime)
web/assets/fonts/       self-hosted Poppins / Open Sans / IBM Plex Mono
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
  log them in participant APIs. The client runtime fetches its own raw agent config via
  the internal runtime endpoint (browser proxy blocks `/api/runtime/*`). New auth logic
  needs tests for the 401 path and for authorisation failures.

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

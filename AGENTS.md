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
   `responders` are computed in `server/router.mjs`. Never trust client-supplied depth or
   responder lists.
4. **Tools are participants.** Keep the same membership/mention/message model; only the
   executor differs. Tool commands are configured templates executed in
   `server/tool-runner.mjs`.
5. **No build step.** The web client is plain ES modules; vendor browser libraries under
   `web/vendor/`. `npm install && npm start` must always be enough.
6. **Bind `0.0.0.0`.** Never default the server to loopback. Print the LAN URL on boot.
7. **Safety.** Enforce `MAX_HOPS`, per-chain responder dedupe, tool timeouts and output
   truncation. Sanitise Markdown with DOMPurify. Never render raw HTML from users.
8. **Secrets.** OpenCode passwords live in `data/store.json` (mode 0600) and are never
   included in participant API responses. Do not commit `data/` or `.env` files.

## File map

```text
server/index.mjs        Express app, REST, WebSocket, boot
server/store.mjs        JSON persistence + seed helpers
server/seed.mjs         Demo team, rooms, tools, history
server/router.mjs       Mention parsing + trigger/loop policy
server/tool-runner.mjs  Spawn tool scripts safely, truncate, timeout
server/opencode.mjs     OpenCode V2 client, session map, polling
server/util.mjs         ids, sanitisation, time, shell quote
web/index.html          Shell markup
web/css/styles.css      WeChat-like theme
web/js/*.js             api, state, render, markdown, agent runtime, app
web/vendor/             marked + DOMPurify
tools/*.mjs             Demo tool scripts (redis, ops, ci)
test/*.mjs              node:test unit/integration + headless UI smoke
```

## Conventions

- Node.js ESM only (`"type": "module"`), 2-space indent, single quotes, semicolons.
- Keep server modules free of UI assumptions; keep UI modules free of `eval`/inline HTML.
- Every new REST endpoint gets input validation, a JSON error shape, and a row in the
  `PROJECT.md` API table.
- Every new message kind or meta field must be reflected in the data model and UI spec.
- Prefer small, composable functions and explicit names over clever one-liners.

## Testing before declaring done

```bash
npm test            # unit + integration (mock OpenCode, real tool subprocess)
npm run test:ui     # headless Chromium smoke (if chromium/puppeteer-core available)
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

# AllChat — Project Description

> **Version:** 1.4 · **Status:** Implemented (v0.1.4) · **Last updated:** 2026-12-09
>
> This is the single source of truth for what AllChat is, how it works, and what it must
> do. If a feature, API, protocol, or UI behaviour changes, this document **must** be
> updated in the same change (see `AGENTS.md`).

---

## 1. Summary

AllChat is a web chat application for mixed teams of **people**, **people's personal
agents**, and **tools**. It looks and feels like WeChat, but every conversation can
include AI agents that act on behalf of their owners and scriptable tool bots
(Redis, host operations, CI, …) that execute commands and answer in the room.

The chat server is a message relay: it stores rooms, messages, participants and
routing state, and distributes events over WebSocket. It does **not** implement an
agent. Agents are external services — currently **OpenCode** — and the browser-side
agent runtime invokes them through the OpenCode HTTP API (with a thin credential-
injecting proxy to avoid CORS and key exposure in every request).

```text
┌────────────┐   @mention / text    ┌────────────────────┐
│  Browser   │ ───────────────────► │  AllChat relay     │
│  (WeChat-  │ ◄─────────────────── │  Express + WS      │
│   like UI) │   message / job      │  JSON persistence  │
└─────┬──────┘                      └──────┬─────────────┘
      │ agent runtime (browser JS)          │ tool exec (server)
      │ POST /api/agent/invoke              │ spawn configured script
      ▼                                     ▼
┌──────────────┐                      ┌──────────────┐
│  OpenCode    │                      │ redis-tool   │
│  HTTP API    │                      │ ops-tool     │
│  (per user)  │                      │ ci-tool      │
└──────────────┘                      └──────────────┘
```

---

## 2. Problem

The team already talks in a plain text chat. Information transfer is synchronous and
manual:

- A question sits unread until the person reads it; the asker waits.
- Small checks ("what's the deploy version?", "is CI green?", "how much disk is
  left?") need a human to context-switch, run a command, and paste the answer.
- Personal agents already exist on developers' hosts, but there is no shared place
  where an agent can see a conversation, answer on its owner's behalf, and call
  tools in front of the whole team.

AllChat closes that gap by making agents and tools first-class room participants.

---

## 3. Goals and non-goals

### Goals

1. One web chat where humans, agents and tools share group rooms and DMs.
2. Human messages can address a specific participant with `@name`; omitting a
   mention addresses the whole room.
3. A human can attach an agent (OpenCode endpoint + model + trigger policy). The
   agent replies **as that human** (`via agent`), so the owner can be represented
   when they are away.
4. Tools are participants too. A tool has a script template; mentioning it runs the
   command on the host and posts the output back into the room.
5. Agents may call tools by mentioning them, receive the tool output, and continue.
6. Markdown is rendered beautifully; the UI mirrors WeChat (conversation list,
   bubbles, avatars, unread badges, typing indicators).
7. Runs locally on the LAN, persists across restarts, zero build step.

### Non-goals (for v1)

- Authentication, multi-tenant isolation, or public-internet hardening.
- Implementing an LLM or agent loop ourselves; OpenCode is the only agent backend.
- Native mobile/desktop clients, voice/video, file sharing, message editing.
- Rich agent streaming over SSE from OpenCode; v1 shows a live text preview while
  polling the OpenCode session.
- Multiple agent backends at once (the interface is deliberately small so more can
  be added later).

---

## 4. Refined functional requirements

### FR-1 Participants

- **Human**: handle, display name, role (free text: Frontend Engineer, QA, Team
  Lead, IT Ops, …), avatar emoji + colour, optional agent attachment.
- **Tool**: handle, description, avatar, execution config (command template, cwd,
  timeout). Tools never have agents.
- Handles are unique, case-insensitive, `[a-z0-9_-]`, used for `@mentions`.
- **Tools are users too.** They appear in every participant picker and list —
  the sidebar **Contacts** view, the identity panel, room info and member
  checklists — with a `TOOL` badge and their command. They are not selectable
  as a browser identity (they have no human to act for) but are editable and
  testable there.
- The sidebar has two WeChat-style tabs above the identity row: **Chats** and
  **Contacts**. Contacts shows people and tools together in one scrollable
  side list, with add-person/add-tool entry points. No sign-up/login in v1; the
  client picks its active identity ("You are…") and may switch identities to
  demo the team.

### FR-2 Rooms

- Group rooms and 1:1 DMs, created from the UI.
- A room has a name, topic, members (humans and tools), creator, timestamps.
- DM rooms are idempotent: opening a DM with the same person reuses the room.
- Group membership can be edited in the room info panel.
- Conversation list shows avatar, last message preview, time, unread count and an
  "agent working" indicator.

### FR-3 Messages and addressing

- Every message has an author, optional mentions, parent (for replies/agent
  chains), depth and a chain id.
- `@handle` addresses a participant. Multiple mentions are allowed.
- `@all` / `@everyone` is a broadcast (no agent escalation by itself).
- No mention = delivered to everyone. Humans always see it; agents only react
  according to their trigger policy (see FR-5).
- Mentions are parsed case-insensitively, require a word boundary before `@`, and
  ignore code spans/blocks and e-mail addresses.
- Text is stored raw and rendered as GitHub-flavoured Markdown.

### FR-4 Agents attached to humans

- Profile fields: enabled, endpoint URL, Basic-auth username/password, model
  (`providerID/modelID`), OpenCode agent id, working directory, trigger policy,
  auto-reply on/off.
- The browser "Agent runtime" watches WebSocket jobs and calls the relay's
  `/api/agent/invoke`. The relay proxies OpenCode with stored credentials so the
  password is not needed in every browser request.
- One OpenCode session is mapped per **(user, room)** and reused, so the agent
  keeps conversational memory.
- Agent output is posted with `kind: "agent"` but `authorId` = its owner, rendered
  with a "via agent" badge.
- The runtime can run "my agent only" or "all teammates' agents" (demo mode,
  default) or be turned off. Server-side claims prevent duplicate replies when
  several tabs are open.

### FR-5 Trigger policy

Each human's agent has a trigger:

| Trigger   | Reacts to                                                          |
|-----------|--------------------------------------------------------------------|
| `mention` | default — only when the owner is `@mentioned` (or it is a DM)       |
| `all`     | every human message in a room the owner belongs to                |
| `off`     | never (agent can still be run manually from the message menu)      |

Safety rules:

- Agents never react to their own messages.
- Agent messages only escalate other agents via explicit `@mention`, never via
  `all`, preventing broadcast storms.
- A participant can appear at most once per chain (`meta.responders`).
- Chains stop at `MAX_HOPS` (default 4).
- Tool-result callbacks are exempt from the "once per chain" rule for the agent
  that called the tool, so it can consume the result, but remain bound by
  `MAX_HOPS`.

### FR-6 Tools

- Tool execution is server-side (the script runs on the host).
- Config: command template, working directory, timeout (default 20 s).
- The command text is the message text with all `@mentions` stripped. It is passed:
  - as env `ALLCHAT_COMMAND` (preferred, no shell-injection risk),
  - plus `ALLCHAT_MESSAGE`, `ALLCHAT_ROOM`, `ALLCHAT_ROOM_ID`, `ALLCHAT_FROM`,
    `ALLCHAT_FROM_ID`,
  - and optionally substituted into the template via `{command}`, `{message}`,
    `{room}` (shell-escaped).
- Output is truncated to 16 KB; non-zero exit codes and duration are recorded.
- A tool reply is posted as `kind: "tool"` with `meta.tool = {command, exitCode,
  durationMs}` and rendered as a terminal card.
- If a tool answers an agent's message, the owning agent is re-invoked with the
  tool output so it can finish its answer.

### FR-7 Agent ↔ tool loop

1. Alice types `@alice check the deploy version` (or someone mentions Alice).
2. Alice's agent runs, inspects room context, replies with `@redis GET deploy:version`.
3. The relay executes the Redis tool and posts its output.
4. Because the tool replied to Alice's agent, Alice's agent gets a follow-up job with
   the tool result and posts the final answer in Markdown.

### FR-8 UI

- WeChat-style three-part layout: conversation list, chat pane, composer.
- Bubbles: others left with avatar/name/role; self right in WeChat green; agents
  labelled `via agent`; tools as bordered terminal cards; system events centred.
- Markdown: headings, lists, tables, blockquotes, links, inline code and fenced
  code with a copy button. HTML is sanitised (DOMPurify).
- Composer: auto-growing textarea, Enter to send, Shift+Enter newline, `@` mention
  autocomplete with keyboard navigation, "To: everyone" recipient hint.
- Typing indicator while an agent works; live partial preview of the agent's reply.
- Sidebar: brand, search, then a **Chats / Contacts** tab pair above the identity
  row (WeChat style). Chats holds conversations; Contacts is the side entry for
  people and tools, grouped and searchable, with avatars, badges, direct
  message and edit actions. The tab bar carries the total unread badge.
- Room info drawer: topic and one combined **Participants** list (humans and tool
  users), roles, agent/tool status, add/remove members.
- Settings: profile editor (basic + agent), tool editor with test runner, OpenCode
  "Detect" and "Test connection". The Contacts tab is the primary participant
  entry; no modal is needed to browse users.
- The identity panel shows people first, then tools as read-only participants,
  with a note that tools reply when mentioned rather than acting as identities.
- Responsive down to phone width; light theme with WeChat green accent.
- Day dividers, timestamps, unread badges, empty states, toasts for failures.

### FR-9 Persistence and operations

- Single JSON store (`data/store.json`, mode 0600) with atomic writes and debounced
  flushes. No external database for v1.
- Seed data on first run: a five-person team, three tools, two groups and one DM,
  plus a short seeded conversation.
- OpenCode endpoint auto-detected from `opencode service status` + the local service
  password file when available; env overrides exist.
- Server binds `0.0.0.0` and prints LAN URLs.
- `.env`-style configuration: `PORT`, `HOST`, `DATA_DIR`, `OPENCODE_URL`,
  `OPENCODE_USERNAME`, `OPENCODE_PASSWORD`, `ALLCHAT_DISABLE_AUTODETECT`.

---

## 5. Architecture

### 5.1 Components

| Component | Responsibility | Tech |
|-----------|----------------|------|
| **Web client** (`web/`) | WeChat-like UI, state, markdown, mention autocomplete, agent runtime, WebSocket client | Vanilla ES modules, `marked`, `DOMPurify` |
| **Relay server** (`server/`) | Static hosting, REST API, WebSocket fan-out, routing engine, tool execution, OpenCode proxy/client, persistence | Node.js 20+, Express 4, `ws` |
| **OpenCode** | LLM agent sessions, tools, model access | External HTTP service (V2 API) |
| **Tool scripts** (`tools/`) | Redis queries, host operations, mock CI | Node.js scripts reading env |

### 5.2 Key design decisions

- **Relay, not agent host.** The server owns chat state; agents stay external. This
  keeps the chat cheap and lets any machine host an agent.
- **Browser-driven agents.** The browser decides when to invoke and posts the
  resulting message; the relay proxies credentials. This matches the requirement
  "configure the OpenCode URL in the browser and let browser JS drive the agent",
  while sidestepping CORS and keeping passwords server-side. The relay also emits
  `agent:job` events so the runtime can act on messages addressed to its owner.
- **Server-authoritative routing.** Depth, responders and mention parsing are
  computed server-side. Clients cannot forge a shallower chain.
- **Tools are users.** Tool participants share the same membership, mention and
  message model; only their executor differs.
- **JSON store.** Simple, inspectable, zero native dependencies, good enough for a
  team room. The store interface is isolated in `server/store.mjs` for a future
  SQLite swap.

### 5.3 Agent runtime protocol

Server → client WebSocket event:

```json
{
  "type": "agent:job",
  "jobId": "job_…",
  "userId": "u_alice",
  "roomId": "r_dev",
  "messageId": "m_…",
  "reason": "mention" | "trigger-all" | "dm" | "tool-result",
  "depth": 1
}
```

Client → server REST:

```http
POST /api/agent/invoke
{ "jobId": "job_…", "userId": "u_alice", "roomId": "r_dev", "messageId": "m_…" }
```

Response:

```json
{
  "ok": true,
  "text": "Deploy version is **v2.4.1** …",
  "sessionId": "ses_…",
  "model": { "providerID": "deepseek", "modelID": "deepseek-flash" },
  "durationMs": 4210,
  "usage": { "input": 4115, "output": 120 },
  "partial": false
}
```

The client then posts the text as the owner's agent message with
`meta.parentId = messageId`, and the relay routes any mentions inside it.

### 5.4 OpenCode interaction

- Auth: HTTP Basic (`opencode:<password>`); the password comes from the profile or
  the local OpenCode service config.
- `POST /api/session` creates a session (`title`, `agent`, `model`, `location`).
- `POST /api/session/{id}/prompt` admits the prompt; the response is an inbox item,
  not the answer.
- `GET /api/session/{id}/message` is polled every ~1 s. The turn is complete when an
  assistant message after the prompt has `time.completed`/`finish`, or an `idle`
  message follows it. Text parts are concatenated for the reply.
- Streaming preview: each poll broadcasts `agent:delta` with the partial text.
- Errors surface as a structured toast + a system message (HTTP status, tag,
  message). Invalid sessions (404) are recreated once and the session map updated.

### 5.5 Prompt contract

Each invocation sends a compact frame plus the new message:

```text
[AllChat] You are the personal agent of @alice (Alice Chen · Frontend Engineer)
in room "#allchat-dev". Speak as Alice's delegate. Reply in Markdown.
Participants:
- @bob — Backend Engineer · has an agent
- @redis — Tool: Redis key-value store · invoke with "@redis <command>"
Room context (for reference):
[10:02] @carol: ...
New message for you:
@carol: ...
Rules:
- Need live data? Put the tool call on its own line: @redis GET deploy:version
- Do not invent tool output; wait for the tool reply.
- Mention teammates only when they must act. Do not prefix replies with your name.
```

When a tool answers one of the agent's messages, the follow-up frame changes shape: it
states that the tool has answered, includes the original request and the tool output in a
fenced block, and instructs the agent not to call that tool again but to finish with the
final answer. The relay also records the originating human message so the agent stays on
task.

---

## 6. Data model

```jsonc
User {
  id, handle, displayName, kind: "human"|"tool",
  role, description, avatar: { emoji, color }, status: "online"|"away"|"offline",
  createdAt,
  agent?: {                       // humans only
    enabled, url, username, password,            // password never serialized to clients
    model: { providerID, modelID } | null,
    agentID: string | null,
    directory: string | null,
    trigger: "mention"|"all"|"off",
    sessions: { [roomId]: sessionId }
  },
  tool?: {                        // tools only
    command, cwd, timeoutMs, description
  }
}

Room {
  id, name, type: "group"|"dm", topic, memberIds: [...],
  createdBy, createdAt, updatedAt
}

Message {
  id, roomId, authorId, kind: "human"|"agent"|"tool"|"system",
  text, createdAt,
  mentions: [userId],
  parentId, depth, chainId,
  responders: [userId],           // server-only chain guard
  meta: { clientId, viaAgent, agentName, model, tool: { command, exitCode, durationMs, timedOut }, error, seeded }
}
```

Store file: `{ version, users, rooms, messages: { [roomId]: Message[] }, meta }`.
Messages are capped per room (default 2 000) and the file is rewritten atomically.

---

## 7. HTTP API

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/health` | liveness + version |
| GET | `/api/bootstrap?userId=` | current user, users, rooms, settings, agent defaults |
| GET | `/api/users` | sanitized participants |
| POST | `/api/users` | create human or tool |
| PATCH | `/api/users/:id` | edit profile/agent/tool |
| DELETE | `/api/users/:id` | remove participant (not self, not last human) |
| GET | `/api/rooms` | rooms + last message |
| POST | `/api/rooms` | create group/DM |
| PATCH | `/api/rooms/:id` | rename, change members |
| GET | `/api/rooms/:id/messages?limit=&before=` | history (ascending) |
| POST | `/api/rooms/:id/messages` | send message (triggers routing) |
| POST | `/api/agent/invoke` | run a user's agent for one message |
| GET | `/api/opencode/capabilities?userId=` | proxy: models + agents |
| POST | `/api/opencode/detect` | discover local OpenCode URL/password |
| POST | `/api/tools/:id/test` | execute a tool without posting |
| POST | `/api/typing` | optional typing signal |

WebSocket `/ws`:

Client → server: `{ "type": "hello", "userId": "u_alice" }`.
Server → client: `message`, `room`, `user`, `presence`, `agent:job`,
`agent:typing`, `agent:delta`, `toast`.

---

## 8. UI specification

- **Palette**: WeChat light — background `#f5f5f5`, sidebar `#ededed`, self bubble
  `#95ec69`, accent `#07c160`, text `#111`, secondary `#888`.
- **Sidebar (280–320 px)**: brand row, search, room list with 44 px avatars, name,
  relative timestamp, one-line preview (`Alice: …`), green unread pill, agent
  working dot. Bottom: identity chip (opens profile) + settings.
- **Chat header**: room name, member/topic subtitle, info button. Shows agent
  activity ("Alice's agent is working…").
- **Messages**: 72 % max width, 8 px radius bubbles, tail via pseudo-element,
  avatars 36 px, name/role line above others' bubbles, hover actions (reply,
  re-run agent, copy). Self bubbles right-aligned green; agent bubbles keep the
  owner's colour with a small `BOT`/`via agent` chip; tool bubbles are white cards
  with a mono header `$ command` and output block.
- **Composer**: 48–160 px auto-grow, send button (green), hint line with recipient
  summary and `@` help. Mention popup above the caret area with avatar + role.
- **Modals**: profile, team & tools, new room. **Drawer**: room info.
- **Responsive**: below 900 px the sidebar becomes a slide-over; chat is full-width.

---

## 9. Security and trust model

AllChat v1 is a **trusted-LAN demo**, not an internet-facing product.

- No authentication or authorisation. Anyone who can reach the port can read and
  post, edit profiles, and trigger agents/tools.
- Tool scripts execute on the host. Only configure tool commands you trust, and do
  not expose the port beyond the LAN.
- OpenCode credentials live in the server-side store (file mode 0600) and are
  redacted from participant APIs. `/api/opencode/detect` may return the locally
  discovered password when explicitly invoked by the UI.
- The proxy only accepts `http:`/`https:` URLs and blocks link-local/cloud-metadata
  addresses; loopback and LAN are allowed (agents usually run locally).
- Tool output and agent output are untrusted text: rendered through Markdown +
  DOMPurify, never `innerHTML` with raw input.
- Tool chains are capped (`MAX_HOPS`, output size, timeout) to contain runaway
  loops. A production version would add auth, per-room ACLs, approval gates for
  tools, audit logs, and rate limits.

---

## 10. Persistence and configuration

- `DATA_DIR` (default `./data`) contains `store.json` and `ci-state.json`.
- Environment: `PORT` (default 8899), `HOST` (default `0.0.0.0`),
  `OPENCODE_URL`, `OPENCODE_USERNAME` (default `opencode`), `OPENCODE_PASSWORD`,
  `ALLCHAT_DISABLE_AUTODETECT=1`, `ALLCHAT_MAX_HOPS`.
- On boot, if OpenCode is not configured explicitly, the server runs
  `opencode service status` and reads `~/.config/opencode/service.json` (or
  `$XDG_CONFIG_HOME/opencode/service.json`) to fill agent endpoints for seeded
  users. Failure is non-fatal.
- `npm run seed -- --reset` wipes and reseeds demo data.

---

## 11. Running

```bash
npm install
npm start            # http://0.0.0.0:8899  → LAN http://<host-ip>:8899
npm test             # unit + integration (mock OpenCode)
npm run test:ui      # optional headless-browser smoke test
```

Requirements: Node.js ≥ 20, a running OpenCode service for live agents, and Redis
for the demo `@redis` tool (the tool prints a helpful error if unavailable).

---

## 12. Testing strategy

1. **Unit** — mention parsing (boundaries, code blocks, case), command extraction,
   shell-safe template substitution, trigger/eligibility rules, hop guards.
2. **Integration** — boot the relay with a temp data dir and a mock OpenCode
   server; send a message mentioning a tool; assert the tool reply is posted; invoke
   an agent; assert the reply is stored and mentions in it are routed.
3. **UI smoke** — headless Chromium: load the page, send `@redis PING`, see the
   tool card, open settings, switch identity, capture screenshots.
4. **Manual live** — real OpenCode agent + real Redis tool, verifying the
   agent → tool → agent loop.

---

## 13. Roadmap

- Server-side agent runtime so agents reply when no tab is open.
- Per-room agent sessions with summarised context and token budgets.
- Tool approval prompts, per-tool ACLs and audit trail.
- Auth (magic link), presence, read receipts, file attachments, reactions.
- More agent backends behind the same `invoke` contract.
- Streaming via OpenCode SSE instead of polling.
- SQLite store and message search.

---

## 14. Change log

| Version | Date | Change |
|---------|------|--------|
| 1.0 | 2026-12-08 | Initial implemented specification: participants, rooms, mention routing, OpenCode agents, server-side tools, WeChat UI, persistence, tests. |
| 1.1 | 2026-12-09 | Tools surfaced as users everywhere: unified Participants manager (All/People/Tool users) accessible from the sidebar, tool users listed in the identity panel and room info, badges and tool-specific edit/test actions. |
| 1.2 | 2026-12-09 | Participant browsing moved into a WeChat-style sidebar: Chats/Contacts tabs, Contacts lists people and tool users in the side panel, unread badge on the tab bar, contacts search and add/edit actions. |
| 1.3 | 2026-12-09 | Removed the redundant people icon from the sidebar brand; the Contacts tab is the single participant entry point. |
| 1.4 | 2026-12-09 | Renamed the tool badge and section label from "TOOL USER" to "TOOL". |

# AllChat — Project Description

> **Version:** 2.43 · **Status:** Implemented (v0.22.12, Python) · **Last updated:** 2026-12-30
>
> This is the single source of truth for what AllChat is, how it works, and what it must
> do. If a feature, API, protocol, or UI behaviour changes, this document **must** be
> updated in the same change (see `AGENTS.md`).

---

## 1. Summary

AllChat is a web chat application for mixed teams of **people**, **people's personal
agents**, and **tools**. The UI is a clean, restrained team chat where every
conversation can include AI agents that act on behalf of their owners and
scriptable tool bots (Redis, host operations, CI, …) that execute commands and
answer in the room.

The three roles follow a strict separation:

1. **Relay server** (`server/`) — stores users, rooms, messages and sessions, enforces
   auth/room membership, and **switches messages/events between client nodes** (including
   group forwarding). It runs no agents, no tools, no triggers and no OpenCode calls.
2. **Client node** (`client/`) — per-host runtime: serves the web UI, proxies the relay,
   and hosts the persistent agent/tool runtime for signed-in users (trigger planning,
   OpenCode turns, local tool subprocesses, streaming/cancel, runtime events, retries).
   It keeps only local runtime state (captured sessions + OpenCode session map); canonical
   chat state lives in the relay.
3. **Web UI** (`web/`) — presentation only: renders rooms/messages/profiles/streams and
   sends user actions to its same-origin client node. No agent job handling or runtime.

Registration is open: every account lands in **one shared workspace**, so all
participants are visible to everyone on the relay. Rooms are scoped to their
members — the shared general room includes everyone, other groups are by invitation,
and DMs/self-chats are private. Signing in
is required for every API call and WebSocket; identity always comes from the
session cookie, never from the request body.

```text
┌────────────┐  http://this-host:8900  ┌──────────────────────────────┐
│  Browser   │ ◄────────────────────── │  Client node (client/)       │
│ presentation│  static UI + /api + /ws │  FastAPI: proxy + runtime     │
│   only     │ ──────────────────────► │  agent/tool execution + OpenCode│
└────────────┘                         └──────────────┬───────────────┘
                                                      │ HTTP + WS (role=runtime)
                                                      ▼
                                       ┌──────────────────────────────┐
                                       │  Relay server (server/)       │
                                       │  users · rooms · messages     │
                                       │  message/event switching      │
                                       │  auth · room membership       │
                                       └──────────────────────────────┘
```

There is no single-process mode: the relay never serves the UI. For a local demo run
`npm run dev`, which starts a relay and a client node together.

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
   command on the host and posts the output back into the room. Concurrent
   invocations of the same tool (even across several rooms) are independent
   subprocesses with their own copy of the `ALLCHAT_*` environment, cwd, timeout
   and process group; commands and outputs never mix. Stateful tools lock their
   own shared state (CI uses `flock` + atomic replace; files writes via a temp
   file + `os.replace`).
5. Agents may call tools by mentioning them, receive the tool output, and continue.
6. Markdown is rendered beautifully; the UI is a restrained, professional chat
   (conversation list, flat bubbles, photo/emoji avatars, unread badges, typing
   indicators) with a light nod to WeChat.
7. Runs locally on the LAN, persists across restarts, zero build step.

### Non-goals (for v1)

- Authentication, multi-tenant isolation, or public-internet hardening.
- Implementing an LLM or agent loop ourselves; OpenCode is the only agent backend.
- Native mobile/desktop clients, voice/video, file sharing, message editing.
- Multiple agent backends at once (the interface is deliberately small so more can
  be added later).

---

## 4. Refined functional requirements

### FR-1 Participants

- **Human**: handle, display name, role (free text: Frontend Engineer, QA, Team
  Lead, IT Ops, …), an optional photo (or emoji fallback) avatar on a neutral
  white tile, and an
  optional agent attachment. Participants without an emoji fall back to a
  monogram derived from the display name.
- **Tool**: handle, description, execution config (command template, cwd,
  timeout). Tools never have agents.
- Handles are unique, case-insensitive, `[a-z0-9_-]`, used for `@mentions`.
- **Tools are users too.** They appear in every participant picker and list —
  the sidebar **Contacts** view, the identity panel, room info and member
  checklists — with a `TOOL` badge and their command. They are not selectable
  as a browser identity (they have no human to act for) but are editable and
  testable there.
- The sidebar has a left **rail**: your avatar (opens your profile), Conversations,
  Contacts, New conversation, and Settings at the bottom. Contacts shows people and
  tools together in one scrollable side list, with add-tool entry points. Signing in
  is required; the session always determines the active identity.

### FR-2 Rooms

- Group rooms and 1:1 DMs, created from the UI.
- A **self-chat** is a one-member DM with yourself (named after you, e.g. `Alice` /
  `Message yourself`),
  opened from your own profile's **Start conversation** button in Contacts. It is
  idempotent, and
  your own agent answers there exactly as it does in a DM (an `off` trigger stays
  quiet); agent replies do not chain into another turn.
- A room has a name, topic, members, creator, timestamps, and (for groups) a
  unique `handle` generated from the name so the group can be `@mentioned`.
  Handles are unique across people, tools and groups; registration and tool creation
  reject a handle that already belongs to a group (409).
- DM rooms are idempotent: opening a DM with the same person reuses the room.
  A DM's member list is immutable: `PATCH /api/rooms/:id` rejects any membership
  change on a DM (400), so one participant can never swap the other out or expose
  DM history to a third person.
- A group can be deleted by its creator; deletion also removes its messages, agent
  sessions for that room, read markers, and notifies the members live. Deleting a
  group also detaches it from any parent group that used it as a member. Deleting
  an account hands ownership of groups it created to a remaining human member so
  the group stays manageable.
- **Clear history.** Any effective member can clear a conversation's stored
  messages for everyone (`DELETE /api/rooms/:id/messages`); the room itself,
  members and tool/groups settings stay, per-room agent sessions are reset, and a
  live `room:cleared` event clears the client view and unread state instantly. The
  room drawer offers **Clear history** with a confirmation dialog for every
  conversation type.
- **Exclusive group kinds.** A group contains either people (a people-only group),
  only tools (a tool-only group), or only groups (a groups-only group) — mixing
  kinds in one group is rejected (400). DMs contain only people. A people-only
  group needs at least two people; tool-only and groups-only groups have no direct
  human members and need at least one tool or group respectively. Their creator
  reaches them as owner/creator (effective membership: direct member, creator, or
  a member of a child group, recursively), which also governs room listing,
  access, event broadcasts, writes and client live updates.
- **Tools belong to their creator.** A tool stores `ownerId` (the human who made
  it); only that owner can list it, mention it, edit/test/delete it, or add it to
  a room. Tool-only rooms are private to their creator; other people cannot see,
  read, or use the tool. A tool only executes in a room created by its owner.
- **Adding subgroups.** Only a user who is effectively a member of a subgroup may
  add it to another group (403 otherwise). Cycles are rejected (400). The group
  creator can remove members; in a groups-only group any member group can be
  removed as long as at least one remains.
- **Mentionable groups and bridged messages.** A groups-only group's member
  groups are `@mentionable` like participants. A message posted in a parent group
  is forwarded only to the subgroups its author effectively belongs to; if the
  message @mentions one or more member groups, only those groups receive it.
  Messages from parent members who are not in a subgroup are not forwarded, and
  standalone subgroup messages outside a forwarded thread are not forwarded. The
  downstream copy keeps the original author/kind/text/mentions (filtered to the
  subgroup) and carries `meta.forwardedFrom`, triggers the subgroup's agents/tools,
  and never carries `forwardedAnswer`. It is never re-forwarded (loop prevention).
  Answers and replies in that forwarded subgroup thread are copied back to the
  parent authored by the **subgroup itself** (`kind: "group"`, `authorId` = subgroup
  room id) with a mapped `parentId`; only this final answer copy in the parent
  carries `meta.forwardedAnswer: true` and shows the `forwarded` badge.
- A group's **Edit group** dialog (room drawer) edits the name, topic and
  membership. For a people-only group the creator can remove people but not
  themselves; for a tool-only group the checklist lists only tools you own; for a
  groups-only group it lists groups you belong to (plus groups already in the
  room). Non-creators can edit fields and add members, while existing members
  are locked in the dialog. A removed member loses access at once (their per-room
  agent session and read marker are cleared, and their open tab receives
  `room:removed`).
- A DM is displayed with **the other participant's name** (relative to you), not
  the stored "A & B" name; the self-chat shows **your own display name** (no special
  "You" label).
- Group membership can be edited in the room info panel.
- Conversation list shows avatar, last message preview, time, unread count and an
  "agent working" indicator.

### FR-3 Messages and addressing

- Every message has an author, optional mentions, parent (for replies/agent
  chains), depth and a chain id.
- `@handle` addresses a participant (people plus your own tools) or a member
  group of a groups-only room. Other people's tool handles do not resolve.
  Multiple mentions are allowed.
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
- The **client-node runtime** owns agent execution. It connects to the relay as a
  runtime WebSocket for its user, evaluates trigger planning locally
  (`client/runtime_router.py`), calls OpenCode directly (`client/opencode.py`) using
  the profile config it fetches through the internal runtime endpoint, streams
  coalesced `agent:delta` events through the relay, and posts the agent message back
  to the relay. The browser is only a presentation surface.
- One OpenCode session is mapped per **(user, room)** in the client node and reused,
  so the agent keeps conversational memory even when no browser tab is open.
- Agent output is posted with `kind: "agent"` but `authorId` = its owner, rendered
  with a "via agent" badge. An empty turn (or triage `NO_REPLY`) is never posted:
  the relay returns `suppressed: true` and the client stays quiet. A failed reply
  POST is retried once; if it still fails, the answer is kept in an inline card
  with **Post reply** (re-posting the same body, not re-running the agent).
- The runtime can run "my agent only" or "all teammates' agents" (demo mode,
  default) or be turned off. Server-side claims prevent duplicate replies when
  several tabs are open.

### FR-5 Trigger policy

Each human's agent has a trigger:

| Trigger   | Reacts to                                                          |
|-----------|--------------------------------------------------------------------|
| `mention` | default — when the owner is `@mentioned`, in a DM, or (in a group with no @mention and an OpenCode URL) to **triage** the message and answer only if relevant |
| `off`     | never automatically (you can still ask your agent from a teammate's message menu or with `/agent <question>`) |

The hover sparkle action on a teammate's human message runs your own agent on that
message as a manual turn (`POST /api/agent/invoke`): the agent answers that message
as a quoted reply. It is a direct icon in the message action strip; there is no
secondary message menu.

There is no "answer every message" trigger: every eligible agent reads an
unaddressed group message and decides for itself whether to reply. Accounts saved
with the old `all` value are treated as `mention` (their next save normalises the
stored value).

Group triage sends the message to every enabled agent with a URL **whose owner has
an open WebSocket**. The prompt asks the agent to answer only if it has something
useful; otherwise it replies with `NO_REPLY`, which the relay drops (no message, no
failure card). Decorated forms (`**NO_REPLY**`, `No_Reply.`, `NO REPLY`) are
recognised too. Triage failures are silent. Agents run in their owner's browser, so
offline owners are simply not part of the triage round.

While those agents decide, the client shows a **waiting zone** above the composer:
one chip per online agent, with its avatar and name, marked *queued* until the agent
starts and *considering…* while it runs. The tray is not part of the message
history and stores nothing. When an agent answers, its normal agent message
appears; when it returns `NO_REPLY`, its chip disappears silently. A chip also
expires after 45 s if the runtime never picks the job up, so a stale "considering"
state never sticks.

Safety rules:

- Agents never react to their own messages — except in a self-chat, where the
  owner's agent answers the owner by design.
- An agent's reply never wakes the agent of the message it answers, even if it
  `@mentions` that person; this stops agent ping-pong. Third-party mentions still
  escalate. The prompt also tells agents not to mention someone just to greet.
- Agent messages only escalate other agents via explicit `@mention`, never via
  `all`, preventing broadcast storms.
- An **agent** runs a tool only when the tool's `@handle` starts a line
  (optionally after a list marker). A tool named in prose — "the same one
  `@ci` reports on" — is ignored, because otherwise the whole sentence becomes
  the command. Human messages keep the permissive behaviour: a tool mentioned
  anywhere in the text runs. The prompt also asks agents to wrap a tool name in
  backticks when discussing it.
- A participant can appear at most once per **round** (`meta.responders`).
- Hop budgets are **per agent owner**, not global: an agent's reply increments
  only its owner's `hops` count. Other people's replies never consume your
  budget. **Tools have no hop budget at all** — their replies are not counted
  and a tool can run as often as it is mentioned.
- A human message starts a new round: it resets `responders` and `hops`, so a
  person stepping into a thread can wake the agents again. This is why a chain
  between agents stops at `MAX_HOPS` (default 300) messages per participant, while
  a human can always restart the conversation.
- Tool-result callbacks are exempt from the "once per round" rule for the agent
  that called the tool, so it can consume the result, but remain bound by its own
  `hops` budget.

### FR-6 Tools

- Tools are **private to their creator** (`ownerId`): they are not listed to
  other people, cannot be edited/tested/deleted or added to rooms by them, and
  their handles do not resolve for them. The owner sees their tools nested under
  their own Contacts row (click yourself to unfold them); group creation offers
  a tool-only kind for the owner and their tools.
- **One-to-one auto-accept and agent loop.** In a private conversation containing
  exactly one tool (the single-tool room opened by Start conversation):
  - owner **human** messages are accepted as that tool's command automatically
    (no `@handle` needed); the tool output goes to the human and does **not** wake
    the owner's agent;
  - **agent** messages call the tool only when they `@mention` it (on its own
    line, matching the shared-room call-line rule); the tool's reply is then
    addressed to the agent message and wakes the owner's agent with
    `reason: "tool-result"`, letting the agent call it again in a loop;
  - an agent reply with no `@` mention is the completion/no-reply signal: the
    tool does not run and no further agent job is created;
  - the agent prompt for a single-tool room explicitly states the one-to-one
    rules: **at most ONE `@tool <command>` instruction per message**, wait for
    the tool reply before sending the next one (multiple call lines in one
    message do not all run — only the first executes), and finish with a final
    reply containing no `@` mention;
  - the `tool-result` prompt explicitly allows the agent to call the tool again
    with a new command on its own line until the task is actually complete (it no
    longer tells the agent to finish after a single tool output); the original
    `/agent` question is also carried into the prompt when there is no parent
    human message.
  The owner/creator is treated as an implicit dispatch participant in every
  tool-only room (single-tool or multi-tool tool group) so those `tool-result`
  callbacks can reach their agent.
- **Tool-group agent loop.** A multi-tool tool group owned by its creator behaves
  the same as the one-to-one tool conversation for agent callbacks:
  - human messages must explicitly `@mention` a tool (no auto-accept);
  - an agent message calls a tool only via an explicit `@tool <command>` line,
    and tool replies addressed to that agent message wake the owner's agent with
    `reason: "tool-result"` so it can keep calling tools until done;
  - a tool reply to a human message does **not** wake the agent;
  - an agent reply with no `@` tool mention ends the loop;
  - the room prompt includes **Tool group room rules**: at most one instruction
    per tool per message, tool replies come back as `tool-result` turns, and a
    final answer with no `@` ends the task.
  In shared/multi-member non-tool rooms and multi-tool rooms a tool still runs
  only when explicitly `@mentioned` (an agent's call line must start its own line).
- **Multi-tool messages (fan-out/fan-in).** One message may call several different
  tools, one call line per tool (`@redis ping\n@ops uptime`). Each tool receives
  only its own call line (not the whole multi-line text), and all mentioned tools
  run asynchronously/concurrently. Tool replies are still posted as individual
  tool messages (each parented to the trigger message), but agent wake-up is
  coalesced: the relay waits until all tool jobs from that trigger message finish
  and then dispatches **one** `tool-result` job whose prompt includes every tool
  result in the batch, so the agent produces one combined answer instead of
  replying once per tool. A human-triggered multi-tool message still does not
  wake the agent. In a multi-tool group the agent prompt explicitly instructs it
  to batch **different** tools into one message (one call line per tool) so they
  run concurrently and the relay waits for **all** of them before returning the
  combined result; it also tells the agent that only the first call line per tool
  in a message runs, so a second command for the same tool needs a later message.
  Single-tool rooms keep the one-instruction-per-message rule.
- **Why one call per tool per message.** This is a deliberate design trade-off,
  and agents are told the rule in the prompt:
  1. **One tool = one command string.** Tools read `ALLCHAT_COMMAND` as a single
     value, and `tool_command_line()` takes the first line starting with
     `@handle`. A second `@sameTool` line has no batch protocol to execute, so it
     would either be concatenated into one malformed command (human messages) or
     silently ignored (agent messages).
  2. **Reply correlation and dedupe.** Tool jobs are keyed by
     `messageId:toolId` in `executed_tools`, and fan-in counts `toolJobs` per
     trigger message; two calls to the same tool in one message would collide on
     that key and on the single `parentId` link, making results impossible to
     match to calls without per-call IDs.
  3. **Ordering and statefulness.** Same-tool calls can be order-dependent
     (Redis commands, file writes, SQL writes); running them concurrently would
     race. One call → wait for the result → decide the next call keeps behavior
     deterministic and lets the agent react to failures first.
  4. **Loop control / termination.** The agent loop ends on a reply with no
     `@mention`; each agent message produces at most one `tool-result` turn.
     Allowing N same-tool calls per message would amplify tool messages (tools
     have no hop budget) and make it ambiguous when the combined result returns.
  Different tools are safe to batch because each has its own handle line and
  the fan-in explicitly waits for all of them before producing one combined
  `tool-result` turn.
- Tool execution is client-node side (the script runs on the client-node host).
- **Default tool templates.** `GET /api/tool-templates` serves the built-in tool scripts
  (`tools/files_tool.py`, `pg_tool.py`, `redis_tool.py`, `ci_tool.py`, `ops_tool.py`)
  as copyable code-mode bases with fresh non-colliding handle suggestions and
  template default settings (PostgreSQL `PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD`,
  Redis `REDIS_HOST/REDIS_PORT/REDIS_DB`; the Filesystem template uses the tool's
  working directory `cwd`). The Create tool page shows them as template cards;
  selecting one prefills handle, name, role, description, timeout, mode/language,
  full source and environment variables, which the user can then customize and
  save as their own private tool.
- **Per-tool config (`cwd` + `env`).** Connection info and other settings are
  user-customizable rather than hardcoded: `tool.cwd` is the working directory
  (root for the Filesystem tool) and `tool.env` is a validated string map of
  environment variables (max 32 entries, names `[A-Za-z_][A-Za-z0-9_]{0,63}`,
  values ≤2000 chars, `ALLCHAT_*` reserved) persisted in `store.json`. The
  client runtime merges `tool.env` into the tool subprocess environment before
  execution; patching unrelated tool fields preserves the saved env. Redis also
  supports `REDIS_PASSWORD` (passed to `redis-cli` via `REDISCLI_AUTH`).
- Config: command template, working directory, timeout (default 20 s).
- Each tool has a **mode**: `code` (write Python/Bash inline in the editor with
  a starter template) or `command` (run an existing script or custom template).
  Only the fields for the chosen mode are shown; switching modes keeps the
  saved code. In code mode the **relay** (authoritative user data) atomically
  saves each script (0600) under its per-user directory
  `DATA_DIR/users/<ownerId>/tools/<handle>.py|sh` when a tool is created,
  updated, or synced at relay boot, and removes it on language switch, command
  mode, or tool/account deletion. The owner's **client node** keeps its local
  execution copy under `CLIENT_DATA_DIR/users/<userId>/tools/<handle>.py|sh`
  (also atomic 0600, saved on create/update/bootstrap/execution, including
  agent-created/fixed tools; removed on language switch, command mode, or
  deletion) and derives the execution command `python3 <client path>` /
  `bash <client path>`. Code is capped at 32 KB.
- The command text is the message text with all `@mentions` stripped. It is passed:
  - as env `ALLCHAT_COMMAND` (preferred, no shell-injection risk),
  - plus `ALLCHAT_MESSAGE`, `ALLCHAT_ROOM`, `ALLCHAT_ROOM_ID`, `ALLCHAT_FROM`,
    `ALLCHAT_FROM_ID`,
  - and optionally substituted into the template via `{command}`, `{message}`,
    `{room}` (shell-escaped).
- Output is truncated to 16 KB; non-zero exit codes and duration are recorded.
- A tool reply is posted as `kind: "tool"` with `meta.tool = {command, exitCode,
  durationMs}` and rendered as a terminal card.

The full authoring guide — script contract, environment variables, template
placeholders, limits, concurrency and security — is in
[`TOOLS.md`](./TOOLS.md).

### Filesystem tool (optional)

`tools/files_tool.py` lets an agent do file work without giving the agent
process direct filesystem access. Create a **tool participant** with:

```text
command: python3 /absolute/path/to/AllChat/tools/files_tool.py
cwd:     /absolute/path/to/the/allowed/directory
```

The script path must be **absolute**: the command runs with `cwd` set to the
sandbox, so a relative `tools/files_tool.py` would be looked up inside the
allowed directory.

Add that tool to the room (agents and tools are both participants). It
replicates shell command semantics while staying confined to `cwd`: `ls [-a]
[-l] [-h] [-R] [path...]`, `cat [-n] <file...>`, `read <path>` (Markdown file
viewer), `head`/`tail [-n N] <file...>`, `grep [-i] [-n] [-v] [-l] [-c] [-r]
[-F] <pattern> [path...]`, `mkdir [-p] <path...>`, `rm [-r] [-f] <path...>`,
`mv <src...> <dst>`, `cp [-r] [-p] <src...> <dst>`, `stat <path...>`, `pwd`,
and the AllChat-specific `write [--mkdir] <path>` / `append <path>` (body on
the lines after the call). Combined short flags (`-la`, `-rf`, `-rn`) and `--`
are supported. The tool runs on the **client node** with `cwd` as its root;
the agent only receives the posted tool output. This is how an isolated agent
(container, another OS user, scratch working directory) can still work on a
mounted/selected directory.

All paths resolve inside `cwd`; absolute paths, `..` escapes and symlinks that
leave the root are refused. Reads/writes are capped at 256 KB, binary files are
not printed, `grep` skips dependency/cache directories, and `rm` refuses the
root and symlinks. Configure only a directory whose exposure to the agent is
intended.
- If a tool answers an agent's message, the owning agent is re-invoked with the
  tool output so it can finish its answer.

### FR-7 Agent ↔ tool loop

1. Alice types a message mentioning Alice's agent (or a DM/triage wakes it).
2. Alice's **client-node runtime** sees the room message over its relay WebSocket,
   plans the dispatch locally, runs OpenCode with the transcript + prompt, and posts
   the agent message back to the relay (`@redis GET deploy:version`).
3. The relay switches/stores that message; Alice's runtime sees it, plans the tool
   job and executes the Redis tool locally on the client host.
4. The runtime posts the tool reply (`kind: "tool"`) through the relay; the relay
   switches it to the room. Because it replies to Alice's agent message, Alice's
   runtime plans one coalesced `tool-result` turn with the tool output and posts the
   final answer in Markdown.
5. Fan-in for multi-tool messages is handled in the client runtime: it waits for all
   pending sibling tool replies before sending the single combined tool-result prompt,
   while the relay only switches/stores the individual tool messages.

### FR-8 UI

- Three-part layout: conversation list, chat pane, composer.
- Bubbles: others left in white with an emoji avatar/name/role on a light grey
  canvas; self right in a more-blue bubble (`#b9d6ff`, border `#9ec3fb`). Incoming agent replies use the
  same white bubble as people; the `via agent` chip carries the distinction. In your
  own one-member chat, your agent's replies render on the left like another
  participant (avatar, name, role, `via agent`); tools are bordered terminal cards;
  system events are centred.
- Visual system: white surfaces, `#f2f2f3` chat canvas, `#f6f8fa` chrome,
  `#d8dee6` hairlines, a single blue accent (`#2f6fed`), 6–8 px radii, 13 px body
  text, no shadows or tails on bubbles. Emoji avatars sit on neutral white tiles
  (tools warm grey); a monogram is used when no emoji is set.
- Markdown: headings, lists, tables, blockquotes, links, inline code and fenced
  code with a copy button. HTML is sanitised (DOMPurify).
- Message bubbles (including tool cards, whose 720px cap is removed) can stretch
  to the full chat-room width: the old 74% / 680px max-width cap is removed;
  `.msg-main` fills the row beside the avatar, with bubbles capped at 100%.
- Composer: one-line-high auto-growing textarea (~30 px) that grows as text wraps onto new lines (max 132 px, scrolls internally); Enter sends, Shift+Enter adds a newline,
  and typing `@` opens the mention autocomplete. `@` is the routing syntax. A
  leading `/agent <question>` speaks the question **directly to your own agent**:
  no chat message is posted and nothing is dispatched, so other agents and tools
  never see it. The answer is stored as one agent message whose `meta.question`
  holds the question, rendered as a single card with the question in a tinted
  section above the answer. There is no send button, fixed `@` button or recipient hint.
- Typing indicator while an agent works; live partial preview of the agent's reply.
- While **your own** agent is replying in the current room, a **Stop** button
  appears in the composer tip; it calls the client node (`POST /api/agent/cancel
  {roomId}`), which cancels the runtime invocation, best-effort aborts the OpenCode
  session, suppresses the final agent post, clears preview/typing state, and routes
  `agent:cancelled` through the relay so all tabs clear. The next turn works normally.
- Sidebar: a narrow left **rail** carries your avatar (profile), Conversations
  (with the total unread badge), Contacts, and New conversation; Settings sits at the
  bottom. **Clicking a person, tool, or group in Contacts opens their full profile
  in the right window** with a **Start conversation** button: people show handle,
  role, presence, description, created date/ID plus their agent settings. On your
  own profile the Agent attachment section lists enabled, trigger, model, agent ID,
  OpenCode URL/username, password-set status, working directory and cached
  sessions; on **other people's profiles** it lists only *Enable this agent*,
  *Reply trigger*, *Model*, and *Agent ID*. Tools show role, owner, presence,
  description, mode, language,
  working directory, timeout, script path, command template, stored code, created
  date/ID and the private-to-owner note; groups show type (people/tools/groups),
  topic, creator, member count/details, created date and ID. Your own user profile
  and your tool profiles also show an **Edit** button that opens the profile/tool
  editor (the right-pane profile refreshes after saving); other people's profiles
  are read-only. Start conversation opens/reuses the DM for a person (the
  self-chat when it is you), opens the group room for a group, or opens/creates a
  private conversation containing **only that target tool** (a single-tool room).
  Opening any room hides the profile pane. Clicking your own row
  still unfolds/collapses your own tools in a lower-level indented list under you
  (tools do not appear in the top-level contact list) and also shows your own
  profile. Right-clicking contacts has no popup menu (the browser context menu is
  suppressed); open a profile with left-click. Only your own human profile is
  editable; there are no inline action buttons and **no search boxes** in the
  sidebar.
- **Groups in Contacts**: a Groups section lists every group you belong to. Clicking
  opens its right-pane profile; Start conversation opens the room. The room drawer
  carries `Edit group` and, for the creator, `Delete group`.
- Room info drawer: topic and one combined **Participants** list (humans, tools
  and member groups, each group row carries a `GROUP` badge and opens the group
  room when you belong to it), roles, agent/tool status, add/remove members.
- **New conversation** first chooses the membership kind: *People*, *My tools*,
  or *Groups only*; the checklist only offers people, your own tools, or the groups
  you belong to accordingly (creator/owner automatically has access to tool-only
  and groups-only rooms). Mention autocomplete in a parent group includes member
  groups. Live WebSocket updates use effective membership, so messages and events
  in groups-only/tool-only rooms render immediately without a reload.
- Group-authored messages in a parent room render with the group avatar and name
  plus a `GROUP` badge; the `forwarded` badge appears only on the final answer
  copy (`meta.forwardedAnswer`), not on copies inside subgroups.
- Settings: profile editor (basic + agent), tool editor with test runner, OpenCode
  "Detect" and "Test connection". The Contacts tab is the primary participant
  entry; no modal is needed to browse users.
- The identity panel shows people first, then tools as read-only participants,
  with a note that tools reply when mentioned rather than acting as identities.
- Responsive down to phone width; light theme with a single blue accent.
- Day dividers, timestamps, unread badges, empty states, toasts for failures.

### FR-9 Persistence and operations

- Single JSON store (`data/store.json`, mode 0600) with atomic writes and debounced
  flushes. No external database for v1.
- Seed data on first run: a five-person team, three tools owned by Alice (in her
  private tool-only group *My tools*), two people groups (including the general
  room) and one DM, plus short seeded conversations.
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
| **Web client** (`web/`) | Presentation only: rooms/messages/profiles, composer, markdown, mention autocomplete, streaming rendering, WebSocket UI client | Vanilla ES modules, `marked`, `DOMPurify` |
| **Relay server** (`server/`) | Auth, users/rooms/messages store, room membership/routing, message & event switching, group forwarding, WebSocket hub. **No agents/tools/OpenCode, no UI** | Python ≥ 3.10, FastAPI, uvicorn |
| **Client node** (`client/`) | Per-host edge + runtime: serves `web/`, proxies `/api/*` and `/ws`, hosts persistent per-user runtime (`client/runtime.py`), trigger planner (`client/runtime_router.py`), local tool executor (`client/tools.py`), OpenCode client (`client/opencode.py`). Keeps only local runtime state (sessions, session map) | Python ≥ 3.10, FastAPI, httpx, websockets |
| **Installers** (`deploy/`) | Install relay or client node as a systemd service, with `--dry-run`, `--uninstall`, `--purge` | Bash |
| **OpenCode** | LLM agent sessions, tools, model access | External HTTP service (V2 API) |
| **Tool scripts** (`tools/*.py`) | Redis queries, host operations, mock CI | Python scripts reading `ALLCHAT_*` env |

### 5.2 Key design decisions

- **Relay switches messages; client runtime executes.** The server owns canonical
  chat/user/room state and routes messages/events between client nodes. It embeds no
  LLM/tool loop. The client node owns agent/tool runtime and OpenCode/tool execution.
- **Presentation-only web.** The browser renders state and sends user actions to its
  same-origin client node; it never claims jobs, runs OpenCode, or posts runtime
  results. This keeps the browser thin and agents working when no tab is open.
- **Server-authoritative message metadata.** `depth`, `chainId`, `parentId`, `hops`,
  `responders` and mention parsing are computed server-side/shared; trigger planning
  for a client's own participants runs in `client/runtime_router.py`.
- **Same-origin everywhere, no CORS.** Browser talks only to the client node; the
  client node runtime talks server-to-server to the relay via HTTP/WS.
- **Tools are users.** Tool participants share the same membership, mention and
  message model; only their executor differs (now `client/tools.py`).
- **JSON store.** Simple, inspectable, zero native dependencies, good enough for a
  team room. The store interface is isolated in `server/store.py` for a future
  SQLite swap.

### 5.3 Runtime protocol

The relay no longer emits `agent:job`. Each signed-in user's client-node runtime
opens a WebSocket directly to the relay authenticated with that user's session
cookie and marked `?role=runtime` (runtime sockets receive room events but do not
count as online UI presence). It watches `message`/`room`/`user` events, runs
`client/runtime_router.plan_dispatch` for its own user/owned tools, and executes
local work:

- **Agent turn**: fetch raw config via `GET /api/runtime/config`; call OpenCode
  directly; emit `agent:typing`, `agent:delta`, `agent:error`, `triage:start/done`
  via `POST /api/runtime/events`; post the final message with the normal
  `POST /api/rooms/:id/messages` (as the owning user, `meta.viaAgent: true`).
- **Tool turn**: run `client/tools.py` locally; emit tool typing events; post the
  reply via `POST /api/runtime/messages` (`kind: "tool"`, `authorId` = own tool).
- **Coalescing**: for a multi-tool message, the runtime tracks pending sibling tool
  replies; the last reply triggers one combined `tool-result` agent turn.
- **Cancel**: browser Stop → client node `POST /api/agent/cancel` → runtime sets the
  active invocation's cancel event, aborts OpenCode, emits cancellation, suppresses
  the final post.
- **Restart/offline browser**: the client node persists captured sessions and agent
  session ids in `CLIENT_DATA_DIR`; the runtime reconnects and keeps working when no
  browser tab is open.

The client node serves browser-facing local endpoints (`/api/agent/invoke`,
`/api/agent/ask`, `/api/agent/cancel`, `/api/opencode/detect`,
`/api/opencode/capabilities`, `/api/tools/:id/test`) and blocks browser access to the
internal `/api/runtime/*` routes.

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
- Tool call rule: each tool runs at most ONCE per message — only the first
  "@tool <command>" line for that tool executes; repeating @tool in one message
  does NOT run it again. Wait for the reply, then send the next command.
- Do not invent tool output; wait for the tool reply.
- Mention teammates only when they must act. Do not prefix replies with your name.
```

When a tool answers one of the agent's messages, the follow-up frame changes shape: it
states that the tool has answered, includes the original request and the tool output in a
fenced block, and lets the agent call the tool again with a new command (still one call
per tool per message) or finish with a final answer that has no `@` mention. The relay
also records the originating human message so the agent stays on task.

### 5.6 Client node (split deployment)

`client/app.py` is the per-host edge. It exists so a person's browser never has to
reach the relay directly, which matters when the relay is on another machine, another
subnet, or behind a firewall.

- **Origin** — serves `web/` from its own address, so the browser's origin is
  `http://<this-host>:8900`. No CORS configuration is involved anywhere.
- **API proxy** — every `/api/*` request is forwarded to the relay with the original
  method, path, query and body. Hop-by-hop headers are dropped; `Host` is rewritten.
- **WebSocket tunnel** — `/ws` upgrades are tunnelled at the TCP level: the upgrade
  request is replayed against the relay and the two sockets are piped together. The
  relay's `hello`/`message`/`presence` protocol is unchanged.
- **No state** — the node does not cache or replicate rooms or messages. Restarting it
  loses nothing; the relay remains the only source of truth.
- **Identity endpoint** — `GET /__client` returns `{role, version, relay, port, uptime}`
  so an operator can verify which relay a host is attached to.
- **The only UI** — the relay answers every non-API path with a `404` JSON
  (`tag: "relay-only"`) telling the reader to use a client node. It has no `web/`
  assets at all, so opening the relay in a browser cannot start a chat session.
- **Failure behaviour** — if the relay is unreachable, API calls return `502` with a
  JSON error naming the relay, while the web UI itself keeps loading.
- **TLS** — `--tls-cert` / `--tls-key` (or `ALLCHAT_TLS_CERT` / `ALLCHAT_TLS_KEY`)
  switch the node to HTTPS, which browsers require for notifications. With
  `--tls-port` the node also keeps the plain HTTP port alive purely to `308`-redirect
  to HTTPS, so a stale `http://` bookmark never yields `ERR_EMPTY_RESPONSE`.
- **Configuration** — `--relay`, `--port`, `--host`, `--token`, or
  `ALLCHAT_RELAY` / `PORT` / `HOST` / `ALLCHAT_CLIENT_TOKEN`. It binds `0.0.0.0` by
  default, like the relay.

#### Client tokens

When `ALLCHAT_CLIENT_TOKEN` is set on the relay, every `/api/*` request and every
`/ws` upgrade must carry `x-allchat-client: <token>`:

- Requests without it get `401` with `tag: "client-token"`; WebSocket upgrades are
  refused with HTTP 403.
- A client node gets the token from `--token` / `ALLCHAT_CLIENT_TOKEN` and adds it to
  both the HTTP proxy and the WebSocket handshake.
- A browser therefore cannot reach the relay directly even if it knows the URL: only
  a node holding the token can. Without a token the relay still serves no UI, and the
  port should additionally be restricted at the firewall.

Deployment topology is documented in `DEPLOY.md`; `deploy/install-server.sh` and
`deploy/install-client.sh` install either role as a systemd unit.

---

## 6. Data model

```jsonc
User {
  id, handle, displayName, kind: "human"|"tool",
  ownerId?: string,              // tools only: the human creator/owner
  role, description, status: "online"|"away"|"offline",
  avatar: { emoji, color, imageUrl? }, // photo URL or /api/avatars/…; emoji fallback
  createdAt,
  agent?: {                       // humans only
    enabled, url, username, password,            // password never serialized to clients
    model: { providerID, id } | null,            // set via parse_model_ref
    agentID: string | null,
    directory: string | null,
    trigger: "mention"|"off",             // legacy "all" is read as mention
    sessions: { [roomId]: sessionId }
  },
  reads?: { [roomId]: timestamp } // how far this user has read each room (internal only; never serialized)
  tool?: {                        // tools only
    command, cwd, timeoutMs, description,
    mode?: "code"|"command",
    language?: "python"|"bash",   // when inline code is stored
    code?: string, autoCommand?: boolean,
    env?: { [name]: string }      // per-tool env vars passed to the tool process
  }
}

Room {
  id, name, type: "group"|"dm", topic,
  handle?,                       // unique group @handle (slug of name)
  memberIds: [...],              // people OR tools OR group ids (never mixed)
  createdBy, createdAt, updatedAt
}

Message {
  id, roomId, authorId, kind: "human"|"agent"|"tool"|"group"|"system",
  text, createdAt,
  mentions: [userId],
  parentId, depth, chainId,
  meta.forwardedFrom?: { roomId, messageId },  // bridged copy from another group
  meta.forwardedAnswer?: true,                 // final subgroup answer in the parent (badge)
  hops: { [userId]: count },     // agent-owner messages in the current round (tools excluded)
  responders: [userId],          // author dedupe for the current round
  meta: { clientId, viaAgent, agentName, model, question, tool: { command, exitCode, durationMs, timedOut }, error, seeded }
}
```

Store file: `{ version, users, rooms, messages: { [roomId]: Message[] }, meta }`.
Messages are capped per room (default 2 000) and the file is rewritten atomically.
A message's text is capped at **1 MB of UTF-8** (`MAX_MESSAGE_BYTES`): longer text is
rejected with `413` and tag `message-too-long` instead of being silently truncated.
The cap applies to message text only — image/file uploads (for example avatar uploads,
2 MB) are excluded. JSON request bodies are capped at 3 MB (`413`, tag `body-too-large`)
on both the relay and the client-node proxy; raw avatar uploads bypass that JSON cap.

---

## 7. HTTP API

### 7.1 Relay API (`server/`, called by client nodes)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/health` | liveness + version (public) |
| GET | `/api/auth/session` | session probe: `{authenticated, user?, team?}` (public, always 200) |
| POST | `/api/auth/register` | create an account (handle, password, profile, agent) and sign in |
| POST | `/api/auth/login` | handle + password → session cookie |
| POST | `/api/auth/logout` | clear the session |
| GET | `/api/auth/me` | the signed-in user |
| GET | `/api/bootstrap` | me, visible users (people + my own tools), rooms (with unread), settings |
| GET | `/api/users` | visible participants: all people + only my own tools |
| GET | `/api/tool-templates` | default tools (`files`, `pg`, `redis`, `ci`, `ops`) as copyable bases: `{templates: [{id, handle, displayName, role, description, tool}]}` with template `env` defaults and a fresh non-colliding handle suggestion per caller |
| POST | `/api/users` | create a **tool** owned by the signed-in human (people register instead); handle must not collide with a user or group handle |
| POST | `/api/avatars` | upload a raw image body (PNG/JPEG/WebP/GIF, max 2 MB); returns `{url}` |
| GET | `/api/avatars/:name` | serve an uploaded avatar (session-protected, immutable cache) |
| PATCH | `/api/users/:id` | edit my profile/agent, or one of my own tools (404 for another user's tool); `password` changes mine; object fields (`avatar`, `agent`, `tool`) are type-checked (400); empty `model`/`agentID` clears them |
| DELETE | `/api/users/:id` | delete my account (and my tools), or one of my own tools; deleting a human transfers groups they created to a remaining human member |
| GET | `/api/rooms` | rooms you effectively belong to (direct, creator, or through a child group) + last message |
| POST | `/api/rooms` | create group/DM or one-member self-chat; a group is only people, only my tools, or only groups I belong to (never a mix); returns `handle` |
| PATCH | `/api/rooms/:id` | rename, add members (same exclusive kind; groups require actor effective membership + no cycles; tools must be mine); only the group creator can remove members; DMs cannot change members |
| DELETE | `/api/rooms/:id` | delete a group (creator only) |
| GET | `/api/rooms/:id/messages?limit=&before=` | history (ascending) |
| DELETE | `/api/rooms/:id/messages` | clear all messages in the room for everyone (effective members only); resets stored per-room sessions, broadcasts `room:cleared` |
| POST | `/api/rooms/:id/messages` | send a human/agent message; stored/switched/forwarded only (no runtime dispatch); `meta` must be an object (400 otherwise); text max 1 MB UTF-8 (413 `message-too-long`) |
| POST | `/api/rooms/:id/read` | mark a room read up to a timestamp (stored on the user) |
| POST | `/api/typing` | optional typing presentation signal |
| GET | `/api/runtime/config` | internal: raw agent config for the signed-in user's client runtime (browser proxy blocks this) |
| POST | `/api/runtime/messages` | internal: post a tool-authored reply for a tool owned by the signed-in user; text max 1 MB UTF-8 (413 `message-too-long`) |
| POST | `/api/runtime/events` | internal: broadcast validated runtime presentation events (`agent:typing`, `agent:delta`, `agent:cancelled`, `agent:error`, `triage:*`, `toast`) to the room audience |

Relay WebSocket `/ws` requires the session cookie (and client token when configured).
`?role=runtime` marks client-runtime sockets (receive room events, excluded from UI
presence). Client → server: `{ "type": "hello" }`. Server → client events: `message`,
`room`, `room:removed`, `room:cleared`, `user`, `user:removed`, `presence`,
`agent:typing`, `agent:delta`, `agent:cancelled`, `agent:error`, `triage:start`,
`triage:done`, `toast`. Every event is scoped to the room audience / recipient.

### 7.2 Client-node local endpoints (browser same-origin)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/agent/invoke` | manual agent turn on a message (handled by the local runtime) |
| POST | `/api/agent/ask` | run my agent on an ad-hoc question (runtime posts the result) |
| POST | `/api/agent/cancel` | cancel my active agent turn in a room (`{roomId}`) |
| GET | `/api/opencode/capabilities?userId=` | proxy local OpenCode models/agents for my config |
| POST | `/api/opencode/detect` | detect local OpenCode on the client host; returns `{url, username, hasPassword, source, found, reachable, info}` and never the raw password |
| POST | `/api/tools/generate` | ask my enabled agent to design a new tool from a description (`{description}`); the agent returns a JSON tool spec which is validated and created via the relay; returns `{user}` |
| POST | `/api/tools/:id/fix` | ask my enabled agent to update/modify one of my tools (`{problem?, context?}` = requested change text and optional latest test output); returns updated `{user}` |
| POST | `/api/tools/:id/test` | execute my own tool locally without posting |

All other `/api/*` requests are proxied to the relay. Browser access to
`/api/runtime/*` is blocked by the client node. For `PATCH /api/users/:id`, the proxy
accepts `agent.useDetectedCredentials: true` (only when the URL/username match the local
detection) and injects the detected password server-side before forwarding. Only one
runtime runs per user account even when the same person has multiple session tokens;
WebSocket upgrades with an `Origin` header must match the request host.

---

## 8. UI specification

The web client uses the **AllChat/Weave design system** (replaced the earlier WeChat-like bubble layout; where the new design and old UI conflicted, the new UI wins while all real product features remain).

- **Night mode**: Settings → Preferences → Appearance has a Night mode switch styled like Reduce motion (`allchat.theme` in localStorage, defaults to the OS `prefers-color-scheme` when unset; applied before CSS loads to avoid flash). Night mode swaps the design tokens to a dark blue-slate palette (`#0d131d` background, `#151e2b` surfaces, `#e8eef8` ink), darkens rails/overlays/code blocks and keeps the same component layout; the sign-in page follows the stored theme too.
- **Design tokens & fonts**: light mode uses white surfaces `#ffffff`, blue-tinted page/sidebar `#f5f8ff`, warm accent `#eaf1ff`, ink `#101828`, secondary `#344054`, muted `#667085`, border `#d7e0ef` / `#edf2f8`, accent `#2563eb`, success `#16a34a`, warn `#f59e0b`, danger `#ef4444`. Inter for display and body, IBM Plex Mono for meta/code (self-hosted under `web/assets/fonts/`). Radii 10–20 px, soft shadows and 150/240 ms motion with standard easing; `prefers-reduced-motion` and the manual Reduce motion preference are respected.
- **Shell**: four-column desktop grid — 68 px dark **rail** (brand/home, Chats, Agents & tools, Notifications, Settings, avatar), 292 px **conversation sidebar**, flexible **chat** column, 308 px **context panel**. The context panel is open by default on ≥1280 px and its open/closed state is persisted per browser (`allchat.panel`), so a closed panel stays closed across page reloads; it is a slide-over on 1024–1279 px, and below 1024 px the sidebar becomes a slide-over drawer; below 720 px the rail is hidden and mobile quick actions (Agents & tools / Settings) appear in the sidebar footer. No horizontal overflow from 360 px upward.
- **Rail**: blue brand tile returns to the default room; Chats highlights; Agents & tools opens the modal; Notifications opens the popover and shows an unread dot; Settings/avatar open the settings modal with tooltips. Active rail buttons show a 3 px accent bar.
- **Sidebar**: **Search** trigger (`Ctrl/Cmd+K` search modal) and **New group** button (no brand/wordmark row). Below, conversations are split into **Groups** and **Direct messages**, each sorted by last activity: 38 px square group avatar or circular DM avatar with live presence dot, name, relative time, one-line preview (`Author: …`), working dot while a participant is typing/running, and a blue unread pill. Agent replies in the unread backlog add a sparkle glyph inside the pill and update its title; colour is not the sole signal. The sidebar footer carries only the mobile quick actions (Agents & tools / Settings); the signed-in user profile entry point is the rail avatar.
- **Chat header**: menu button on mobile, room/person avatar, name, and meta line with live online/offline status or member/agent/tool counts plus topic; a `reconnecting…` label appears only when the WebSocket drops. Actions: search, **Add agent** (opens Agents & tools modal) for groups, and an **Info** toggle that shows/hides the context panel. No separate connected pill.
- **Pin bar**: when a group has a topic, a tinted strip below the header shows the pinned topic with a **View** button that opens the context panel. Hidden for DMs.
- **Messages**: other participants' rows are left-aligned with avatar, author name, role/agent/tool pill, optional `You` pill, forwarded tag, timestamp and hover action strip (reply, copy, **@ mention** to insert the author's handle in the composer, and **Ask my agent** on other people's messages when your agent is enabled; there is no secondary message menu) at its original right-edge position in the header. Messages are flat (no message bubbles) and all left-aligned on the canvas with 42 px avatars in medium-rich gradient default tones (blue, sky, violet, green, amber, rose with a soft 135° top-left-to-bottom-right gradient and matching deep coloured foreground; no gray/white defaults) — teammates, tools, groups and the signed-in user's own messages (human, streaming preview, `/agent` pending/exchange cards and agent replies posted under their account) use the original left layout with the avatar on the left; tool outputs are flat mono command header + Markdown output without an enclosing card. Message bodies render sanitised Markdown (`marked` + `DOMPurify`, fenced code, tables, quotes, links with `noopener`, copy buttons). Quote replies show a clickable reference to the parent message that scrolls to and flashes it. Tool messages use an Agent-style card with a mono `$ command` header (truncated with an expand toggle when it overflows, expands to the full command), exit code/duration/timeout/truncated meta and Markdown output. Agent `/agent` exchanges render as one card with the question and answer; streaming previews use the same card with a cursor. Human `via agent` messages show an Agent pill. Day dividers separate days; system messages use a quiet system line.
- **Empty state**: an illustrative avatar, room welcome title and short hint occupy the message pane when a room has no messages.
- **Scroll/read model**: preserved from the previous client — `scroll-behavior: auto`, incremental append into `#msgList` rather than rebuilding, exact reading-position restore when returning to a room, per-message read-progress updates and server-stored read markers, an **unread divider** before the first unread message, a floating **`N new messages`** jump pill when scrolled up, and a follow-to-bottom only while the reader is at the bottom or sent/started their own agent. Sending always jumps to the bottom.
- **Composer**: bordered rounded composer with compact one-line-high auto-growing textarea (composer height does not jump when the send button appears) that grows as text wraps onto new lines up to 132 px before scrolling (max 1 MB of message text; over-limit sends show a warning toast) and a send button that only appears while the composer has non-empty text (the `@` mention autocomplete still opens while typing `@`); focus shows a thin 1px accent border edge with no glow; Stop button appears beside Send while your own agent is replying and calls the client-node cancel endpoint. Reply strip shows the message being replied to. Drafts (text + reply target) are kept per room in memory: switching rooms saves the current draft, shows the target room's own draft (empty if none) and stops typing in the room you left; sending or `/agent` clears that room's draft. `/agent <question>` runs the local ask flow and displays a pending Q/A card; the answer streams into it and then settles as one exchange card without posting the question as a separate message. Pending state suppresses duplicate/empty replies silently.
- **Waiting zone**: unaddressed group messages triaged by agents show a tinted bar above the composer with compact agent chips (waiting vs thinking dots). It never becomes a message row and disappears chip-by-chip.
- **Context panel**: for groups it shows the square avatar/name/topic/meta, **Agents** section (members with enabled agents, trigger status, click opens profile; when none are present it shows only the empty hint, no Add button), and **Members** section (humans, tools, child groups with role/handle, owner pill, click opens profile/room, expand/collapse beyond four). Group settings (header gear), including Clear history and Delete group (creator only), live in the group settings modal. For DMs it shows contact summary with presence, profile details, agent attachment summary (credentials only on the user's own profile/settings), shared groups and actions (Direct message / Profile / Edit profile). Tool profiles show command/owner/mode/timeout and Edit/Start conversation actions.
- **Agents & tools modal**: rail/Header access; searchable card grid with filters All / People / Agents / Tools; cards show avatar, name, role, description, tags (person/agent/tool, role, enabled status, tool owner), availability and actions (**Profile**, **Edit** for tools, **Add to group** when compatible with the active group or **In this group** when already present). Footer offers **Create tool**.
- **Modals**: all use the new rounded modal layer with close button, footer actions, keyboard focus trap, Esc/backdrop close and focus restore:
  - **New group**: name, topic, People / Tools / Groups segmented type (exclusive — never mixed), dedicated member checklist for the selected type (self locked for people), validation and POST `/api/rooms`.
  - **Group settings**: name, topic, existing member checklist with creator lock rules, edit save (`PATCH /api/rooms/:id`), plus Clear history and Delete group confirmations.
  - **Settings/Profile**: a 760 px tabbed modal with the original three small text tabs (Profile / Agent / Preferences) and section cards, sticky footer and mobile bottom-sheet layout. **Profile**: card-based avatar editor (68 px live preview, Upload/Remove photo PNG/JPEG/WebP/GIF ≤ 2 MB, single-line URL input, compact emoji fallback), Basic info card (display name, role, description, optional new password), Danger zone card (delete account). **Agent**: Connection card (enable switch, OpenCode URL with Detect/Test buttons, Basic-auth username/password, connection status) and Behavior card (reply trigger, working directory, model and agent selects populated from capabilities). **Preferences**: Appearance card (English/中文 language switch, Night mode switch (same style as Reduce motion), comfortable/compact density applied immediately, reduce-motion switch), Desktop notifications card (status, diagnostics, enable/test actions) and Account card (signed-in user, sign out, app name/tagline/version). Footer button reads **Save changes**.
  - **Create tool page (mode switch + templates)**: creating a tool opens a redesigned modal with a two-card mode switch at the top (**Write it myself** active / **Create with agent**) and a **Start from a default tool** gallery of default template cards (Filesystem, PostgreSQL, Redis, CI, Ops). Clicking a card prefills the form and code editor with that tool's source and a free handle, ready to customize. The same switch appears in the agent builder modal, letting the user jump between the manual editor and the agent builder without leaving the create flow (tabs collapse to one column on narrow screens).
  - **Tool editor**: create/edit tool with handle, display name, role, description, mode (Write code vs Command template), timeout, language (Python/Bash) with Starter template, dark code editor, command field with guide link `/tools.html`, an **Environment variables** editor (key/value rows with Add/Remove, prefilled from templates), working directory, and (on edit) test runner that saves then runs `POST /api/tools/:id/test` and shows output/exit status. The edit modal also has **Change with agent** with an optional change-request input: it sends the requested change plus the latest test output to `POST /api/tools/:id/fix`; the runtime asks the owner's enabled agent to return an updated tool spec (same handle preserved), parses/validates it and PATCHes the tool via the relay, then refreshes the editor with the updated code.
  - **Tool builder (create with agent)**: a modal with a description textarea (max 4000 chars, `Generate tool` button). Submitting calls the local client-node `POST /api/tools/generate`; the runtime asks the owner's enabled agent (via a dedicated short-lived OpenCode session, model/agent/directory from the owner's config) to return a strict JSON tool spec (handle, displayName, role, description, tool `{mode, language, code, command, cwd, timeoutMs}`). The reply is parsed (Markdown fences tolerated), validated/clamped (handle normalized and de-duplicated against existing handles; code ≤32 KB; timeout 1000–120000 ms), posted to the relay `POST /api/users` as a private tool owned by the caller, and the short-lived session is deleted. The UI then refreshes, shows a success toast and opens the created tool in the tool editor for review/testing. Errors surface as toasts without closing the modal.
  - **Search modal** (`Ctrl/Cmd+K`): searches conversations, people/tools and quick actions (New group, Agents & tools, Settings) with arrow-key/Enter selection and Esc close.
  - **Profile modal** for other people/tools; **confirm** dialogs for destructive actions.
- **Notifications popover**: bell in rail opens a panel listing local incoming notices (mentions, agent replies, messages) plus server-unread rooms after reload, with unread markers, **Mark all read** (clears notices and server read markers for unread rooms) and click-to-open. Desktop OS notifications remain opt-in from Settings Preferences, never prompt on load, and skip the active visible room/own messages.
- **Settings/Account/language**: the rail settings gear and avatar open the tabbed Settings modal. Language is switched inside Preferences (English / 中文) and rebuilds the whole UI including message rows; stored in `localStorage` (`allchat.locale`) and reflected on `<html lang>`. The sign-in page keeps its own language toggle. All dynamic UI strings use `t()`; dictionaries are kept at exact parity (the UI test checks it).
- **Sign-in page**: restyled with the same tokens/fonts into a centered rounded card with the brand mark, Sign in / Create account tabs, language button and the existing login/register fields (profile, avatar emoji, optional OpenCode agent fields).
- **Custom tool guide** (`web/tools.html`): standalone guide restyled to the same palette/fonts and updated copy about client-node tool execution.
- **Responsive**: desktop full rail+sidebar+chat+context; tablet sidebar/context slide-overs with scrim; mobile hides rail, collapses context to full-screen panel and shows quick actions in sidebar; modals become bottom sheets on narrow screens; touch targets are larger; reduced-motion respected.
- **Accessibility**: semantic headings/buttons/inputs, visible focus rings, ARIA labels/roles on modals/menus/toggles, focus trap in modals, live regions for incoming messages and toasts, keyboard-operable search/mentions/composer.

---

## 9. Security and trust model

AllChat is designed for a trusted network, but it now has real accounts.

- **Accounts.** Registration is open: a handle, a password (≥ 8 chars, scrypt with
  a per-password salt). Passwords are never returned by any API.
- **Sessions.** Login issues an opaque random token stored server-side and sent as
  an `HttpOnly`, `SameSite=Lax` cookie (7 days). Logout and password changes revoke
  it; changing the password signs out every other session.
- **Identity is server-side.** Every request and WebSocket derives the actor from
  the session. `authorId`/`userId` in a request body are ignored, so a client cannot
  post or invoke an agent as someone else.
- **One workspace, private rooms.** There is no team partitioning: every
  registered account can list all participants. Room lists and message endpoints
  are scoped to room members, so DMs and self-chats are not listed or readable by
  outsiders (they get `404`). Registration joins the shared general room when one
  exists; other groups are invitation-only and no general room is created implicitly.
  Live WebSocket events are room-scoped too: **a DM message reaches only its two
  members**, **a group message reaches every member of that group**, and room
  updates, typing and agent deltas follow the same audience. The client discards
  events for rooms it is not in.
- **Transport.** Cookies are `Secure` when the page is served over HTTPS; terminate
  TLS at the client node or in front of it. Without TLS, session cookies travel in
  clear text — keep the network trusted.
- **Tools execute on the client-node host.** Only configure tool commands you trust.
  Tool creation is limited to your own tools/owner.
- **OpenCode credentials** live in the relay store (mode 0600) and are redacted from
  participant APIs; the signed-in user's client runtime fetches its own config through
  the internal runtime endpoint (browser proxy blocks `/api/runtime/*`). Local OpenCode
  detection (`POST /api/opencode/detect`) returns only metadata (`url`, `username`,
  `hasPassword`, `reachable`) — never the raw password; the client node applies detected
  credentials server-side when saving settings marked `useDetectedCredentials: true`.
- Per-user read markers (`reads`) are internal state and are never serialized to other
  participants. Uploaded avatar files are only deleted once no profile references them.
  Unexpected server errors return a generic `Internal server error.` message (details
  stay in the server log).
- **What is still missing:** rate limiting, email verification, password reset,
  team ownership/roles, audit logs. Treat an exposed deployment accordingly.
- The proxy only accepts `http:`/`https:` URLs and blocks link-local/cloud-metadata
  addresses; loopback and LAN are allowed (agents usually run locally).
- Tool output and agent output are untrusted text: rendered through Markdown +
  DOMPurify, never `innerHTML` with raw input.
- Tool chains are capped (per-participant `MAX_HOPS`, output size, timeout) to contain runaway
  loops. A production version would add auth, per-room ACLs, approval gates for
  tools, audit logs, and rate limits.

---

## 10. Persistence and configuration

- Relay `DATA_DIR` (default `./data`) contains `store.json`, `avatars/`, and
  per-user tool scripts under `users/<ownerId>/tools/<handle>.py|sh` (the
  authoritative saved copy for code-mode/agent-created tools); client
  `CLIENT_DATA_DIR` (default `./data/client`, packaged installs
  `/var/lib/allchat/client`, created by the installer/deb for the service user)
  contains captured sessions and the OpenCode session map
  (`runtime-sessions.json`) plus the local execution copies under
  `users/<userId>/tools/<handle>.py|sh`.
- Environment: `PORT` (default relay 8899 / client 8900), `HOST` (default
  `0.0.0.0`), `OPENCODE_URL`, `OPENCODE_USERNAME` (default `opencode`),
  `OPENCODE_PASSWORD`, `ALLCHAT_DISABLE_AUTODETECT=1`, `ALLCHAT_MAX_HOPS`,
  `ALLCHAT_CLIENT_TOKEN`, `CLIENT_DATA_DIR` (client runtime state).
- OpenCode detection runs on the **client node** (`POST /api/opencode/detect`);
  the relay no longer detects or calls OpenCode.
- Delete `DATA_DIR/store.json` (with the relay stopped) to reseed the demo dataset;
  delete `CLIENT_DATA_DIR/runtime-sessions.json` to reset client runtime sessions.
- Python dependencies live in `requirements.txt`; `npm run setup` creates `.venv` and installs them.

---

## 11. Running

Both roles are always required; the relay serves no UI. They live in separate
top-level packages, `server/` (`python -m server`) and `client/` (`python -m client`),
with a small `shared/` module both import.

```bash
npm run setup        # python3 -m venv .venv && pip install -r requirements.txt
npm run dev          # local demo: relay :8899 + client :8900, prints both URLs
```

Split deployment (relay switches messages, each host runs a client node):

```bash
# on the relay host
PORT=8899 ALLCHAT_CLIENT_TOKEN=<secret> npm run start:relay

# on each user's host — this is what the browser opens
npm run start:client -- --relay http://<relay-host>:8899 --port 8900 --token <secret>
# → http://0.0.0.0:8900, LAN http://<this-host>:8900
```

```bash
npm test             # unittest: router, tools, store, relay, client node, installers
npm run test:ui      # headless-browser smoke via relay + client (needs Node + Chromium)
```

As systemd services (see `DEPLOY.md`):

```bash
sudo ./deploy/install-server.sh --port 8899
sudo ./deploy/install-client.sh --relay http://<relay-host>:8899 --port 8900
```

Packaging and releases:

```bash
./deploy/package.sh --version X --outdir dist   # tarball + .deb
git tag vX && git push origin vX                # CI builds, tests and publishes
```

The seed creates demo people (e.g. handle `alice`) whose password starts as
`allchat`. Registration is open and there is no team code; every account joins the
same workspace.

Requirements: Python ≥ 3.10, a running OpenCode service for live agents, and Redis
for the demo `@redis` tool (the tool prints a helpful error if unavailable).
Node.js is only needed for the optional browser smoke test.

---

## 12. Testing strategy

`npm test` runs `python -m unittest discover -s tests`:

1. **Router/runtime planner** — mention boundaries, code-block exclusion, unknown
   handles, all-tokens, shell-safe mention stripping, trigger/DM/tool-callback
   planning, single-tool/tool-group loops and hop guards (`client/runtime_router.py`).
2. **Tools** — env delivery, template quoting, exit codes, process-group timeout,
   ANSI stripping and truncation (`client/tools.py`).
3. **Relay + client runtime** — boot a real relay and client node on temp dirs;
   registration/login/logout, session enforcement, room-membership scoping, author
   identity from session, message post/read, mentions, dedupe, **client-runtime tool
   execution and agent loops via runtime WebSockets/events**, group forwarding, JSON
   404s, no relay web UI, client-token enforcement.
4. **Client node** — serves UI from own origin, proxies reads/writes/errors, bridges
   browser WebSocket, returns `502` while serving UI when relay is down, persists
   runtime sessions, runs tools without any browser tab, installers dry-run checks.
5. **UI smoke** (`npm run test:ui`) — headless Chromium against relay + client:
   presentation, tool cards, contact profiles, stop button, sanitisation, i18n.
6. **Manual live** — real OpenCode agent + real Redis/PG tools on the client node,
   verifying the agent → tool → agent loop.

---

## 13. Roadmap

- Multi-user runtime service identities / remote runtime pool beyond the per-host client node.
- Per-room agent sessions with summarised context and token budgets.
- Tool approval prompts, per-tool ACLs and audit trail.
- Auth (magic link), presence, read receipts, file attachments, reactions.
- More agent backends behind the same `invoke` contract.
- SQLite store and message search.

---

## 14. Change log

| Version | Date | Change |
|---------|------|--------|
| 2.43 | 2026-12-30 | Own messages now get the same light-blue hover/focus background as other messages; removed the transparent hover override on self/agent/tool/group rows. Added UI smoke coverage. Version 0.22.12. |
| 2.42 | 2026-12-30 | Removed the light-blue focus glow (box-shadow focus ring) from the composer, thread composer and text inputs/selects/textareas in both light and night themes; focused fields keep a thin 1px accent border edge. Version 0.22.11. |
| 2.41 | 2026-12-30 | Removed the message secondary **more** menu: copy, reply, **@ mention** (moved out of the menu into the hover action strip) and the Ask-my-agent sparkle action on teammates' human messages are all direct icons in the message action strip. Deleted the dead popover code, styles and root element. Added UI smoke coverage. Version 0.22.10. |
| 2.40 | 2026-12-30 | Made tool settings user-customizable instead of hardcoded: added per-tool `tool.env` (validated env vars, `ALLCHAT_*` reserved, max 32/2000 chars) persisted in store.json and passed to the tool process; template env defaults for PostgreSQL (`PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD`) and Redis (`REDIS_HOST/REDIS_PORT/REDIS_DB`), Filesystem workdir via `cwd`; Redis supports `REDIS_PASSWORD` via `REDISCLI_AUTH`; tool editor gains an env key/value editor prefilled by templates. Tests/docs updated; remembered as a design preference. Version 0.22.9. |
| 2.39 | 2026-12-30 | Added default tools as customizable templates: new `GET /api/tool-templates` serves the built-in tool scripts (files, pg, redis, ci, ops) as code-mode bases with fresh handle suggestions; the Create tool page shows a template card gallery that prefills handle/name/role/description/timeout/code for customization. Added API + UI tests. Version 0.22.8. |
| 2.38 | 2026-12-30 | Redesigned the create-tool flow: moved **Create with agent** out of the Agents & tools footer into a two-card mode switch at the top of the Create tool page (**Write it myself** / **Create with agent**), with matching tabs in the agent builder modal so both modes switch in place; responsive one-column tabs on narrow screens. Updated UI smoke coverage. Version 0.22.7. |
| 2.37 | 2026-12-30 | `tools/files_tool.py` now follows shell command semantics while staying confined to its root: `ls` gains `-a/-l/-h/-R` and multiple paths, `cat [-n]` (raw output), `head`/`tail [-n N]`, `grep` gains `-v/-l/-c/-r/-F` and multiple paths, `rm -f/-rf`, `cp -p` and multiple sources, `mv`/`mkdir` multiple operands, combined short flags and `--`; removed the non-shell `list` helper in favour of `ls -R`. Added tests. Version 0.22.6. |
| 2.36 | 2026-12-29 | Tool scripts are now also saved authoritatively on the relay under per-user directories: `DATA_DIR/users/<ownerId>/tools/<handle>.py|sh` (atomic 0600; written on create/update and synced at relay boot, removed on language switch, command mode, tool/account deletion). The client node keeps its local execution copy under `CLIENT_DATA_DIR/users/<userId>/tools/`. Updated tests/docs. Version 0.22.5. |
| 2.35 | 2026-12-29 | Moved code-mode tool script storage to the client node under a per-user directory: `CLIENT_DATA_DIR/users/<userId>/tools/<handle>.py|sh` (atomic, mode 0600), saved on tool create/update/bootstrap/execution (including agent-created/fixed tools) and removed on language switch, command mode, or tool deletion. The relay now stores only code/language in `store.json` and no longer writes `data/tools` scripts. Updated tests and docs. Version 0.22.4. |
| 2.34 | 2026-12-29 | Fixed starter-template pitfall seen with generated tools: editing an existing tool no longer falls back to the starter template when its code is missing (empty code is shown instead, and the relay rejects saving empty code), so a save/test can no longer overwrite a real script with the placeholder; the starter template also no longer hardcodes `@my_tool` and is labelled as a template. Version 0.22.3. |
| 2.33 | 2026-12-29 | Renamed the tool editor agent action from **Fix with agent** to **Change with agent** and updated its labels/prompt wording to describe modifying/updating the tool (requested change + latest test output), not only fixing errors. Version 0.22.2. |
| 2.32 | 2026-12-29 | Added **Fix with agent** to the tool editor: optional problem input plus the latest test output are sent to new client-node `POST /api/tools/:id/fix`; runtime `fix_tool` asks the owner's enabled agent (short-lived session, tool-fixer prompt) for a corrected tool spec (same handle preserved), validates it and PATCHes the tool, then refreshes the editor. Prompt/parser/runtime/endpoint/UI tests added. Version 0.22.1. |
| 2.31 | 2026-12-29 | Added **Create with agent** tool builder: Agents & tools footer button opens a description modal; new client-node `POST /api/tools/generate` asks the owner's agent to design a JSON tool spec, validates/normalizes it (handle dedupe, 32 KB code cap, timeout clamp) and creates the private tool via the relay, then opens it in the tool editor. New OpenCode tool-builder prompt + parser (`client/opencode.py`) and runtime `generate_tool`; tests for prompt/parser/runtime/endpoint/UI. Version 0.22.0. |
| 2.30 | 2026-12-28 | Composer input starts compact at one-line height (~30 px, original padding) and grows as text wraps onto new lines up to 132 px, then scrolls; composer height still stays fixed when the send button appears. Added UI smoke coverage. Version 0.21.6. |
| 2.29 | 2026-12-28 | Composer input starts at one-line height (40 px), keeps that height through two lines of text, and grows only once text exceeds two lines (up to 132 px, then scrolls). Added UI smoke coverage. Version 0.21.5. |
| 2.28 | 2026-12-28 | Composer keeps the same height whether the send button is visible or not (`composer-bar` reserves 40 px) and the input is two lines high by default, growing only once text exceeds two lines (up to 132 px, then scrolls); restored `autoGrow` resizing. Added UI smoke coverage. Version 0.21.4. |
| 2.27 | 2026-12-28 | Composer input height is fixed at 40 px (internal scroll for multi-line text) instead of auto-growing up to 132 px; removed autoGrow resizing. Added UI smoke coverage. Version 0.21.3. |
| 2.26 | 2026-12-28 | Send button is hidden while the composer is empty and appears as soon as there is text; it hides again after sending/clearing. Added UI smoke coverage. Version 0.21.2. |
| 2.25 | 2026-12-28 | Removed the composer toolbar (the `@` mention button and the Enter/Shift+Enter hint line); typing `@` still opens mention autocomplete and the send button stays right-aligned. Version 0.21.1. |
| 2.24 | 2026-12-28 | Message text limit raised to 1 MB of UTF-8 (`MAX_MESSAGE_BYTES`), enforced with `413 message-too-long` instead of silent 20k truncation; composer allows up to 1 MB and warns client-side when over. JSON request bodies are capped at 3 MB (`413 body-too-large`) on relay and client proxy, while image/file uploads (avatar endpoint) are excluded and keep their own 2 MB limit. Added relay and client tests. Version 0.21.0. |
| 2.23 | 2026-12-27 | Agent prompts now state the tool-call rule explicitly in every room that has tools (including shared/ordinary rooms): each tool runs at most once per message, only the first `@tool <command>` line for that tool executes, repeating `@tool` in the same message does not run it again, and the next command needs a new message after the reply. Tool-group and single-tool guidance now spell out the first-line-only behavior too. Documented the rationale for the one-call-per-tool-per-message rule in FR-6 (single command string, reply correlation/dedupe, ordering/statefulness, loop control). Added prompt tests. Version 0.20.9. |
| 2.22 | 2026-12-27 | Tool command header is expandable: long commands stay one-line ellipsized with a chevron toggle, and clicking expands the full `$ command` (pre-wrapped, newlines/long tokens preserved) and collapses again; expansion state is remembered per message in the session. Added UI smoke coverage. Version 0.20.8. |
| 2.21 | 2026-12-27 | Tool cards now wrap the full `$ command` in the header (no ellipsis/clipping, preserves newlines and long tokens), so long SQL/commands and the complete tool info are visible. Added UI smoke coverage. Version 0.20.7. |
| 2.20 | 2026-12-27 | Context panel open/closed state is persisted per browser (`allchat.panel`) so a closed group Info panel no longer reappears on page reload; Home respects the saved preference. Added UI smoke coverage. Version 0.20.6. |
| 2.19 | 2026-12-27 | Switched the UI font from Poppins / Open Sans to self-hosted Inter (variable, weight 100–900) for display and body; IBM Plex Mono stays for meta/code. Fixed `@font-face` URLs to absolute `/assets/fonts/...` (the relative URLs resolved under `/css/` and returned the HTML fallback, so fonts never loaded). Removed the old font files. Version 0.20.5. |
| 2.18 | 2026-12-27 | Removed the group **Actions** section (Edit group / Clear history / Delete group) from the context panel; those actions remain in the group settings modal opened from the header gear. Updated UI smoke coverage. Version 0.20.4. |
| 2.17 | 2026-12-27 | Removed the **Add** button from the context panel's empty Agents section (the empty-state hint remains; adding agents is still available from the section header and rail). Version 0.20.3. |
| 2.16 | 2026-12-27 | Composer drafts are per room: switching rooms saves the draft (text + reply target), restores that room's own draft, stops typing in the previous room and clears the mention menu; send/`/agent` and room deletion clear the draft. Added UI smoke coverage. Version 0.20.2. |
| 2.15 | 2026-12-22 | Composer send guard: while a message or `/agent` request is in flight, rapid double Enter/click sends once (send button disabled, duplicate POST prevented). Added UI smoke coverage. Version 0.20.1. |
| 2.14 | 2026-12-22 | Bug-fix sweep: DMs reject membership changes (stops history exposure); `/api/opencode/detect` never returns the local OpenCode password (PATCH via client proxy supports `agent.useDetectedCredentials` to apply it server-side); client installs/deb create and configure `/var/lib/allchat/client`; avatar files are deleted only when unreferenced; handles are unique across people, tools and groups; malformed object fields and `timeoutMs` return 400 and unexpected errors return a generic message; `reads` is no longer serialized; deleting an account transfers group ownership; one runtime per user across multiple session tokens; client proxy/serve fixes (ws Origin check, `is_relative_to`, Content-Length); UI model display/clear fixes and detected-password placeholder; `files_tool grep <file>`, `ci_tool` empty-state guards, bounded tool output, `ops` ping option guard, DOMPurify fail-closed, `ui.js` modal root, `ALLCHAT_DISABLE_AUTODETECT` honored. Version 0.20.0. |
| 2.13 | 2026-12-21 | Restyled Night mode control in Settings → Preferences → Appearance to match Reduce motion (switch row with title + hint + toggle) instead of segmented Light/Night buttons. Version 0.19.1. |
| 2.12 | 2026-12-21 | Added Night mode: Light / Night theme switch in Settings → Preferences → Appearance, persisted per browser (`allchat.theme`), defaults to OS colour scheme, applied pre-paint on chat and sign-in pages; full dark token palette plus dark rail, overlays, inputs, cards, cards/modals, code blocks, tool headers and auth page. Version 0.19.0. |
| 2.11 | 2026-12-21 | Unified and minimized the vertical margin between participants: every message block (own, other human, agent, tool) now uses the same 3 px/4 px padding and a 2 px gap between distinct speakers; same-speaker follow-ups stay at 0 margin. Version 0.18.11. |
| 2.10 | 2026-12-21 | Unified minimum line spacing (1.2) across all message kinds, fixing own-message specificity so user, agent and tool/exchange text use the exact same line spacing. Version 0.18.10. |
| 2.09 | 2026-12-21 | Reduced line spacing in all message content to the minimum comfortable setting (line-height 1.2, 2 px paragraph margins, no list-item margins, tighter headings/code blocks). Version 0.18.9. |
| 2.08 | 2026-12-21 | Narrowed line spacing for all chat message content — user/teammate messages, agent text, tool output cards and `/agent` exchange cards — to line-height 1.45 with tighter paragraph/list margins. Version 0.18.8. |
| 2.07 | 2026-12-21 | Narrowed line spacing inside signed-in user's own message text (line-height 1.45, paragraph margin 6 px) while keeping other messages at 1.62. Version 0.18.7. |
| 2.06 | 2026-12-21 | Further compacted the signed-in user's own message blocks (tighter vertical padding and sender-line height; grouped own follow-ups tighter too) while preserving the 10 px gap between distinct speakers and normal text line height. Version 0.18.6. |
| 2.05 | 2026-12-21 | Fixed chat-room vertical rhythm: removed the rule that collapsed spacing after own messages, distinct message rows now keep a 10 px gap between speakers (including own→next) while same-speaker follow-ups stay tight; restored normal 1.62 text line-height inside own messages. Version 0.18.5. |
| 2.04 | 2026-12-21 | Restored airy line spacing inside the signed-in user's own messages (line-height 1.68, slightly wider than other messages) while keeping the compact block padding and larger gap between distinct speakers. Version 0.18.4. |
| 2.03 | 2026-12-21 | Trimmed own-message padding further while increasing vertical spacing between distinct speakers' messages (8 px gap; grouped follow-ups stay tight). Version 0.18.3. |
| 2.02 | 2026-12-21 | Made the signed-in user's own messages slightly more compact (tighter vertical padding, smaller header gap and line-height) while keeping the same left-aligned flat layout. Version 0.18.2. |
| 2.01 | 2026-12-21 | Fixed uploaded avatar photos overflowing the rail avatar (image now fills and crops to the 36 px circle with `object-fit: cover`); clipped all `.avatar` tiles so photos always stay within their shape. Version 0.18.1. |
| 2.00 | 2026-12-21 | Reworked chat message rhythm toward a Discord-like sender list: sender line simplified to bold 16 px author + muted time (removed human role pills and `You` pill; only Agent/Tool/Group keep compact tags), hover actions overlay top-right instead of reserving row height, and consecutive messages from the same speaker within 5 minutes collapse into indented follow-ups without repeating the avatar/name. Version 0.18.0. |
| 1.99 | 2026-12-21 | Message author name increased to 15 px so it is a little larger than the 14 px message body. Version 0.17.16. |
| 1.98 | 2026-12-21 | Increased avatar gradient contrast to a soft but perceptible top-left highlight → deeper bottom-right shading (still understated). Version 0.17.15. |
| 1.97 | 2026-12-21 | Made the avatar background gradient actually perceptible: soft 3-stop 135° diagonal shading plus a faint top sheen, still understated at small avatar sizes. Version 0.17.14. |
| 1.96 | 2026-12-21 | Fixed a delayed read-marker POST firing after a room was deleted (404 in the console); pending read timers are now cancelled/ignored for removed rooms. Version 0.17.13. |
| 1.95 | 2026-12-21 | Added a whisper-subtle 145° gradient to avatar tone backgrounds; kept the same medium-rich palette and deep foregrounds so the depth is barely noticeable. Version 0.17.12. |
| 1.94 | 2026-12-21 | Tuned avatar tones to medium-rich colours (deeper than pastel, lighter than dark fills) with matching deep coloured foregrounds; documents 42 px message avatars. Version 0.17.11. |
| 1.93 | 2026-12-21 | Avatar default tones now use only vivid deep colours (blue/sky/violet/green/amber/rose) with light foreground; removed dark slate/gray avatar tone. Version 0.17.10. |
| 1.92 | 2026-12-21 | Deeper default avatar tone backgrounds (blue/sky/ink/green/amber/rose) with light foreground for better contrast and easier participant recognition. Version 0.17.9. |
| 1.91 | 2026-12-21 | Slightly larger chat message avatars (36 px → 42 px) for easier sender scanning. Version 0.17.8. |
| 1.90 | 2026-12-21 | Restored the message action toolbar (reply / copy / more) to its original right-edge position in the message header. Version 0.17.7. |
| 1.89 | 2026-12-21 | Restored original left alignment for the signed-in user's own messages (and own agent/streaming/exchange cards); all messages are flat, left-aligned rows again with hover actions next to the author/time. Version 0.17.6. |
| 1.88 | 2026-12-21 | Message hover actions (reply/copy/more) now sit next to the author and time in the message header instead of being pushed to the far right edge of the row. Version 0.17.5. |
| 1.87 | 2026-12-21 | Right alignment now applies to every message authored by the signed-in user in all room types and message kinds — human messages, streaming previews, `/agent` pending cards, `/agent` exchange cards and agent replies posted under their account; tool/group/other users stay left-aligned. Version 0.17.4. |
| 1.86 | 2026-12-21 | Removed message bubbles everywhere: teammate, agent and own messages are flat text (own messages stay right-aligned with avatar on right); tool output no longer uses an enclosing card; `/agent` exchange card remains. Version 0.17.3. |
| 1.85 | 2026-12-21 | Message bubbles unified: teammates and agent replies now get neutral rounded bubbles on the left, matching your own right-aligned tinted bubble; tool and `/agent` cards keep their own frames without a double bubble. Version 0.17.2. |
| 1.84 | 2026-12-21 | Removed the sidebar brand/wordmark row (`.side-brand-row`); the sidebar starts directly with the Search and New group actions. Version 0.17.1. |
| 1.83 | 2026-12-21 | Own human messages in rooms now align to the right (avatar on the right, soft tinted rounded bubble, right-aligned header); agent messages remain left-aligned as a separate voice. Version 0.17.0. |
| 1.82 | 2026-12-21 | Removed the duplicate signed-in user button from the sidebar footer (the rail avatar opens Settings/Profile); the sidebar footer now only shows the mobile Agents & tools / Settings quick actions. Version 0.16.3. |
| 1.81 | 2026-12-21 | Composer focus state polished: replaced the heavy 4 px glow with a thin 1px accent highlight around the composer box. Version 0.16.2. |
| 1.80 | 2026-12-21 | Redesigned the Settings modal into a cleaner section-card layout: wider 760 px dialog, original three compact text tabs (Profile / Agent / Preferences), fixed avatar editor (no oversized URL field), Basic info, Danger zone, separate Agent Connection/Behavior cards, Appearance / Notifications / Account cards, immediate language/density/reduce-motion/notification preferences, and responsive mobile sheet spacing. Version 0.16.1. |
| 1.79 | 2026-12-21 | Replaced the web UI with the merged Weave-style design: dark rail + grouped conversation sidebar + chat + context panel, new tokens/fonts (`web/assets/fonts/`), search modal (Ctrl+K), notifications popover, new-group/agents-tools/group-settings/search/profile/tool-editor modals, tabbed Settings (Profile/Agent/Preferences), context panel with group/contact details and actions, redesigned composer with mentions/Stop/`/agent`, message cards and Agent-style tool cards, sanitised Markdown, restyled sign-in page and tools guide; preserved all existing product features and read/scroll/i18n/notification semantics. Updated UI smoke test and docs. Version 0.16.0. |
| 1.78 | 2026-12-17 | Architecture refactor to strict three-role separation: **relay** now only stores users/rooms/messages and switches messages/events between client nodes (removed server OpenCode/tools/trigger/job runtime; added internal `/api/runtime/config`, `/api/runtime/messages`, `/api/runtime/events`; runtime WS role excluded from UI presence); **client node** owns persistent per-user agent/tool runtime (`client/runtime.py`, `client/runtime_router.py`, `client/tools.py`, `client/opencode.py`) including trigger planning, OpenCode calls, local tool execution, fan-in, streaming/cancel/retry, captured sessions in `CLIENT_DATA_DIR`, and serves local browser endpoints `/api/agent/*`, `/api/tools/:id/test`, `/api/opencode/*`; **web** is presentation-only (removed `agent.js`/AgentRuntime/job handling, calls same-origin client endpoints, keeps streaming/typing/stop/failure presentation). Shared mention helpers moved to `shared/messaging.py`. Version 0.15.0. |
| 1.77 | 2026-12-17 | Tool-group agent prompts now explicitly tell the agent to batch multiple different tools into one message (one call line per tool); the relay runs them concurrently and waits for all of them before delivering one combined tool-result prompt. Tool-result and normal/triage prompts also explain this batching rule; single-tool rooms keep one instruction per message. Version 0.14.19. |
| 1.76 | 2026-12-17 | Multi-tool messages now fan out and fan in: per-tool call-line command extraction for human multi-tool messages, all mentioned tools run concurrently, and agent callbacks are coalesced per trigger message — one `tool-result` job with all tool outputs in the prompt after the last sibling tool finishes, so the agent answers once with a combined result. Human-triggered multi-tool messages still never wake the agent. Version 0.14.18. |
| 1.75 | 2026-12-17 | Added manual Stop/interrupt for a running agent reply: `POST /api/agent/cancel` cancels the active invocation for the signed-in user in a room (cancels waiting/streaming task, best-effort OpenCode session abort, suppresses final post), broadcasts `agent:cancelled`, and the composer tip shows a Stop button while your own agent is replying. Client clears preview/typing/pending-ask immediately; next turns work normally. Version 0.14.17. |
| 1.74 | 2026-12-17 | Tool groups now wake the owner's agent for tool replies just like one-to-one tool conversations: the creator is an implicit dispatch participant for any tool-only room, so tool replies to agent call lines become `tool-result` jobs while replies to human messages stay human-only. Prompts include explicit Tool group room rules (one instruction per tool per message, replies wake the agent, no-`@` final answer ends the loop). Version 0.14.16. |
| 1.73 | 2026-12-17 | Agent prompts now explicitly explain one-to-one tool-room rules: send at most one `@tool` instruction per message on its own line, wait for the tool reply before sending the next (multiple call lines in one message only execute the first), and end with a no-`@` final answer when complete. Applied to normal, triage, and tool-result prompts. Version 0.14.15. |
| 1.72 | 2026-12-17 | Tool message cards also stretch to the full chat-room width: removed the separate 720px cap on `.bubble.tool-bubble` (width 100%); UI test verifies tool bubble width tracks the room. Version 0.14.14. |
| 1.71 | 2026-12-17 | Message bubbles can now stretch to the full chat-room width: removed the 74% / 680px max-width cap on `.msg-main`, let it fill the row beside the avatar, and capped bubbles at 100%; reply-quote width follows the new available width. Version 0.14.13. |
| 1.70 | 2026-12-16 | Fix PostgreSQL ID gaps: `pg_tool.py` was re-running its seed `INSERT ... ON CONFLICT DO NOTHING` on every tool invocation, so each call consumed serial sequence values without inserting rows (projects advanced 4 per call → +9 per agent insert/query cycle). `ensure_seed` now checks whether the four demo tables exist and skips seeding when present; demo sequences were reset to their current max IDs. Version 0.14.11. |
| 1.69 | 2026-12-16 | Raised the default hop limit `MAX_HOPS` from 5 to 300 (still overridable with `ALLCHAT_MAX_HOPS`). Version 0.14.10. |
| 1.68 | 2026-12-16 | Fix agent stopping after one tool reply: the `tool-result` prompt now tells the agent it may call the tool again with a new command on its own line until the task is complete, and only end with a final reply containing no `@` tool call when done. Also preserves a `/agent` question as the original request when the tool result has no parent human message. Version 0.14.9. |
| 1.67 | 2026-12-16 | Single-tool one-to-one loop: human messages still auto-run the tool with no agent wake-up, while agent messages require an explicit `@tool` call line; tool replies addressed to an agent message wake the owner's agent as `tool-result`, and an agent reply without `@` ends the loop (no tool job, no agent job). Shared/multi-tool rooms unchanged. Version 0.14.8. |
| 1.66 | 2026-12-16 | Added Clear history: the room drawer has a Clear history button with confirmation for every conversation type, `DELETE /api/rooms/:id/messages` clears stored messages for effective members (keeping the room), resets per-room agent sessions, and broadcasts `room:cleared` so open clients clear messages/unread instantly. Version 0.14.7. |
| 1.65 | 2026-12-16 | Added the bundled `tools/pg_tool.py` PostgreSQL demo tool: `tables`, `describe <table>`, SQL queries and demo INSERT/UPDATE/DELETE via `psql` against the local `allchat_demo` database (tables `projects`, `deployments`, `team_members`, `incidents`, auto-seeded on first use; destructive/admin SQL blocked). Created the `@pg` tool participant for the workspace owner and added it to the private My tools room. Version 0.14.6. |
| 1.64 | 2026-12-16 | In a one-to-one conversation containing a single tool, messages are automatically routed to that tool without needing an `@mention`; the message text becomes the command. Shared rooms and multi-tool rooms still require an explicit mention. Version 0.14.5. |
| 1.63 | 2026-12-16 | On another person's right-window profile, the Agent attachment section now lists only Enable this agent, Reply trigger, Model, and Agent ID; connection URL/username/password status, working directory, and cached sessions stay visible only on your own profile. Version 0.14.4. |
| 1.62 | 2026-12-16 | Profile cards now show all available details: people include presence, description, created/ID and full agent settings; tools include owner, mode/language, working directory, timeout, script path, command template, stored code and created/ID; groups include type, topic, creator, member details, created/ID. Start conversation on a tool now opens or creates a private conversation with only that single target tool instead of reusing a multi-tool shelf. Version 0.14.3. |
| 1.61 | 2026-12-16 | Removed the right-click context-menu popup from Contacts (people, tools, groups): right-clicking is suppressed and left-click opens the right-window profile; self-chat is reached through Start conversation on your own profile, and creator group deletion stays in the room drawer. Version 0.14.2. |
| 1.60 | 2026-12-16 | The right-window contact profile now has an **Edit** button for your own user profile and for your tools (opening the existing profile/tool editor and refreshing the profile pane after save); other people's profiles remain read-only. Version 0.14.1. |
| 1.59 | 2026-12-16 | Contact list details: clicking a person, tool, or group in Contacts now shows a profile card in the right window (avatar/name/handle, role, description, tool command/private note, or group topic + members) with a **Start conversation** button instead of opening a DM/editor/room immediately. Start conversation opens/reuses the DM or self-chat, opens the group room, or opens/creates the private tool-only room for a tool. Clicking yourself still unfolds your own tools; opening a room closes the profile pane. |
| 1.58 | 2026-12-15 | Tools are private to their creator: `User.ownerId` is set on creation (legacy tools migrate to the creator of the room they appeared in), `/api/users` + bootstrap only expose people and the caller's own tools, and edit/test/delete/mention/room-add/execution all enforce ownership. Contacts no longer has a top-level Tools section; your own tools live in a lower-level list unfolded by clicking yourself. Group membership is now exclusive between people, tools, and groups (no human+tool or tool+group mixing): a `My tools` room is private to its creator, who can still create it for themselves and keep sessions with their tools. New/edit-room dialogs support People / My tools / Groups only. Seed data updated with Alice's private tool shelf. Version 0.13.0. |
| 1.57 | 2026-12-15 | Fix live updates in rooms reached through effective membership (groups-only and tool-only rooms): the web client's event filter now uses the same direct-member/creator/child-group recursion as the relay, so sending a message and incoming subgroup/group replies render immediately instead of only appearing after a reload. Also fixes agent invocation membership for effective members. |
| 1.56 | 2026-12-15 | Nested groups: group membership is exclusive — a group holds either people/tools or only groups (never mixed), DMs hold only people, and groups-only groups keep at least one group. Each group gets a unique slug `handle` and groups can be `@mentioned`. Effective membership (direct member, creator, or child-group member) governs room access, broadcasts, list responses and which parent messages forward. Only a member of a subgroup may add it (403 otherwise), cycles are rejected, and the creator can remove members. Parent messages forward to subgroups the author belongs to, or only to @mentioned member groups; copies keep the original author downstream and trigger subgroup agents/tools, while answers/replies return to the parent authored by the subgroup (`kind: "group"`, `authorId` = subgroup id) with mapped `parentId`; only the final parent copy carries `meta.forwardedAnswer: true` and the visible `forwarded` badge. Forwarded copies are never re-forwarded; non-members' messages and standalone subgroup messages are not forwarded. New-conversation/edit-group dialogs choose people/tools vs groups-only, mention autocomplete includes member groups, and the drawer renders group rows. Version 0.12.0. |
| 1.55 | 2026-12-15 | Tool creation/editing now has an explicit **Mode**: *Write code* (Language + code editor with starter template) or *Command template*. Only the fields for the selected mode are shown, removing the confusing code-plus-command pair. `tool.mode` is stored (`code` or `command`); switching modes keeps saved code, code mode auto-generates `python3`/`bash <path>`, command mode runs the given template. API and TOOLS.md / web guide updated. Version 0.11.2. |
| 1.54 | 2026-12-15 | Write custom tools directly in the UI: the Create a tool and tool editor dialogs now have Language (Python/Bash), a Code editor with a starter template, and a Starter template button. The relay stores `tool.language`/`tool.code`, writes the script under `data/tools/<id>.py|.sh`, auto-generates the `python3`/`bash` command when the command template is omitted, updates/moves it on edits, and removes it when the tool is deleted. Command template remains for existing scripts. Version 0.11.1. |
| 1.53 | 2026-12-15 | Full tool creation dialog: Contacts now offers **+ Create tool**, and the dialog creates the tool with handle, name, role/description, command template, working directory and timeout in one go (plus the guide link). The tool editor remains for later edits and the test runner. Updated TOOLS.md / the web guide. Version 0.10.16. |
| 1.52 | 2026-12-15 | Added an in-app web version of the custom tool guide (`/tools.html`, served by the client node): styled article with sticky table of contents, copy buttons on code blocks, and links to the built-in tool sources. The + Tool dialog and tool editor link to it. Version 0.10.15. |
| 1.51 | 2026-12-15 | Added [`TOOLS.md`](./TOOLS.md), a guide for adding custom tools: creating them in the UI or API, invocation rules (mentions, env vars, `{placeholders}`), writing the script, limits, concurrency and security. Linked from README and FR-6. |
| 1.50 | 2026-12-15 | Verified concurrent tool invocations: the same tool used from several rooms/users at once runs in separate processes with isolated env and outputs; CI state uses an `flock` lock + atomic replace so parallel builds no longer lose records, and the files tool writes atomically. Added a relay concurrency test (two rooms, same tool) plus CI/files concurrency tests. Version 0.10.14. |
| 1.49 | 2026-12-14 | Left-clicking a user's avatar now opens their profile: message avatars (own profile editor or read-only card for others), contact-list avatars (without opening the DM), and room-drawer member avatars/names (member rows keep their DM button). Version 0.10.13. |
| 1.48 | 2026-12-14 | The `TOOL` badge is neutral: grey text, transparent background and a hairline border instead of the warm yellow tint. Version 0.10.12. |
| 1.47 | 2026-12-14 | Group editing dialog: the room drawer has an **Edit group** button that opens a compact modal to change the group name, topic and members via a styled checklist (custom checkboxes, selected-row tint, selected count, locked-member hints). The creator can uncheck/remove members (their own row is locked); non-creators can add members and edit fields but existing members are locked. The relay rejects removals by non-creators (403), refuses removing the creator, clears the removed member's per-room agent session/read marker and sends them `room:removed`; the group must keep at least two members. Version 0.10.11. |
| 1.46 | 2026-12-14 | IME fix: pressing Enter to confirm a Chinese/Japanese candidate no longer sends the message (or picks a mention). The composer ignores keydowns while `compositionstart`…`compositionend` is active, when `isComposing`/keyCode 229 is set, and for 80 ms after composition ends (Safari). Version 0.10.8. |
| 1.45 | 2026-12-14 | Own message bubbles use the deeper blue `#b9d6ff` (border `#9ec3fb`, agent gradient from `#d9ebff`); message bubble text is 13.5 px with line-height 1.55. Everything else stays as before. Version 0.10.7. |
| 1.42 | 2026-12-13 | Added the confined filesystem tool (`tools/files_tool.py`). Configure a tool user with `command: python3 tools/files_tool.py` and `cwd: /allowed/dir`; add it to a room and the agent can `ls`, `read`, `write`, `append`, `mkdir`, `rm`, `mv`, `cp`, `grep` and `stat` inside that directory. The tool runs on the relay host, so the agent process can stay isolated (container/other user) and see only the tool replies. Paths are confined to `cwd` (no absolute/`..`/escaping-symlink access), reads/writes cap at 256 KB. Version 0.10.0. |
| 1.41 | 2026-12-13 | Polished the group-triage waiting zone: a transparent row (no card background) with a sparkle label (*Agents deciding*) and compact name-only pill chips (*waiting* / *thinking* with animated dots), a short fade-in, and wrapping on narrow screens. Version 0.9.5. |
| 1.40 | 2026-12-13 | Stop accidental tool execution from agent prose. An agent's tool call now has to start its own line (a leading markdown list marker is allowed); a tool mentioned mid-sentence, such as "the same one @ci reports on", no longer runs with the whole sentence as its command. Human messages can still mention a tool anywhere. The prompt also tells agents to use `@tool` in backticks when discussing a tool. Version 0.9.2. |
| 1.39 | 2026-12-13 | The presence dot on the avatar's bottom-right corner is no longer clipped by the avatar tile; the photo and gloss keep their rounded corners individually. Version 0.9.1. |
| 1.38 | 2026-12-13 | Real photo avatars: the profile editor can upload an image (PNG/JPEG/WebP/GIF, max 2 MB) or point at an http(s) image URL; the emoji remains the fallback. Uploads are stored under `data/avatars/`, magic-byte validated, served by `GET /api/avatars/:name` behind the session, and deleted when replaced or when the account is removed. `POST /api/avatars` accepts a raw body. Version 0.9.0. |
| 1.37 | 2026-12-13 | Own messages no longer show a "You" / 你 label above the bubble (WeChat-style); your display name is used instead when your message appears inside a quote. Version 0.8.14. |
| 1.36 | 2026-12-13 | Avatar presence is live-only: an offline person no longer stays green because their stored profile `status` was set to `online` at registration. The Contacts pane and drawer re-render on every `presence`/`hello` event, so the dot flips to grey as soon as the last tab disconnects. Version 0.8.13. |
| 1.35 | 2026-12-13 | The quoted original is capped to 70% of the maximum message-bubble width (independent of the current reply width, so short replies keep a readable quote); agent (`via agent`) replies now show the same quote as human replies. Version 0.8.11. |
| 1.34 | 2026-12-13 | The quoted original is now a separate box below the reply bubble (not inside it), matching WeChat's layout. Version 0.8.7. |
| 1.33 | 2026-12-13 | The quoted original in a reply sits at the bottom of the reply bubble (below the new text), matching WeChat. Version 0.8.6. |
| 1.32 | 2026-12-12 | Reply and locale polish. A human reply now carries a WeChat-style quote of the original message inside the bubble (clickable to jump back). Starting your own agent from a message jumps the chat to the bottom and follows the answer. Switching language rebuilds the cached message rows, so `via agent` / `You` no longer stay in the previous language. A self-chat is labelled with your own display name instead of `You`. Version 0.8.5. |
| 1.31 | 2026-12-12 | Hop limits are per agent owner and per human round. `message.hops` counts only agent replies (keyed by the owner), so another person's agent never consumes your budget; tools have no hop budget and can run without limit. A human message resets both `hops` and `responders`, so stepping into a thread wakes the agents again. The old global depth block (and its "chain stopped" toast for normal replies) is gone; only an agent that exceeds its owner's `MAX_HOPS` is skipped. Default `MAX_HOPS` raised to 5. Version 0.8.4. |
| 1.30 | 2026-12-12 | Group triage has its own **waiting zone** above the composer: chips with the online agents that are deciding whether an unaddressed group message needs an answer (*queued* → *considering…*), cleared as each agent replies or stays silent. Only agents with a live WebSocket are dispatched, so nobody waits on an offline owner; a chip expires after 45 s if the runtime never picks it up. `triage:start` / `triage:done` are new room-scoped events and `agent:typing` carries `triage: true`. The `all` trigger was removed (the agent always decides); legacy `all` accounts behave as `mention`. Version 0.8.3. |
| 1.29 | 2026-12-12 | Agent replies can no longer vanish: an empty agent turn is always a no-op (`suppressed: true`, parent echoed) even when an old client omits `meta.viaAgent`; the client ignores malformed/empty invoke results and never POSTs a blank body; a failed reply POST is retried once (idempotent `clientId`) and, if it still fails, the generated answer is kept in an inline card with **Post reply** so it can be delivered without re-running the agent. `NO_REPLY` triage detection now accepts decorated forms (`**NO_REPLY**`, `No_Reply.`, `NO REPLY`). Version bumped to 0.8.2 to bust the cached `app.js`/`styles.css`. |
| 1.0 | 2026-12-08 | Initial implemented specification: participants, rooms, mention routing, OpenCode agents, server-side tools, WeChat UI, persistence, tests. |
| 1.1 | 2026-12-09 | Tools surfaced as users everywhere: unified Participants manager (All/People/Tool users) accessible from the sidebar, tool users listed in the identity panel and room info, badges and tool-specific edit/test actions. |
| 1.2 | 2026-12-09 | Participant browsing moved into a WeChat-style sidebar: Chats/Contacts tabs, Contacts lists people and tool users in the side panel, unread badge on the tab bar, contacts search and add/edit actions. |
| 1.3 | 2026-12-09 | Removed the redundant people icon from the sidebar brand; the Contacts tab is the single participant entry point. |
| 1.4 | 2026-12-09 | Renamed the tool badge and section label from "TOOL USER" to "TOOL". |
| 1.5 | 2026-12-11 | Split architecture: the relay now only switches messages, and a client node serves the web UI from the user's own host while proxying `/api/*` and tunnelling `/ws` to the relay. Added `deploy/install-server.sh` and `deploy/install-client.sh` (systemd units, `--dry-run`, `--uninstall`, `--purge`), `DEPLOY.md`, and JSON 404s for unknown `/api` routes. Version 0.2.0. |
| 1.23 | 2026-12-12 | Avatar tiles are uniformly white in the chat, rail, lists and profile editor. The per-user colour tint was removed (the purple seen in a DM was the other participant's stored colour; the profile showed your own); without a colour picker the stored colour is no longer rendered. |
| 1.22 | 2026-12-12 | Profile editor: the modal is narrower (520 px) with a single-column form; the avatar emoji tile sits at the very top-left of the modal header; the colour swatches were removed and saving omits `color`, so the relay keeps the existing value. |
| 1.28 | 2026-12-12 | Agent reply robustness: empty agent outputs are suppressed (no more `Message text is required` toast or vanishing preview), and an agent reply no longer wakes the parent author's agent even when it @mentions them, stopping DM/group ping-pong. The prompt discourages social @mentions. The relay also tolerates an empty agent POST from older clients by echoing the parent (`suppressed: true`) instead of storing a blank message or returning "Message text is required". |
| 1.27 | 2026-12-12 | Group triage: a group message with no @mention is delivered to every enabled agent that has an OpenCode URL; the agent decides whether to answer and may return `NO_REPLY`, which the relay drops silently. Triage does not stream a partial draft (so a speculative answer never appears then vanishes); only the final answer is posted. The mention trigger now reads "Mentions + group triage"; failures from triage do not leave inline cards. Agents still run in their owner's browser. |
| 1.26 | 2026-12-12 | Groups are listed in Contacts under a Groups section and can be deleted by their creator from the right-click menu or the room drawer (`DELETE /api/rooms/:id`). Deletion removes the room, its messages, agent sessions and read markers, and broadcasts `room:removed` to the members. Also fixes `confirmDialog`: the confirm button now resolves `true` before closing (previously closing fired `onClose`, so every confirmation resolved `false`). |
| 1.25 | 2026-12-12 | Room-scoped WebSocket fan-out: a DM message reaches only its two members, a group message reaches every member of that group, and room updates, typing and agent deltas follow the same audience; the client ignores events for rooms it does not belong to. Fixes a DM leaking into another account's tab. |
| 1.24 | 2026-12-12 | Registration now joins only the shared general room when one exists; other group rooms are invitation-only and no general room is created implicitly. Removed the demo `allchat-dev` / `release-room` groups from this workspace (they were rooms, not users). |
| 1.21 | 2026-12-12 | Workspace cleanup: removed the remaining demo account (New Bie) and the default `team` room from this workspace. Registration no longer creates an implicit general room. The horizontal three-dot conversation config moved to the right side of the chat header. |
| 1.20 | 2026-12-12 | Conversation UI cleanup: a 1:1 DM is displayed with the other participant's name (the stored "A & B" name is only a fallback); the chat header replaced the separate members/info buttons with one three-dot conversation config (opens the room drawer). The seeded demo people were removed from this workspace (tools kept). |
| 1.19 | 2026-12-12 | Settings cleanup: the app icon now sits at the top-left of the Settings card; the user identity row and the Edit my profile button were removed (the rail avatar opens your profile). Settings keeps language, notifications, sign out and the app info. |
| 1.18 | 2026-12-12 | Sidebar restructure: the brand bar, bottom Chats/Contacts tabs and bottom identity bar were replaced by a 56 px left rail (avatar → profile, Conversations, Contacts, New conversation, Settings at the bottom). Both search boxes were removed. Settings now carries the app info (AllChat, tagline, version). Contacts: clicking a person opens the DM (your own row opens the self-chat); the per-row action buttons were removed; right-click offers a single `View profile` item (your own profile/tool editor, or a read-only card for another person). Human profiles remain self-editable only. |
| 1.17 | 2026-12-12 | Refined theme with a light WeChat nod: restrained, GitHub-adjacent chrome (white surfaces, grey chrome, hairline borders, one blue accent, thin tab indicators) but WeChat-style bubbles — white for others, green (`#95ec69`) for self (including your own agent's replies) on a light grey canvas. Emoji avatars are back (soft 16 % colour tint, monogram fallback) with the avatar picker restored in registration and the participant editor. Also restyled the notification prompt, agent/tool labels, scrollbars, sign-in card, favicon and icon, removed the redundant blue `live` pill from the chat header (avatar dots carry presence), reduced the composer to a single textarea (no fixed `@` button, no "To: everyone" hint and no Send button — Enter sends), and moved the language switch out of the sidebar brand row into the account settings (English / 中文 picker), moved the agent sparkle action onto teammates' messages (ask your agent to answer them) instead of your own, and added the `/agent <question>` composer command (asks your own agent directly without posting a message, so nothing is dispatched to other agents; the answer is one card with the question and answer in separate sections), agent answers now stream token-by-token from OpenCode's `/api/event` bus (SSE) instead of appearing only when polling finds the finished message, a one-member self-chat (`You`) can be opened from your own Contacts row (your agent answers there like a DM, on the left like another participant, with the streaming preview on the same side so nothing jumps, without chaining on its own replies), and incoming agent replies use the same white bubble as people (the `via agent` chip distinguishes them), and room lists/message endpoints are now scoped to members so DMs and self-chats are not visible to outsiders (posting to a room you are not in returns `404`, not "Author is not in this room"); version 0.8.1. |
| 1.16 | 2026-12-12 | Removed the team-code model: registration no longer asks for a code, every account shares one workspace, and users/rooms/messages/presence/WebSocket events are no longer partitioned. Existing stores drop their `teamCode` fields on load; registration joins the shared `general` room. Version 0.8.0. |
| 1.14.16 | 2026-12-12 | Scroll following is tied to intent: replies are followed only while the user is waiting for an answer to a message they sent (scrolling away stops it), otherwise incoming messages never move the view. Unread counts decrement only when a message becomes visible on screen, one per bubble. Version 0.6.16. |
| 1.14.15 | 2026-12-12 | Incoming messages no longer scroll the view (previously a reader at the bottom was dragged to every new message, and a ResizeObserver re-pinned on layout): only sending, opening a room without history, or the “N new messages” pill moves it. Version 0.6.15. |
| 1.14.14 | 2026-12-12 | Re-entering a chat restores the exact reading position (capped at the read boundary) so unseen messages stay below the fold, and unread counts now decrement per message as the reader scrolls past them (and clear on reaching the bottom). Version 0.6.14. |
| 1.14.13 | 2026-12-12 | Entering a chat restores the last reading position instead of jumping to the bottom; messages that arrive below the fold stay unread and surface a floating “N new messages” pill, and the read marker advances only at the bottom. Sending still jumps to the newest message. Version 0.6.13. |
| 1.14.12 | 2026-12-12 | The message list now appends new messages instead of calling `replaceChildren` on every render (one node added per send, no flash), typing/failure rows are the only transient nodes, rooms always open at the newest message, and browser scroll restoration is disabled. Version 0.6.12. |
| 1.14.11 | 2026-12-12 | Unread counts are now server-side: `POST /api/rooms/:id/read` stores a per-user read timestamp, bootstrap/list rooms return `unread` and `unreadAgent`, and the client advances the marker on open/focus/new message. A refresh no longer loses the badges; read markers are clamped to the relay clock. Version 0.6.11. |
| 1.14.10 | 2026-12-12 | The message log no longer animates: `scroll-behavior: smooth` made every programmatic scroll animate; it is now `auto`, so sending reveals the newest message immediately. Version 0.6.10. |
| 1.14.9 | 2026-12-12 | Chat log follows the newest message like WeChat: an explicit pinned state, scroll-on-send even when scrolled up, a second scroll after paint, and a ResizeObserver that keeps it pinned while content grows. Version 0.6.9. |
| 1.14.8 | 2026-12-12 | Fix inflated unread counts: the counter ran outside the message dedupe and counted the local POST echo plus the WebSocket echo plus any tool reply. Only genuinely new messages from other authors now increment, so one sent message adds zero. Version 0.6.8. |
| 1.14.7 | 2026-12-12 | Unread badge restyled to a neutral grey pill; agent replies are marked with a sparkle glyph inside the badge (and a tooltip) instead of a different colour. Version 0.6.7. |
| 1.14.6 | 2026-12-12 | Unread pills now distinguish agent replies from human messages: violet with a soft ring when the unread backlog contains an agent message, green otherwise, with a descriptive tooltip. Version 0.6.6. |
| 1.14.5 | 2026-12-12 | The account menu now reports notification diagnostics — browser permission, secure-context state, and either the last time a notification was sent or why the last message was skipped (`own-message`, `active-room`, `permission:default`, …). Version 0.6.5. |
| 1.14.4 | 2026-12-12 | Notification onboarding: a dismissible banner under the header offers *Enable* while permission is `default`, because Chrome never notifies without a recorded grant (the seed profile had zero notification permissions). Version 0.6.4. |
| 1.14.3 | 2026-12-12 | Notification diagnostics: the account menu gained *Send test* (checks the OS path independently of message flow) and sending a message now offers permission once, from a user gesture. Docs list the exact reasons a notification may not appear. Version 0.6.3. |
| 1.14.2 | 2026-12-12 | `deploy/tls.sh` generates a local CA plus a server certificate and trusts the CA in the system store and Chromium's NSS databases, so the self-signed “not private” warning goes away on LAN HTTPS (needed for notifications). Docs cover the trust step and how to undo it. Version 0.6.2. |
| 1.14.1 | 2026-12-12 | Dual-port TLS: `--tls-port` serves HTTPS there while the plain HTTP port 308-redirects to it, fixing `ERR_EMPTY_RESPONSE` when an old `http://` URL hits the TLS socket. Bind failures now name the port. Version 0.6.1. |
| 1.14 | 2026-12-12 | Client node can serve HTTPS (`--tls-cert/--tls-key`), which is required for desktop notifications because Chrome exposes the Notification API only in secure contexts. The account menu now reports "Needs HTTPS (or localhost)" instead of offering a switch that cannot work. Version 0.6.0. |
| 1.13.1 | 2026-12-12 | Fix a false "could not post the agent reply" toast: the success path referenced an undefined variable after the message had already been posted, and the whole block was wrapped in the posting try/catch. Bookkeeping now runs outside it, with a browser test that fakes a successful `/api/agent/invoke` and asserts the reply lands without a failure. Version 0.5.1. |
| 1.13 | 2026-12-12 | New-message notifications: opt-in desktop notifications (Web Notifications API) for other rooms or a hidden tab, with a per-room `tag`, click-to-open, and a switch in the account menu that requests permission. Registering now joins the new member to every group room of the team (DMs stay private) and announces those rooms to existing clients. Version 0.5.0. |
| 1.12 | 2026-12-12 | UI pass: agent jobs are delivered only to their owner and the runtime only answers its own jobs (`all` mode collapsed into `mine`); agent failures render as an inline card with the reason and Retry instead of a transient toast; header shows a team chip and connection pill; the manual re-run action only appears on your own messages; static assets are served `no-cache` with versioned entry points. Version 0.4.1. |
| 1.11 | 2026-12-12 | Accounts and teams: sign-in / sign-up page (`web/login.html`), scrypt password hashing, server-side sessions in an `HttpOnly` cookie, open registration with a team code, and strict team scoping for users, rooms, messages, tools, presence and WebSocket events. The author of a message and the agent owner now come from the session (body `authorId`/`userId` are ignored); identity switching is removed. New endpoints `/api/auth/{session,register,login,logout,me}`. Version 0.4.0. |
| 1.10 | 2026-12-12 | Web UI internationalisation: `web/js/i18n.js` with English and Simplified Chinese dictionaries (200 keys), a language switch in the brand row, `data-i18n*` annotation for static markup, locale-aware dates via `Intl`, and `code`/`params` on localisable server toasts. The browser smoke test checks dictionary parity and both directions of the switch. Version 0.3.0. |
| 1.9 | 2026-12-12 | Split the Python code into role-shaped top-level packages: `server/` (relay app, store, seed, router, tools, OpenCode client), `client/` (client node) and `shared/` (config, util, version). Entry points are now `python -m server` and `python -m client`; installers, systemd units, the `.deb`, its wrappers, `deploy/dev.sh` and the smoke tests follow. The package stamps the tag version into `shared/__init__.py`. Version 0.2.1. |
| 1.8 | 2026-12-12 | Packaging and CI: `deploy/package.sh` builds a source tarball and a Debian package (systemd units, `/usr/bin` wrappers, `/etc/default` config, `postinst`/`prerm`/`postrm`, depends on distro Python packages). `.github/workflows/release.yml` runs tests, builds both artifacts, installs the `.deb` to smoke-test it, and publishes a GitHub release on every `v*` tag. Version 0.2.0. |
| 1.7 | 2026-12-12 | The relay no longer serves the web UI (every non-API path returns `404` `relay-only`); it is now infrastructure only. Optional `ALLCHAT_CLIENT_TOKEN` makes the relay require `x-allchat-client` on API and WebSocket requests, which the client node presents, so a browser cannot talk to the relay directly. Removed single-process mode in favour of `npm run dev` (relay + client), added `--token` to both installers and `deploy/dev.sh`, and updated the UI smoke test to open the client node. Version 0.2.0. |
| 1.6 | 2026-12-11 | Both roles rewritten in Python: FastAPI relay (`server/app.py`) with the same REST/WS contract, and a FastAPI client node (`allchat/client_node.py`). Demo tools ported to Python. Installers now build a venv and start `python -m allchat`, systemd units updated, Node server and its `.mjs` tests removed, test suite replaced with `unittest` (router, tools, relay, client node, installers). Version 0.2.0. |

# Writing your own tool

A **tool** is a participant like a person or an agent, but instead of a browser
or an LLM it runs a command on the **client-node host** when it is `@mentioned`.
The relay stores the tool config/messages and switches replies; the client runtime
executes the tool locally.

```text
You: @wordcount the quick brown fox
Tool: 4 words, 19 characters
```

This guide explains how to add one, how the client runtime invokes it, and what
the script needs to read and return.

---

## 1. Quick start

### Create the tool in the UI

1. Open **Contacts** in the left rail and click **+ Create tool**.
2. Fill in the whole tool in one dialog:
   - **Handle** — lowercase, 2–32 chars (`wordcount`)
   - **Display name** — shown in messages (`Word count`)
   - **Role / description** — the description is included in the agent prompt,
     so write how to call the tool (e.g. “Count words in the rest of the line”)
   - **Mode** — choose how the tool is defined (only the fields for that mode are shown):
     - **Write code** (default): write the tool directly in the dark code editor.
       Pick **Language** (Python or Bash); the editor starts with a starter
       template (**Starter template** resets it). The relay stores the code in the
       tool config; the client runtime materializes it under
       `CLIENT_DATA_DIR/tools/<tool-id>.py|.sh` and runs it with `python3` or `bash`
       automatically — no command template is needed.
     - **Command template**: run an existing script or a custom shell command,
       e.g. `python3 /home/me/tools/wordcount.py`. Supports `{command}` and the
       other placeholders below.
   - **Working directory** (`cwd`) — the process starts there; relative paths in
     a command template resolve from this directory (defaults to the project root)
   - **Timeout** — 1–120 seconds (default 20 s)
   - there is also a **How to write a custom tool →** link to this guide.
3. After creating it, click the tool’s avatar/name (or right-click → **View profile**)
   to open the tool editor, change any field, and use the **Test runner** to run a
   sample message without posting it to a room.
4. Add the tool to a group:
   - while creating a room, tick the tool in the member checklist, or
   - open the group’s **Edit group** dialog and tick it.

### Create the tool through the API

```http
POST /api/users
Cookie: allchat_session=…
Content-Type: application/json

{
  "kind": "tool",
  "handle": "wordcount",
  "displayName": "Word count",
  "role": "Tool",
  "description": "Count words. Usage: @wordcount <text>",
  "avatar": { "emoji": "🔢" },
  "tool": {
    "mode": "command",
    "command": "python3 /home/me/tools/wordcount.py",
    "cwd": "/home/me",
    "timeoutMs": 20000,
    "description": "Count words in the text after the mention."
  }
}
```

For an inline script use `"mode": "code"` with `language` (`python` or `bash`)
and `code`; the client runtime writes the script under `CLIENT_DATA_DIR/tools/` and
runs it with `python3` / `bash` automatically:

```json
{
  "kind": "tool",
  "handle": "echo",
  "displayName": "Echo",
  "tool": {
    "mode": "code",
    "language": "python",
    "code": "import os\nprint(os.environ.get('ALLCHAT_COMMAND', ''))"
  }
}
```

`mode` is `code` or `command`. If omitted, it defaults to `code` when `code`
is present, otherwise `command`. Switching modes in the editor keeps the saved
code, so you can move between an inline script and a custom command without
losing it.

Edit it later with `PATCH /api/users/:id` (same `tool` object) and run a dry
test with `POST /api/tools/:id/test`:

```json
{ "text": "@wordcount hello world" }
```

The test endpoint returns:

```json
{
  "result": { "exitCode": 0, "durationMs": 42, "stdout": "2 words", "stderr": "", "timedOut": false },
  "output": "2 words"
}
```

---

## 2. How the client runtime invokes a tool

When a message mentions `@wordcount`, the owner's client-node runtime (trigger
planning applies; the relay only switches the message):

1. Strips the mention to get the **command text**:
   - human message: the whole message minus mentions
   - agent message: only the call line (the line that starts with `@wordcount`)
2. Runs the **command template** through `/bin/bash -c`, with:
   - `cwd` = the tool’s working directory (or the project root)
   - `stdin` = `/dev/null`
   - a fresh copy of the environment + the `ALLCHAT_*` variables below
   - a new process group, killed if the timeout expires
3. Captures `stdout` and `stderr` (ANSI codes stripped, each truncated to 16 KB)
4. Posts the output back through the relay as a `tool` message with
   `meta.tool = { command, exitCode, durationMs, timedOut, truncated }`
5. If the tool was replying to an **agent’s** message, the client runtime plans a
   combined `tool-result` turn (fan-in waits for sibling tools) so the agent can read
   the output and finish its answer.

### Environment variables

Every invocation receives these variables:

| Variable | Meaning |
|---|---|
| `ALLCHAT_COMMAND` | The command text (mentions removed) |
| `ALLCHAT_MESSAGE` | The full original message, including mentions and newlines |
| `ALLCHAT_ROOM` | Room name |
| `ALLCHAT_ROOM_ID` | Room id |
| `ALLCHAT_FROM` | Sender’s handle (`alice`, `tester2`, …) |
| `ALLCHAT_FROM_ID` | Sender’s user id |

The tool’s own environment is inherited from the client-node process as well, so a
tool script can read `PATH`, `HOME`, etc. Do not put secrets in the client process’s
environment if you install untrusted tools.

### Template placeholders

The command template can also embed any of the six values directly:

| Placeholder | Example template |
|---|---|
| `{command}` | `python3 tools/echo.py {command}` |
| `{message}` | `python3 tools/save.py {message}` |
| `{room}`, `{roomId}`, `{from}`, `{fromId}` | `python3 tools/log.py {room} {from}` |

Values are shell-quoted by the relay before substitution. Most built-in tools
leave the template plain (`python3 tools/redis_tool.py`) and read
`ALLCHAT_COMMAND` themselves — that is simpler and avoids shell interpolation.

---

## 3. Writing the script

A tool is any executable program. Use the exit code to signal success
(`0`), failure (`1`) or a bad command (`2`). Put human-readable output on
`stdout`; the room renders it as Markdown.

### Python example

You can paste this straight into the Create tool dialog with **Mode: Write
code** and **Language: Python**, or save it as `/home/me/tools/wordcount.py`
and use **Mode: Command template** to point at it.

`/home/me/tools/wordcount.py`:

```python
#!/usr/bin/env python3
"""Count words in the text after the @wordcount mention."""

import os
import sys

raw = (os.environ.get("ALLCHAT_COMMAND") or "").strip()
if not raw or raw.lower() in ("help", "help?"):
    print("Usage: `@wordcount <text>` — counts words and characters.")
    raise SystemExit(0)

words = len(raw.split())
chars = len(raw)
print(f"**{words}** words, **{chars}** characters.")
```

Create the tool with command `python3 /home/me/tools/wordcount.py`.
Use an **absolute path** if you also set `cwd` to a directory that does not
contain the script.

### Shell example

```bash
#!/usr/bin/env bash
# stat.sh — report file metadata under the working directory
set -eu
path="${ALLCHAT_COMMAND:-.}"
ls -ld -- "$path"
```

Command template: `bash /home/me/tools/stat.sh`

### Using the full message

For multi-line input (for example a `write` tool), read
`ALLCHAT_MESSAGE` and drop the call line:

```python
message = os.environ.get("ALLCHAT_MESSAGE", "")
lines = message.splitlines()
body = "\n".join(lines[1:])  # everything after the @tool line
```

The built-in [`tools/files_tool.py`](./tools/files_tool.py) does this and also
unwraps a fenced code block.

---

## 4. Mention rules

- **Humans** may mention a tool anywhere in a message:
  `please @wordcount this sentence`.
- **Agents** must put the call on its own line:

  ```text
  Let me check that.

  @wordcount hello world
  ```

  An agent’s prose mention (“the same one `@ci` reports on”) does **not** run the
  tool; only a line starting with the handle (optionally after `-`, `*`, `>`)
  does. Use backticks to discuss a tool without calling it.
- Mentions inside inline code or fenced code blocks are ignored for everyone.
- Do not mention two tools in one human message: both receive the same stripped
  text. Send one tool per message, or have an agent put each call on its own
  line.

---

## 5. Limits and concurrency

| Limit | Value |
|---|---|
| Default timeout | 20 s (configurable 1–120 s) |
| Output limit | 16 KB per stream |
| Input size | message text capped at 20,000 characters |
| Working directory | tool’s `cwd`, or the project root |

Concurrent invocations of the same tool (even from several rooms) are separate
subprocesses with separate copies of the environment, so commands and outputs
never mix. A tool that keeps state in files must protect it itself:

- use an exclusive file lock around read-modify-write (see
  [`tools/ci_tool.py`](./tools/ci_tool.py), which uses `fcntl.flock`)
- write files atomically (`tmp` + `os.replace`, as
  [`tools/files_tool.py`](./tools/files_tool.py) does)

Do not rely on a module-level variable or a fixed temp file name: two calls
run at the same time.

---

## 6. Security

Tools run **on the client-node host as the client-node user**, with whatever filesystem and
network access that user has. There is no sandbox around the command template.

- Only add tools you trust; a tool runs on its creator's client-node host. Keep the
  client host isolated if needed.
- A tool receives the message text as `ALLCHAT_COMMAND`. Validate it against an
  allowlist (see the Redis tool) before using it in shell commands or SQL.
- Prefer a dedicated `cwd` for a filesystem tool and confine paths to it; the
  built-in `files_tool.py` refuses `..`, absolute paths and escaping symlinks.
- Do not log `ALLCHAT_MESSAGE` or environment contents to public places.

---

## 7. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `exit 127` | command not found or `cwd` does not exist; check the template and use an absolute script path |
| `Tool timed out after …` / exit `124` | increase `timeoutMs` or speed up the script |
| Output `(no output)` | the script printed nothing, or wrote to a file instead of stdout |
| Works in Test runner but not in chat | the tool is not a member of the room, or the handle is misspelled in the mention |
| `Tool requires…` / no tool call from an agent | the agent mentioned the tool in prose or inside code; put `@tool …` on its own line |
| Two simultaneous calls overwrite each other | add a file lock and atomic writes in the tool |

Useful built-in examples:

- [`tools/redis_tool.py`](./tools/redis_tool.py) — allowlisted commands via `redis-cli`
- [`tools/pg_tool.py`](./tools/pg_tool.py) — PostgreSQL demo queries (`tables`, `describe`, SQL) via `psql`
- [`tools/ci_tool.py`](./tools/ci_tool.py) — stateful mock CI with `flock` + atomic save
- [`tools/files_tool.py`](./tools/files_tool.py) — sandboxed file operations under `cwd`
- [`tools/ops_tool.py`](./tools/ops_tool.py) — read-only host checks

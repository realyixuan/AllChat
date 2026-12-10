import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSafeAgentUrl, truncate } from './util.mjs';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class OpencodeError extends Error {
  constructor(message, { status = 502, tag = null, body = null } = {}) {
    super(message);
    this.name = 'OpencodeError';
    this.status = status;
    this.tag = tag;
    this.body = body;
  }
}

function normalizeUrl(raw) {
  let url = String(raw || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
  try {
    const parsed = new URL(url);
    // A server bound to 0.0.0.0 is reached on loopback from the relay host.
    if (parsed.hostname === '0.0.0.0') parsed.hostname = '127.0.0.1';
    if (parsed.hostname === '::') parsed.hostname = '127.0.0.1';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return url;
  }
}

export function parseModelRef(value) {
  if (!value) return null;
  if (typeof value === 'object' && value.providerID && value.modelID) {
    return { providerID: value.providerID, id: value.modelID, ...(value.variant ? { variant: value.variant } : {}) };
  }
  const str = String(value).trim();
  if (!str) return null;
  const slash = str.indexOf('/');
  if (slash > 0) {
    return { providerID: str.slice(0, slash), id: str.slice(slash + 1) };
  }
  return { providerID: str, id: str };
}

/** Discover the local OpenCode service URL + Basic-auth password, when available. */
export async function detectLocalOpencode() {
  const envUrl = process.env.OPENCODE_URL;
  const envPassword = process.env.OPENCODE_PASSWORD;
  if (envUrl) {
    return {
      url: normalizeUrl(envUrl),
      username: process.env.OPENCODE_USERNAME || 'opencode',
      password: envPassword || '',
      source: 'env',
    };
  }

  let url = '';
  let source = '';
  try {
    const { stdout } = await execFileAsync('opencode', ['service', 'status'], { timeout: 5_000 });
    const match = stdout.match(/https?:\/\/[^\s]+/);
    if (match) {
      url = normalizeUrl(match[0]);
      source = 'service-status';
    }
  } catch {
    /* opencode CLI missing or no shared service */
  }

  let password = '';
  const configDirs = [
    process.env.XDG_CONFIG_HOME ? path.join(process.env.XDG_CONFIG_HOME, 'opencode') : null,
    path.join(os.homedir(), '.config', 'opencode'),
  ].filter(Boolean);
  for (const dir of configDirs) {
    try {
      const raw = await fs.readFile(path.join(dir, 'service.json'), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.password) password = String(parsed.password);
      if (!url && parsed.port) url = normalizeUrl(`http://127.0.0.1:${parsed.port}`);
      if (!url && parsed.url) url = normalizeUrl(parsed.url);
      if (password) source = source || 'service-config';
      break;
    } catch {
      /* try next candidate */
    }
  }

  return {
    url,
    username: process.env.OPENCODE_USERNAME || 'opencode',
    password,
    source: source || 'none',
  };
}

/** Minimal client for the OpenCode V2 HTTP API (Basic auth). */
export class OpencodeClient {
  constructor({ url, username = 'opencode', password = '', requestTimeoutMs = 20_000 }) {
    if (!isSafeAgentUrl(url)) {
      throw new OpencodeError('Agent URL must be a valid http(s) URL that is not a metadata endpoint.', {
        status: 400,
      });
    }
    this.url = normalizeUrl(url);
    this.username = username || 'opencode';
    this.password = password || '';
    this.requestTimeoutMs = requestTimeoutMs;
  }

  headers(extra = {}) {
    const token = Buffer.from(`${this.username}:${this.password}`, 'utf8').toString('base64');
    return {
      Authorization: `Basic ${token}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async request(pathname, { method = 'GET', body, timeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || this.requestTimeoutMs);
    try {
      const res = await fetch(`${this.url}${pathname}`, {
        method,
        headers: this.headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const raw = await res.text();
      let data = null;
      if (raw) {
        try {
          data = JSON.parse(raw);
        } catch {
          data = { raw };
        }
      }
      if (!res.ok) {
        const detail = data?.message || data?.raw || res.statusText;
        throw new OpencodeError(`OpenCode ${res.status}: ${String(detail).slice(0, 300)}`, {
          status: res.status,
          tag: data?._tag || null,
          body: data,
        });
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') {
        throw new OpencodeError('OpenCode request timed out.', { status: 504 });
      }
      if (error instanceof OpencodeError) throw error;
      throw new OpencodeError(`Cannot reach OpenCode at ${this.url}: ${error.message}`, {
        status: 502,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  info() {
    return this.request('/api/info', { timeoutMs: 8_000 });
  }

  async models() {
    const res = await this.request('/api/model', { timeoutMs: 15_000 });
    return res?.data || [];
  }

  async agents() {
    const res = await this.request('/api/agent', { timeoutMs: 10_000 });
    return res?.data || [];
  }

  async createSession({ title, model = null, agentID = null, directory = null }) {
    const body = { title };
    if (model) body.model = model;
    if (agentID) body.agent = agentID;
    if (directory) body.location = { directory };
    const res = await this.request('/api/session', { method: 'POST', body });
    return res?.data;
  }

  async prompt(sessionID, text) {
    return this.request(`/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      method: 'POST',
      body: { text },
      timeoutMs: 20_000,
    });
  }

  async messages(sessionID, limit = 60) {
    const res = await this.request(
      `/api/session/${encodeURIComponent(sessionID)}/message?limit=${limit}&order=desc`,
      { timeoutMs: 15_000 },
    );
    return res?.data || [];
  }

  async deleteSession(sessionID) {
    return this.request(`/api/session/${encodeURIComponent(sessionID)}`, {
      method: 'DELETE',
      timeoutMs: 10_000,
    });
  }

  /**
   * Poll a session until the assistant turn that follows `since` is complete.
   * Emits partial text through onDelta so the UI can show a live preview.
   */
  async waitForReply(sessionID, { since, timeoutMs = 180_000, pollMs = 1_000, onDelta } = {}) {
    const deadline = Date.now() + timeoutMs;
    let latestText = '';
    let latestAssistant = null;

    while (Date.now() < deadline) {
      let list = [];
      try {
        list = await this.messages(sessionID);
      } catch (error) {
        if (error.status === 404) throw error;
        throw error;
      }

      const assistants = list
        .filter((m) => m.type === 'assistant' && (m.time?.created || 0) >= since)
        .sort((a, b) => (a.time?.created || 0) - (b.time?.created || 0));
      const assistant = assistants[assistants.length - 1] || null;

      if (assistant) {
        latestAssistant = assistant;
        const text = assistantText(assistant);
        if (text && text !== latestText) {
          latestText = text;
          onDelta?.(text);
        }
        if (assistant.error) {
          const detail =
            assistant.error?.data?.message ||
            assistant.error?.message ||
            assistant.error?.name ||
            JSON.stringify(assistant.error);
          throw new OpencodeError(`Agent error: ${String(detail).slice(0, 400)}`, { status: 502 });
        }
        const idleAfter = list.some(
          (m) => m.type === 'idle' && (m.time?.created || 0) >= (assistant.time?.created || 0),
        );
        const finished =
          assistant.finish && assistant.finish !== 'tool-calls' ? true : Boolean(assistant.time?.completed);
        if ((finished || idleAfter) && assistant.finish !== 'tool-calls') {
          return {
            text: text || '(the agent returned no text)',
            message: assistant,
            partial: false,
          };
        }
      }

      await sleep(pollMs);
    }

    if (latestAssistant) {
      return {
        text: latestText || '(the agent is still working)',
        message: latestAssistant,
        partial: true,
      };
    }
    throw new OpencodeError('Agent did not reply before the timeout.', { status: 504 });
  }
}

export function assistantText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  return message.content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
    .trim();
}

/** Normalise OpenCode's model list for the settings dropdown. */
export function summarizeModels(models) {
  return models.map((model) => ({
    id: `${model.providerID}/${model.modelID}`,
    name: model.name || model.modelID,
    providerID: model.providerID,
    modelID: model.modelID,
    status: model.status,
    variants: (model.variants || []).map((v) => v.id),
  }));
}

function shortTime(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function oneLine(text, max = 320) {
  return truncate(String(text || '').replace(/\s+/g, ' ').trim(), max).text;
}

function formatTranscript(messages, usersById, limit = 14) {
  const slice = messages.slice(-limit);
  return slice
    .map((m) => {
      const author = usersById.get(m.authorId);
      const who = author ? `@${author.handle}` : m.authorId;
      const suffix = m.kind === 'tool' ? ' [tool output]' : m.kind === 'agent' ? ' [agent]' : '';
      return `[${shortTime(m.createdAt)}] ${who}${suffix}: ${oneLine(m.text)}`;
    })
    .join('\n');
}

/**
 * Build the prompt frame sent to OpenCode. Kept explanatory rather than clever:
 * the agent must know who it represents, who is present, and how to call tools.
 */
export function buildAgentPrompt({
  owner,
  room,
  users,
  transcriptMessages,
  message,
  reason,
  originalRequest = null,
}) {
  const usersById = new Map(users.map((u) => [u.id, u]));
  const author = usersById.get(message.authorId);
  const authorLabel = author ? `@${author.handle}` : 'someone';
  const participants = room.memberIds
    .map((id) => usersById.get(id))
    .filter(Boolean)
    .map((u) => {
      if (u.kind === 'tool') {
        return `- @${u.handle} — Tool: ${u.displayName}. Invoke with "@${u.handle} <command>". ${u.tool?.description || ''}`;
      }
      const agentFlag = u.agent?.enabled ? ' · has an agent' : '';
      return `- @${u.handle} — ${u.displayName} · ${u.role || 'member'}${agentFlag}`;
    })
    .join('\n');

  const transcript = formatTranscript(transcriptMessages, usersById);
  const toolResult = reason === 'tool-result' || message.kind === 'tool';

  const header = `[AllChat] You are the personal agent of @${owner.handle} (${owner.displayName} · ${owner.role || 'team member'}) in the AllChat room "#${room.name}".
You speak on ${owner.displayName}'s behalf. Be concise, practical and format the answer as Markdown.

Participants in this room:
${participants}

Recent conversation (oldest first, for context):
${transcript || '(no earlier messages)'}`;

  if (toolResult) {
    const original = originalRequest ? `\nOriginal request:\n${originalRequest}\n` : '';
    return `${header}

A tool you called has now answered.${original}
Tool result from ${authorLabel}:
\`\`\`
${message.text}
\`\`\`

Finish the task now:
1. Answer the original request using the tool output above. Treat it as authoritative.
2. Do NOT call ${authorLabel} again for this question, and do not repeat the same command.
3. If the tool failed, say what failed and suggest the next step.
4. Reply with the final answer only — no name prefix, no "Agent:" prefix. Markdown is welcome.`;
  }

  return `${header}

New message:
${authorLabel}: ${message.text}

A new message is addressed to you. Answer it as the owner's delegate.

Rules:
1. Reply with the answer only. Do not prefix it with your name, "@${owner.handle}:", or "Agent:".
2. If you need live data or an action, put the tool call on its own line, for example: @redis GET deploy:version
3. Never invent tool output. Call the tool and wait for its reply in the next message.
4. Mention a teammate with @handle only when they must act; otherwise answer the room.
5. Keep it under ~200 words unless the question needs more detail. Use Markdown tables/code when useful.`;
}

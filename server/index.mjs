import express from 'express';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

import { Store } from './store.mjs';
import {
  MAX_HOPS,
  asString,
  id,
  isValidHandle,
  isSafeAgentUrl,
  now,
  sanitizeUser,
  sanitizeUsers,
  truncate,
} from './util.mjs';
import { extractMentions, planDispatch, stripMentions } from './router.mjs';
import { formatToolOutput, runToolScript } from './tool-runner.mjs';
import {
  OpencodeClient,
  OpencodeError,
  buildAgentPrompt,
  detectLocalOpencode,
  parseModelRef,
  summarizeModels,
} from './opencode.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');
const WEB_ROOT = path.join(PROJECT_ROOT, 'web');

const PORT = Number(process.env.PORT || 8899);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(PROJECT_ROOT, 'data'));
const MAX_TEXT = 20_000;
const JOB_TTL_MS = 120_000;

function log(...args) {
  console.log('[allchat]', ...args);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

const detected = process.env.ALLCHAT_DISABLE_AUTODETECT
  ? { url: '', username: 'opencode', password: '', source: 'disabled' }
  : await detectLocalOpencode().catch(() => ({
      url: '',
      username: 'opencode',
      password: '',
      source: 'error',
    }));

const store = await new Store({
  dataDir: DATA_DIR,
  projectRoot: PROJECT_ROOT,
  opencode: detected,
}).init();

if (detected.url) {
  let patched = 0;
  for (const user of store.users) {
    if (user.kind !== 'human' || !user.agent) continue;
    if (!user.agent.url) {
      user.agent.url = detected.url;
      user.agent.username = user.agent.username || detected.username;
      if (!user.agent.password) user.agent.password = detected.password;
      patched += 1;
    }
  }
  if (patched) {
    await store.flush();
    log(`attached local OpenCode endpoint to ${patched} agent profile(s)`);
  }
}

log(
  detected.url
    ? `OpenCode detected at ${detected.url} (${detected.source})`
    : 'No OpenCode endpoint detected; configure one in a profile.',
);

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
const sockets = new Map(); // ws -> { userId }

wss.on('error', (error) => {
  console.error('[allchat] websocket error:', error.message);
});
server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`[allchat] port ${PORT} is already in use. Set PORT to a free port and retry.`);
  } else {
    console.error('[allchat] server error:', error);
  }
  process.exit(1);
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(WEB_ROOT, { extensions: ['html'], maxAge: 0 }));

// ---------------------------------------------------------------------------
// WebSocket hub
// ---------------------------------------------------------------------------

function broadcast(event) {
  const payload = JSON.stringify(event);
  for (const ws of sockets.keys()) {
    if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  }
}

function sendTo(userId, event) {
  const payload = JSON.stringify(event);
  for (const [ws, meta] of sockets.entries()) {
    if (meta.userId === userId && ws.readyState === WebSocket.OPEN) ws.send(payload);
  }
}

function onlineUserIds() {
  return [...new Set([...sockets.values()].map((meta) => meta.userId).filter(Boolean))];
}

wss.on('connection', (ws) => {
  sockets.set(ws, { userId: null });
  ws.on('message', (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (event.type === 'hello' && event.userId && store.userById(event.userId)) {
      sockets.set(ws, { userId: event.userId });
      ws.send(JSON.stringify({ type: 'hello', userId: event.userId, online: onlineUserIds() }));
      broadcast({ type: 'presence', userId: event.userId, online: true, users: onlineUserIds() });
    }
    if (event.type === 'ping') ws.send(JSON.stringify({ type: 'pong', t: now() }));
  });
  ws.on('close', () => {
    const meta = sockets.get(ws);
    sockets.delete(ws);
    if (meta?.userId) {
      broadcast({ type: 'presence', userId: meta.userId, online: false, users: onlineUserIds() });
    }
  });
  ws.on('error', () => {});
});

// ---------------------------------------------------------------------------
// Routing / jobs
// ---------------------------------------------------------------------------

const jobs = new Map(); // jobId -> job
const activeInvocations = new Map(); // userId -> { startedAt, messageId }
const executedTools = new Map(); // `${messageId}:${toolId}` -> timestamp
const manualClaims = new Map(); // `${messageId}:${userId}` -> timestamp

function pruneJobs() {
  const cutoff = now() - JOB_TTL_MS;
  for (const [jobId, job] of jobs) {
    if (job.createdAt < cutoff || job.done) jobs.delete(jobId);
  }
  for (const [key, at] of executedTools) {
    if (at < cutoff) executedTools.delete(key);
  }
  for (const [key, at] of manualClaims) {
    if (at < cutoff) manualClaims.delete(key);
  }
}
setInterval(pruneJobs, 30_000).unref?.();

function enqueueAgentJob({ user, room, message, reason }) {
  const job = {
    jobId: id('job'),
    userId: user.id,
    roomId: room.id,
    messageId: message.id,
    reason,
    depth: message.depth,
    createdAt: now(),
    claimed: false,
    done: false,
  };
  jobs.set(job.jobId, job);
  broadcast({
    type: 'agent:job',
    jobId: job.jobId,
    userId: job.userId,
    roomId: job.roomId,
    messageId: job.messageId,
    reason: job.reason,
    depth: job.depth,
  });
  return job;
}

function makeMessage({ room, author, kind, text, parent = null, meta = {}, mentions = [] }) {
  const createdAt = now();
  const chainId = parent?.chainId || id('c');
  const responders = parent
    ? [...new Set([...(parent.responders || []), parent.authorId])]
    : [];
  return {
    id: id('m'),
    roomId: room.id,
    authorId: author.id,
    kind,
    text,
    createdAt,
    mentions,
    parentId: parent?.id || null,
    depth: parent ? parent.depth + 1 : 0,
    chainId,
    responders,
    meta,
  };
}

function postMessage(message) {
  store.addMessage(message);
  broadcast({ type: 'message', message });
  return message;
}

async function dispatchMessage(message, room, parent) {
  const plan = planDispatch({
    message,
    room,
    users: store.users,
    parent,
    maxHops: MAX_HOPS,
  });

  if (plan.blockedBy === 'max-hops') {
    broadcast({
      type: 'toast',
      level: 'warn',
      message: `Chain stopped: reached the ${MAX_HOPS}-message hop limit.`,
    });
    return;
  }

  for (const job of plan.agentJobs) {
    enqueueAgentJob({ user: job.user, room, message, reason: job.reason });
  }

  for (const job of plan.toolJobs) {
    void executeToolJob({ tool: job.user, room, message });
  }
}

async function executeToolJob({ tool, room, message }) {
  const key = `${message.id}:${tool.id}`;
  if (executedTools.has(key)) return;
  executedTools.set(key, now());

  const author = store.userById(message.authorId);
  const commandText = stripMentions(message.text, store.users);
  broadcast({ type: 'agent:typing', roomId: room.id, userId: tool.id, state: 'start', kind: 'tool' });

  const result = await runToolScript({
    toolUser: tool,
    commandText,
    fullMessage: message.text,
    room,
    fromUser: author,
    projectRoot: PROJECT_ROOT,
  });
  broadcast({ type: 'agent:typing', roomId: room.id, userId: tool.id, state: 'stop', kind: 'tool' });

  const output = formatToolOutput(result);
  const reply = makeMessage({
    room,
    author: tool,
    kind: 'tool',
    text: truncate(output, MAX_TEXT).text,
    parent: message,
    mentions: [],
    meta: {
      tool: {
        command: commandText,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        timedOut: result.timedOut,
        truncated: output.length > MAX_TEXT,
      },
    },
  });
  postMessage(reply);
  await dispatchMessage(reply, room, message);
}

async function invokeAgentForUser({ userId, roomId, messageId, delta }) {
  const user = store.userById(userId);
  if (!user || user.kind !== 'human') {
    throw Object.assign(new Error('Unknown human participant.'), { status: 404 });
  }
  if (!user.agent?.enabled) {
    throw Object.assign(new Error(`${user.displayName} has no enabled agent.`), { status: 400 });
  }
  const room = store.roomById(roomId);
  if (!room || !room.memberIds.includes(userId)) {
    throw Object.assign(new Error('User is not a member of this room.'), { status: 403 });
  }
  const message = store.messagesFor(roomId).find((m) => m.id === messageId);
  if (!message) throw Object.assign(new Error('Message not found.'), { status: 404 });
  if (!user.agent.url || !isSafeAgentUrl(user.agent.url)) {
    throw Object.assign(new Error('Configure a valid OpenCode URL for this profile first.'), {
      status: 400,
    });
  }
  if (activeInvocations.has(userId)) {
    throw Object.assign(new Error(`${user.displayName}'s agent is already working.`), { status: 409 });
  }

  activeInvocations.set(userId, { startedAt: now(), messageId });
  broadcast({ type: 'agent:typing', roomId, userId, state: 'start', kind: 'agent' });
  const startedAt = now();
  const client = new OpencodeClient({
    url: user.agent.url,
    username: user.agent.username || 'opencode',
    password: user.agent.password || '',
  });
  const model = parseModelRef(user.agent.model);
  const directory = user.agent.directory || PROJECT_ROOT;

  let sessionId = user.agent.sessions?.[roomId] || null;
  let retried = false;

  const run = async () => {
    if (!sessionId) {
      const created = await client.createSession({
        title: `AllChat · #${room.name} · ${user.displayName}`,
        model,
        agentID: user.agent.agentID || null,
        directory,
      });
      sessionId = created?.id;
      if (!sessionId) throw new OpencodeError('OpenCode did not return a session id.');
      user.agent.sessions = { ...(user.agent.sessions || {}), [roomId]: sessionId };
      store.save();
    }

    const history = store.messagesFor(roomId);
    const index = history.findIndex((m) => m.id === message.id);
    const transcript = history.slice(0, index < 0 ? history.length : index).slice(-14);
    let originalRequest = null;
    if (message.kind === 'tool' && message.parentId) {
      const agentMessage = history.find((m) => m.id === message.parentId);
      if (agentMessage?.parentId) {
        const humanMessage = history.find((m) => m.id === agentMessage.parentId);
        if (humanMessage) {
          const humanAuthor = store.userById(humanMessage.authorId);
          originalRequest = `${humanAuthor ? `@${humanAuthor.handle}` : 'someone'}: ${humanMessage.text}`;
        }
      }
    }
    const promptText = buildAgentPrompt({
      owner: user,
      room,
      users: store.users,
      transcriptMessages: transcript,
      message,
      reason: message.kind === 'tool' ? 'tool-result' : 'mention',
      originalRequest,
    });

    const since = now();
    await client.prompt(sessionId, promptText);
    return client.waitForReply(sessionId, {
      since,
      timeoutMs: 180_000,
      onDelta: (text) =>
        delta({
          roomId,
          userId,
          messageId,
          text,
        }),
    });
  };

  try {
    let reply;
    try {
      reply = await run();
    } catch (error) {
      if (error.status === 404 && !retried) {
        retried = true;
        // The OpenCode service may have been restarted; forget the stale session.
        user.agent.sessions = { ...(user.agent.sessions || {}) };
        delete user.agent.sessions[roomId];
        store.save();
        sessionId = null;
        reply = await run();
      } else {
        throw error;
      }
    }

    return {
      ok: true,
      text: reply.text,
      partial: reply.partial,
      sessionId,
      model: model
        ? { providerID: model.providerID, modelID: model.id }
        : reply.message?.model
          ? { providerID: reply.message.model.providerID, modelID: reply.message.model.id }
          : null,
      durationMs: now() - startedAt,
      usage: reply.message?.tokens || null,
    };
  } finally {
    activeInvocations.delete(userId);
    broadcast({ type: 'agent:typing', roomId, userId, state: 'stop', kind: 'agent' });
  }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

function badRequest(res, message, status = 400, extra = {}) {
  res.status(status).json({ error: { status, message, ...extra } });
}

function roomPayload(room) {
  return { ...room, lastMessage: store.lastMessage(room.id) };
}

function findMessage(roomId, messageId) {
  return store.messagesFor(roomId).find((m) => m.id === messageId) || null;
}

// ---------------------------------------------------------------------------
// REST API
// ---------------------------------------------------------------------------

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    version: '0.1.4',
    uptime: Math.round(process.uptime()),
    users: store.users.length,
    rooms: store.rooms.length,
    maxHops: MAX_HOPS,
  });
});

app.get('/api/bootstrap', (req, res) => {
  const requested = asString(req.query.userId, 80);
  const me = (requested && store.userById(requested)) || store.users.find((u) => u.kind === 'human') || null;
  res.json({
    me: sanitizeUser(me),
    users: sanitizeUsers(store.users),
    rooms: store.rooms.map(roomPayload),
    online: onlineUserIds(),
    settings: { maxHops: MAX_HOPS, version: '0.1.4' },
    defaults: {
      opencode: {
        url: detected.url,
        username: detected.username,
        hasPassword: Boolean(detected.password),
        source: detected.source,
      },
      projectRoot: PROJECT_ROOT,
    },
  });
});

app.get('/api/users', (_req, res) => {
  res.json({ users: sanitizeUsers(store.users) });
});

app.post('/api/users', (req, res) => {
  const body = req.body || {};
  const kind = body.kind === 'tool' ? 'tool' : 'human';
  const handle = asString(body.handle, 40).trim().toLowerCase();
  if (!isValidHandle(handle)) {
    return badRequest(res, 'Handle must be 2–32 chars: lowercase letters, digits, _ or -.');
  }
  if (store.userByHandle(handle)) return badRequest(res, 'That handle is already taken.', 409);

  const avatar = {
    emoji: asString(body.avatar?.emoji, 8) || (kind === 'tool' ? '🧰' : '🙂'),
    color: asString(body.avatar?.color, 16) || '#7c5cff',
  };

  const user = {
    id: id(kind === 'tool' ? 't' : 'u'),
    handle,
    displayName: asString(body.displayName, 80).trim() || handle,
    kind,
    role: asString(body.role, 80) || (kind === 'tool' ? 'Tool' : 'Team member'),
    description: asString(body.description, 400),
    avatar,
    status: 'offline',
    createdAt: now(),
  };

  if (kind === 'tool') {
    const command = asString(body.tool?.command, 500).trim();
    if (!command) return badRequest(res, 'A tool needs a command template.');
    user.tool = {
      command,
      cwd: asString(body.tool?.cwd, 500).trim() || PROJECT_ROOT,
      timeoutMs: Math.min(Math.max(Number(body.tool?.timeoutMs) || 20_000, 1_000), 120_000),
      description: asString(body.tool?.description, 400),
    };
  } else {
    user.agent = {
      enabled: Boolean(body.agent?.enabled),
      url: detected.url || '',
      username: detected.username || 'opencode',
      password: detected.password || '',
      model: null,
      agentID: null,
      directory: PROJECT_ROOT,
      trigger: 'mention',
      sessions: {},
    };
  }

  store.addUser(user);
  broadcast({ type: 'user', user: sanitizeUser(user) });
  res.status(201).json({ user: sanitizeUser(user) });
});

app.patch('/api/users/:id', (req, res) => {
  const user = store.userById(req.params.id);
  if (!user) return badRequest(res, 'Unknown participant.', 404);
  const body = req.body || {};

  if (body.displayName !== undefined) user.displayName = asString(body.displayName, 80).trim() || user.displayName;
  if (body.role !== undefined) user.role = asString(body.role, 80);
  if (body.description !== undefined) user.description = asString(body.description, 400);
  if (body.status !== undefined && ['online', 'away', 'offline'].includes(body.status)) {
    user.status = body.status;
  }
  if (body.avatar) {
    user.avatar = {
      emoji: asString(body.avatar.emoji, 8) || user.avatar?.emoji || '🙂',
      color: asString(body.avatar.color, 16) || user.avatar?.color || '#7c5cff',
    };
  }

  if (user.kind === 'human' && body.agent) {
    const incoming = body.agent;
    const agent = user.agent || {
      enabled: false,
      url: '',
      username: 'opencode',
      password: '',
      model: null,
      agentID: null,
      directory: PROJECT_ROOT,
      trigger: 'mention',
      sessions: {},
    };
    const resetSessionKeys = [];

    if (incoming.enabled !== undefined) agent.enabled = Boolean(incoming.enabled);
    let credentialsChanged = false;
    if (incoming.url !== undefined) {
      const url = asString(incoming.url, 300).trim();
      if (url && !isSafeAgentUrl(url)) return badRequest(res, 'Agent URL must be a safe http(s) URL.');
      if (url !== agent.url) {
        resetSessionKeys.push('url');
        // Never forward an old password to a new endpoint without re-entering it.
        if (!incoming.password) credentialsChanged = true;
      }
      agent.url = url;
    }
    if (incoming.username !== undefined) agent.username = asString(incoming.username, 120) || 'opencode';
    if (incoming.password) {
      agent.password = asString(incoming.password, 400);
      credentialsChanged = true;
    }
    if (incoming.clearPassword) {
      agent.password = '';
      credentialsChanged = true;
    }
    if (incoming.trigger !== undefined) {
      if (!['mention', 'all', 'off'].includes(incoming.trigger)) {
        return badRequest(res, 'Trigger must be mention, all or off.');
      }
      agent.trigger = incoming.trigger;
    }
    if (incoming.model !== undefined) {
      agent.model = incoming.model ? parseModelRef(incoming.model) : null;
    }
    if (incoming.agentID !== undefined) agent.agentID = asString(incoming.agentID, 80) || null;
    if (incoming.directory !== undefined) agent.directory = asString(incoming.directory, 500) || null;

    if (resetSessionKeys.length || credentialsChanged || incoming.model !== undefined || incoming.agentID !== undefined) {
      agent.sessions = {};
    }
    if (resetSessionKeys.length && !incoming.password) {
      // URL changed: drop the old secret rather than sending it to an unknown host.
      agent.password = '';
    }
    user.agent = agent;
  }

  if (user.kind === 'tool' && body.tool) {
    const incoming = body.tool;
    user.tool = {
      command: incoming.command !== undefined ? asString(incoming.command, 500) : user.tool.command,
      cwd: incoming.cwd !== undefined ? asString(incoming.cwd, 500) : user.tool.cwd,
      timeoutMs:
        incoming.timeoutMs !== undefined
          ? Math.min(Math.max(Number(incoming.timeoutMs) || 20_000, 1_000), 120_000)
          : user.tool.timeoutMs,
      description: incoming.description !== undefined ? asString(incoming.description, 400) : user.tool.description,
    };
  }

  store.save();
  broadcast({ type: 'user', user: sanitizeUser(user) });
  res.json({ user: sanitizeUser(user) });
});

app.delete('/api/users/:id', (req, res) => {
  const user = store.userById(req.params.id);
  if (!user) return badRequest(res, 'Unknown participant.', 404);
  const humans = store.users.filter((u) => u.kind === 'human');
  if (user.kind === 'human' && humans.length <= 1) {
    return badRequest(res, 'Cannot remove the last human participant.');
  }
  store.removeUser(user.id);
  broadcast({ type: 'user:removed', userId: user.id });
  res.json({ ok: true });
});

app.get('/api/rooms', (_req, res) => {
  res.json({ rooms: store.rooms.map(roomPayload) });
});

app.post('/api/rooms', (req, res) => {
  const body = req.body || {};
  const type = body.type === 'dm' ? 'dm' : 'group';
  const memberIds = Array.isArray(body.memberIds)
    ? [...new Set(body.memberIds.filter((mid) => store.userById(mid)))]
    : [];
  const createdBy = asString(body.createdBy, 80);

  if (type === 'dm') {
    if (memberIds.length !== 2) return badRequest(res, 'A DM needs exactly two members.');
    const [a, b] = memberIds.map((mid) => store.userById(mid));
    if (!a || !b || a.kind !== 'human' || b.kind !== 'human') {
      return badRequest(res, 'DMs are between two human participants.');
    }
    const existing = store.findDm(a.id, b.id);
    if (existing) return res.json({ room: roomPayload(existing), existing: true });
  } else {
    if (memberIds.length < 2) return badRequest(res, 'A group needs at least two members.');
  }

  const memberUsers = memberIds.map((mid) => store.userById(mid)).filter(Boolean);
  const name =
    asString(body.name, 60).trim() ||
    memberUsers.filter((u) => u.kind === 'human').map((u) => u.displayName).join(' & ') ||
    'New room';

  const room = {
    id: id('r'),
    name: type === 'dm' ? memberUsers.map((u) => u.displayName).join(' & ') : name,
    type,
    topic: asString(body.topic, 200) || (type === 'dm' ? 'Direct message' : ''),
    memberIds,
    createdBy: createdBy && store.userById(createdBy) ? createdBy : memberIds[0],
    createdAt: now(),
    updatedAt: now(),
  };
  store.addRoom(room);
  broadcast({ type: 'room', room: roomPayload(room) });
  res.status(201).json({ room: roomPayload(room) });
});

app.patch('/api/rooms/:id', (req, res) => {
  const room = store.roomById(req.params.id);
  if (!room) return badRequest(res, 'Unknown room.', 404);
  const body = req.body || {};
  if (body.name !== undefined && room.type === 'group') room.name = asString(body.name, 60) || room.name;
  if (body.topic !== undefined) room.topic = asString(body.topic, 200);
  if (Array.isArray(body.memberIds)) {
    const memberIds = [...new Set(body.memberIds.filter((mid) => store.userById(mid)))];
    if (room.type === 'dm' && memberIds.length !== 2) return badRequest(res, 'A DM keeps exactly two members.');
    if (room.type === 'group' && memberIds.length < 2) return badRequest(res, 'A group needs two members.');
    room.memberIds = memberIds;
    room.updatedAt = now();
  }
  store.save();
  broadcast({ type: 'room', room: roomPayload(room) });
  res.json({ room: roomPayload(room) });
});

app.get('/api/rooms/:id/messages', (req, res) => {
  const room = store.roomById(req.params.id);
  if (!room) return badRequest(res, 'Unknown room.', 404);
  const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 300);
  const before = Number(req.query.before) || Infinity;
  const all = store.messagesFor(room.id).filter((m) => m.createdAt < before);
  const slice = all.slice(-limit);
  res.json({ messages: slice, hasMore: all.length > slice.length });
});

app.post('/api/rooms/:id/messages', async (req, res) => {
  const room = store.roomById(req.params.id);
  if (!room) return badRequest(res, 'Unknown room.', 404);
  const body = req.body || {};
  const author = store.userById(asString(body.authorId, 80));
  if (!author) return badRequest(res, 'Unknown author.', 404);
  if (!room.memberIds.includes(author.id)) return badRequest(res, 'Author is not in this room.', 403);
  if (author.kind === 'tool') return badRequest(res, 'Tools only speak through their executor.', 403);

  const text = asString(body.text, MAX_TEXT).trim();
  if (!text) return badRequest(res, 'Message text is required.');

  const clientId = asString(body.clientId, 80);
  if (clientId) {
    const duplicate = store
      .messagesFor(room.id)
      .slice(-40)
      .find((m) => m.meta?.clientId === clientId && m.authorId === author.id);
    if (duplicate) return res.json({ message: duplicate, duplicate: true });
  }

  let parent = null;
  if (body.parentId) {
    parent = findMessage(room.id, asString(body.parentId, 80));
    if (!parent) return badRequest(res, 'Parent message not found.', 404);
  }

  const viaAgent = Boolean(body.meta?.viaAgent);
  const kind = viaAgent ? 'agent' : 'human';
  const { mentionedIds } = extractMentions(text, store.users);

  const message = makeMessage({
    room,
    author,
    kind,
    text,
    parent,
    mentions: mentionedIds,
    meta: {
      ...(clientId ? { clientId } : {}),
      ...(viaAgent ? { viaAgent: true } : {}),
      ...(body.meta?.agentName ? { agentName: asString(body.meta.agentName, 80) } : {}),
      ...(body.meta?.model ? { model: body.meta.model } : {}),
    },
  });

  postMessage(message);
  void dispatchMessage(message, room, parent);
  res.status(201).json({ message });
});

app.post('/api/agent/invoke', async (req, res, next) => {
  try {
    const body = req.body || {};
    const userId = asString(body.userId, 80);
    const roomId = asString(body.roomId, 80);
    const messageId = asString(body.messageId, 80);
    const jobId = asString(body.jobId, 80);

    if (!userId || !roomId || !messageId) return badRequest(res, 'userId, roomId and messageId are required.');

    let job = null;
    if (jobId) {
      job = jobs.get(jobId);
      if (!job) return badRequest(res, 'Unknown or expired agent job.', 404);
      if (job.userId !== userId || job.messageId !== messageId) {
        return badRequest(res, 'Job does not match the requested user/message.', 403);
      }
      if (job.claimed) {
        return badRequest(res, 'This agent job was already claimed by another client.', 409);
      }
      job.claimed = true;
    } else {
      const key = `${messageId}:${userId}`;
      if (manualClaims.has(key)) return badRequest(res, 'This agent turn is already running.', 409);
      manualClaims.set(key, now());
    }

    const manualKey = job ? null : `${messageId}:${userId}`;
    try {
      const result = await invokeAgentForUser({
        userId,
        roomId,
        messageId,
        delta: (payload) => broadcast({ type: 'agent:delta', ...payload }),
      });

      if (job) job.done = true;
      res.json(result);
    } finally {
      if (manualKey) manualClaims.delete(manualKey);
    }
  } catch (error) {
    next(error);
  }
});

app.get('/api/opencode/capabilities', async (req, res, next) => {
  try {
    const user = store.userById(asString(req.query.userId, 80));
    if (!user || user.kind !== 'human' || !user.agent) return badRequest(res, 'Unknown agent profile.', 404);
    if (!user.agent.url) return badRequest(res, 'No OpenCode URL configured.');
    const client = new OpencodeClient({
      url: user.agent.url,
      username: user.agent.username,
      password: user.agent.password,
    });
    const [info, models, agents] = await Promise.all([client.info(), client.models(), client.agents()]);
    res.json({
      info,
      models: summarizeModels(models),
      agents: agents
        .filter((agent) => !agent.hidden)
        .map((agent) => ({ id: agent.id, name: agent.name, mode: agent.mode })),
    });
  } catch (error) {
    next(error);
  }
});

app.post('/api/opencode/detect', async (req, res, next) => {
  try {
    const found = await detectLocalOpencode();
    let reachable = null;
    let info = null;
    if (found.url) {
      try {
        const client = new OpencodeClient({
          url: found.url,
          username: found.username,
          password: found.password,
        });
        info = await client.info();
        reachable = true;
      } catch (error) {
        reachable = false;
        info = { error: error.message };
      }
    }
    res.json({ ...found, found: Boolean(found.url), reachable, info });
  } catch (error) {
    next(error);
  }
});

app.post('/api/tools/:id/test', async (req, res, next) => {
  try {
    const tool = store.userById(asString(req.params.id, 80));
    if (!tool || tool.kind !== 'tool') return badRequest(res, 'Unknown tool.', 404);
    const text = asString(req.body?.text, 2000) || 'help';
    const result = await runToolScript({
      toolUser: tool,
      commandText: stripMentions(text, store.users),
      fullMessage: text,
      room: { id: 'test', name: 'tool-test' },
      fromUser: { id: 'u_tester', handle: 'tester' },
      projectRoot: PROJECT_ROOT,
    });
    res.json({ result, output: formatToolOutput(result) });
  } catch (error) {
    next(error);
  }
});

app.post('/api/typing', (req, res) => {
  const body = req.body || {};
  const user = store.userById(asString(body.userId, 80));
  if (!user || !body.roomId) return badRequest(res, 'userId and roomId are required.');
  broadcast({
    type: 'typing',
    roomId: body.roomId,
    userId: user.id,
    state: body.state === 'stop' ? 'stop' : 'start',
  });
  res.json({ ok: true });
});

// SPA fallback (never intercept API routes).
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/') || req.path === '/ws') return next();
  res.sendFile(path.join(WEB_ROOT, 'index.html'));
});

// eslint-disable-next-line no-unused-vars
app.use((error, _req, res, _next) => {
  const parseFailure = error.type === 'entity.parse.failed';
  const status = parseFailure ? 400 : error.status || 500;
  if (status >= 500) console.error('[allchat] error:', error);
  res.status(status).json({
    error: {
      status,
      message: parseFailure ? 'Invalid JSON body.' : error.message || 'Internal error',
      tag: error.tag || null,
    },
  });
});

// ---------------------------------------------------------------------------
// Listen
// ---------------------------------------------------------------------------

server.listen(PORT, HOST, () => {
  const urls = [`http://127.0.0.1:${PORT}`];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos || []) {
      if (info.family === 'IPv4' && !info.internal) urls.push(`http://${info.address}:${PORT}`);
    }
  }
  log(`AllChat listening on ${HOST}:${PORT}`);
  for (const url of urls) log(`  ${url}`);
});

async function shutdown() {
  log('shutting down…');
  try {
    await store.close();
  } finally {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1_500).unref?.();
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

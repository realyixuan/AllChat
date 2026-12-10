import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/** Minimal OpenCode V2 stand-in: create session, admit prompt, expose messages. */
function startMockOpencode() {
  const sessions = new Map();
  let counter = 0;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/').filter(Boolean);

    if (url.pathname === '/api/info') {
      return json(res, 200, { version: 'mock-2.0.0', capabilities: {} });
    }
    if (url.pathname === '/api/model') {
      return json(res, 200, {
        data: [
          {
            id: 'mock/mock-1',
            providerID: 'mock',
            modelID: 'mock-1',
            name: 'Mock 1',
            status: 'active',
            variants: [],
          },
        ],
      });
    }
    if (url.pathname === '/api/agent') {
      return json(res, 200, { data: [{ id: 'build', name: 'Build', mode: 'primary', hidden: false }] });
    }
    if (url.pathname === '/api/session' && req.method === 'POST') {
      const body = await readBody(req);
      const id = `ses_mock_${++counter}`;
      sessions.set(id, { title: body.title || '', messages: [], prompts: [] });
      return json(res, 200, { data: { id, title: body.title || '', projectID: 'p_mock' } });
    }
    if (parts[0] === 'api' && parts[1] === 'session' && parts[2] && parts[3] === 'prompt' && req.method === 'POST') {
      const id = decodeURIComponent(parts[2]);
      const session = sessions.get(id);
      if (!session) return json(res, 404, { _tag: 'SessionNotFoundError', message: 'not found' });
      const body = await readBody(req);
      session.prompts.push(body.text || '');
      const reply = /Tool result from @toolcheck/i.test(body.text || '')
        ? 'Final: TOOL_OUT:alpha'
        : /New message:/i.test(body.text || '')
          ? '@toolcheck alpha'
          : 'MOCK_OK';
      const created = Date.now();
      setTimeout(() => {
        session.messages.push({
          id: `msg_user_${session.messages.length + 1}`,
          type: 'user',
          time: { created },
          text: body.text || '',
        });
        session.messages.push({
          id: `msg_asst_${session.messages.length + 1}`,
          type: 'assistant',
          agent: 'build',
          model: { providerID: 'mock', id: 'mock-1' },
          time: { created: created + 5, completed: created + 20 },
          content: [{ type: 'text', text: reply }],
          finish: 'stop',
          tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        });
        session.messages.push({
          id: `msg_idle_${session.messages.length + 1}`,
          type: 'idle',
          outcome: 'succeeded',
          time: { created: created + 25 },
        });
      }, 20);
      return json(res, 200, { data: { id: `inbox_${session.messages.length}` } });
    }
    if (parts[0] === 'api' && parts[1] === 'session' && parts[2] && parts[3] === 'message' && req.method === 'GET') {
      const id = decodeURIComponent(parts[2]);
      const session = sessions.get(id);
      if (!session) return json(res, 404, { _tag: 'SessionNotFoundError', message: 'not found' });
      const messages = [...session.messages].reverse();
      return json(res, 200, { data: messages, cursor: { previous: null, next: null } });
    }
    if (parts[0] === 'api' && parts[1] === 'session' && parts[2] && req.method === 'DELETE') {
      sessions.delete(decodeURIComponent(parts[2]));
      res.writeHead(204);
      return res.end();
    }
    return json(res, 404, { _tag: 'NotFoundError', message: `${req.method} ${url.pathname}` });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, sessions });
    });
  });
}

async function waitFor(fn, { timeout = 30_000, interval = 150, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

let serverProc;
let mock;
let base;
let dataDir;
let ws;
let logs = '';
const jobs = [];
const errors = [];

function apiPath(p) {
  return `${base}${p}`;
}

async function request(p, { method = 'GET', body } = {}) {
  const res = await fetch(apiPath(p), {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  return { status: res.status, data };
}

before(async () => {
  mock = await startMockOpencode();
  const port = await freePort();
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'allchat-test-'));
  base = `http://127.0.0.1:${port}`;
  serverProc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ALLCHAT_DISABLE_AUTODETECT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (chunk) => (logs += chunk.toString()));
  serverProc.stderr.on('data', (chunk) => (logs += chunk.toString()));

  await waitFor(async () => {
    try {
      const { status } = await request('/api/health');
      return status === 200;
    } catch {
      return false;
    }
  }, { timeout: 15_000, label: 'chat server health' });

  ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  let chain = Promise.resolve();
  ws.on('message', (raw) => {
    let event;
    try {
      event = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (event.type !== 'agent:job') return;
    jobs.push(event);
    chain = chain.then(async () => {
      try {
        const invoked = await request('/api/agent/invoke', {
          method: 'POST',
          body: {
            jobId: event.jobId,
            userId: event.userId,
            roomId: event.roomId,
            messageId: event.messageId,
          },
        });
        if (invoked.status !== 200) throw new Error(`invoke failed: ${JSON.stringify(invoked.data)}`);
        const posted = await request(`/api/rooms/${event.roomId}/messages`, {
          method: 'POST',
          body: {
            authorId: event.userId,
            text: invoked.data.text,
            parentId: event.messageId,
            clientId: `agent_${event.jobId}`,
            meta: { viaAgent: true },
          },
        });
        if (posted.status !== 201) throw new Error(`post failed: ${JSON.stringify(posted.data)}`);
      } catch (error) {
        errors.push(error);
      }
    });
  });
});

after(async () => {
  try {
    ws?.close();
  } catch {
    /* noop */
  }
  if (serverProc) {
    serverProc.kill('SIGTERM');
    await Promise.race([
      new Promise((resolve) => serverProc.once('exit', resolve)),
      sleep(2_000).then(() => serverProc.kill('SIGKILL')),
    ]);
  }
  if (mock) await new Promise((resolve) => mock.server.close(resolve));
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});

test('health and seeded workspace', { timeout: 15_000 }, async () => {
  const health = await request('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);
  assert.ok(health.data.users >= 8);

  const boot = await request('/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.ok(boot.data.rooms.length >= 3);
  const alice = boot.data.users.find((u) => u.handle === 'alice');
  assert.equal(alice.agent.hasPassword, false);
  assert.equal(alice.agent.password, undefined);
});

test('tool execution, test runner and agent → tool → agent chain', { timeout: 90_000 }, async () => {
  // Add a deterministic tool and put it in the dev room.
  const tool = await request('/api/users', {
    method: 'POST',
    body: {
      kind: 'tool',
      handle: 'toolcheck',
      displayName: 'ToolCheck',
      role: 'Tool',
      tool: {
        command: `node -e "process.stdout.write('TOOL_OUT:' + process.env.ALLCHAT_COMMAND)"`,
        cwd: PROJECT_ROOT,
        timeoutMs: 5000,
      },
    },
  });
  assert.equal(tool.status, 201);
  const toolId = tool.data.user.id;

  const boot = await request('/api/bootstrap');
  const dev = boot.data.rooms.find((r) => r.name === 'allchat-dev');
  assert.ok(dev);
  const patchedRoom = await request(`/api/rooms/${dev.id}`, {
    method: 'PATCH',
    body: { memberIds: [...dev.memberIds, toolId] },
  });
  assert.equal(patchedRoom.status, 200);

  const alice = boot.data.users.find((u) => u.handle === 'alice');
  const patchedAlice = await request(`/api/users/${alice.id}`, {
    method: 'PATCH',
    body: {
      agent: {
        enabled: true,
        url: mock.url,
        username: 'mock',
        password: '',
        trigger: 'mention',
        directory: PROJECT_ROOT,
        model: null,
        agentID: 'build',
      },
    },
  });
  assert.equal(patchedAlice.status, 200);
  assert.equal(patchedAlice.data.user.agent.url, mock.url);

  // The tool test endpoint runs the same executor without posting.
  const tested = await request(`/api/tools/${toolId}/test`, {
    method: 'POST',
    body: { text: 'beta' },
  });
  assert.equal(tested.status, 200);
  assert.match(tested.data.output, /TOOL_OUT:beta/);

  // Bob asks Alice; her agent should call the tool, then consume the result.
  const sent = await request(`/api/rooms/${dev.id}/messages`, {
    method: 'POST',
    body: { authorId: 'u_bob', text: '@alice please look up alpha with the tool' },
  });
  assert.equal(sent.status, 201);

  let final;
  try {
    final = await waitFor(async () => {
      const history = await request(`/api/rooms/${dev.id}/messages?limit=120`);
      return history.data.messages.find(
        (m) => m.kind === 'agent' && m.authorId === alice.id && /Final: TOOL_OUT:alpha/.test(m.text),
      );
    }, { timeout: 60_000, label: 'final agent answer' });
  } catch (error) {
    const history = await request(`/api/rooms/${dev.id}/messages?limit=120`);
    console.error('DEBUG jobs:', jobs);
    console.error('DEBUG errors:', errors.map((e) => e.stack || e.message));
    console.error(
      'DEBUG tail:',
      history.data.messages.slice(-8).map((m) => [m.kind, m.authorId, m.depth, m.text.slice(0, 80)]),
    );
    console.error('DEBUG server log:', logs.slice(-3000));
    throw error;
  }

  const history = await request(`/api/rooms/${dev.id}/messages?limit=120`);
  const chain = history.data.messages.filter((m) => m.chainId === final.chainId);
  const kinds = chain.map((m) => `${m.kind}:${m.authorId}`);
  assert.deepEqual(kinds, [
    'human:u_bob',
    `agent:${alice.id}`,
    `tool:${toolId}`,
    `agent:${alice.id}`,
  ]);
  assert.equal(final.depth, 3);
  assert.ok(chain[2].text.includes('TOOL_OUT:alpha'));
  assert.equal(chain[2].depth, 2);
  assert.equal(jobs.filter((j) => j.messageId === chain[0].id).length, 1);
  assert.equal(jobs.some((j) => j.reason === 'tool-result'), true);
  assert.deepEqual(errors.map((e) => e.message), []);

  // One OpenCode session per user+room is reused across the two turns.
  const afterBoot = await request('/api/bootstrap');
  const aliceAfter = afterBoot.data.users.find((u) => u.id === alice.id);
  assert.equal(aliceAfter.agent.sessionCount, 1);
});

test('routing refuses non-members and tools cannot post directly', { timeout: 15_000 }, async () => {
  const boot = await request('/api/bootstrap');
  const dm = boot.data.rooms.find((r) => r.type === 'dm');
  const dev = boot.data.rooms.find((r) => r.name === 'allchat-dev');
  const carol = boot.data.users.find((u) => u.handle === 'carol');

  const outsider = await request(`/api/rooms/${dm.id}/messages`, {
    method: 'POST',
    body: { authorId: carol.id, text: 'should not land' },
  });
  assert.equal(outsider.status, 403);

  const asTool = await request(`/api/rooms/${dev.id}/messages`, {
    method: 'POST',
    body: { authorId: boot.data.users.find((u) => u.handle === 'redis').id, text: 'fake output' },
  });
  assert.equal(asTool.status, 403);
});

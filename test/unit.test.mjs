import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAX_HOPS,
  isValidHandle,
  isSafeAgentUrl,
  sanitizeUser,
  shellQuote,
} from '../server/util.mjs';
import { extractMentions, planDispatch, stripMentions } from '../server/router.mjs';
import { parseModelRef, summarizeModels } from '../server/opencode.mjs';
import { runToolScript } from '../server/tool-runner.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const users = [
  {
    id: 'u_alice',
    handle: 'alice',
    displayName: 'Alice',
    kind: 'human',
    role: 'FE',
    agent: { enabled: true, trigger: 'mention', sessions: {} },
  },
  {
    id: 'u_bob',
    handle: 'bob',
    displayName: 'Bob',
    kind: 'human',
    role: 'BE',
    agent: { enabled: true, trigger: 'all', sessions: {} },
  },
  {
    id: 'u_dave',
    handle: 'dave',
    displayName: 'Dave',
    kind: 'human',
    role: 'Lead',
    agent: { enabled: false, trigger: 'off', sessions: {} },
  },
  {
    id: 'u_redis',
    handle: 'redis',
    displayName: 'Redis',
    kind: 'tool',
    tool: { command: 'true', cwd: PROJECT_ROOT, timeoutMs: 1000 },
  },
];

const room = {
  id: 'r_dev',
  name: 'dev',
  type: 'group',
  memberIds: users.map((u) => u.id),
};

function makeMessage(overrides = {}) {
  return {
    id: 'm_1',
    roomId: 'r_dev',
    authorId: 'u_alice',
    kind: 'human',
    text: 'hello',
    createdAt: Date.now(),
    mentions: [],
    parentId: null,
    depth: 0,
    chainId: 'c_1',
    responders: [],
    meta: {},
    ...overrides,
  };
}

test('extractMentions resolves handles, ignores code and emails', () => {
  const text = 'Hi @Alice and @bob, email me at x@alice.dev. `@redis PING` and\n```\n@redis GET k\n```\n@all';
  const result = extractMentions(text, users);
  assert.deepEqual(result.mentionedIds.sort(), ['u_alice', 'u_bob']);
  assert.equal(result.mentionAll, true);
  assert.deepEqual(result.unknownHandles, []);
});

test('extractMentions reports unknown handles and is case-insensitive', () => {
  const result = extractMentions('@nobody @REDIS ping', users);
  assert.deepEqual(result.mentionedIds, ['u_redis']);
  assert.deepEqual(result.unknownHandles, ['nobody']);
});

test('stripMentions leaves the command text intact', () => {
  assert.equal(stripMentions('@redis GET deploy:version', users), 'GET deploy:version');
  assert.equal(stripMentions('hey @alice @redis  SET a b', users), 'hey SET a b');
  assert.equal(stripMentions('mail me: x@alice.dev', users), 'mail me: x@alice.dev');
  assert.equal(stripMentions('@all standup now', users), 'standup now');
});

test('planDispatch sends explicit tool mentions to the executor', () => {
  const message = makeMessage({ text: '@redis PING', mentions: ['u_redis'] });
  const plan = planDispatch({ message, room, users });
  assert.equal(plan.toolJobs.length, 1);
  assert.equal(plan.toolJobs[0].user.id, 'u_redis');
  assert.equal(plan.agentJobs.length, 0); // alice authored it
});

test('planDispatch wakes a mentioned human agent', () => {
  const message = makeMessage({ authorId: 'u_bob', text: '@alice status?', mentions: ['u_alice'] });
  const plan = planDispatch({ message, room, users });
  assert.deepEqual(
    plan.agentJobs.map((j) => [j.user.id, j.reason]),
    [['u_alice', 'mention']],
  );
});

test('trigger=all reacts only to unaddressed human messages', () => {
  const unaddressed = makeMessage({ authorId: 'u_alice', text: 'morning' });
  let plan = planDispatch({ message: unaddressed, room, users });
  assert.ok(plan.agentJobs.some((j) => j.user.id === 'u_bob' && j.reason === 'trigger-all'));

  const addressed = makeMessage({ authorId: 'u_alice', text: '@dave look', mentions: ['u_dave'] });
  plan = planDispatch({ message: addressed, room, users });
  assert.ok(!plan.agentJobs.some((j) => j.user.id === 'u_bob'));
});

test('agent messages do not trigger broadcast agents', () => {
  const message = makeMessage({ authorId: 'u_alice', kind: 'agent', text: 'done', mentions: [] });
  const plan = planDispatch({ message, room, users });
  assert.equal(plan.agentJobs.length, 0);
});

test('tool output calls its agent back, but no one else', () => {
  const parent = makeMessage({
    id: 'm_agent',
    authorId: 'u_alice',
    kind: 'agent',
    depth: 1,
    text: '@redis GET deploy:version',
    responders: ['u_bob'],
  });
  const toolReply = makeMessage({
    id: 'm_tool',
    authorId: 'u_redis',
    kind: 'tool',
    depth: 2,
    parentId: parent.id,
    mentions: [],
    responders: ['u_bob', 'u_alice'],
  });
  const plan = planDispatch({ message: toolReply, room, users, parent });
  assert.deepEqual(
    plan.agentJobs.map((j) => [j.user.id, j.reason]),
    [['u_alice', 'tool-result']],
  );
});

test('once-per-chain responder dedupe and max hops', () => {
  const message = makeMessage({
    authorId: 'u_bob',
    text: '@alice again',
    mentions: ['u_alice'],
    responders: ['u_alice'],
  });
  assert.equal(planDispatch({ message, room, users }).agentJobs.length, 0);

  const deep = makeMessage({ depth: MAX_HOPS, text: '@alice', mentions: ['u_alice'] });
  const plan = planDispatch({ message: deep, room, users });
  assert.equal(plan.agentJobs.length, 0);
  assert.equal(plan.blockedBy, 'max-hops');
});

test('DMs wake the other human agent even without a mention', () => {
  const dm = { id: 'r_dm', name: 'dm', type: 'dm', memberIds: ['u_alice', 'u_bob'] };
  const message = makeMessage({ authorId: 'u_alice', text: 'hi', mentions: [] });
  const plan = planDispatch({ message, room: dm, users });
  assert.deepEqual(
    plan.agentJobs.map((j) => [j.user.id, j.reason]),
    [['u_bob', 'dm']],
  );
});

test('seed messages never dispatch', () => {
  const message = makeMessage({ meta: { seeded: true }, mentions: ['u_redis'] });
  const plan = planDispatch({ message, room, users });
  assert.equal(plan.toolJobs.length + plan.agentJobs.length, 0);
});

test('shellQuote survives quotes, spaces and metacharacters', () => {
  const value = `a'b "c" ; rm -rf / && $(echo x)`;
  const quoted = shellQuote(value);
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"));
  assert.ok(quoted.includes(`'\\''`));
});

test('runToolScript passes ALLCHAT_COMMAND and honours the timeout', async () => {
  const toolUser = {
    id: 't_echo',
    kind: 'tool',
    tool: {
      command: `node -e "process.stdout.write(process.env.ALLCHAT_COMMAND)"`,
      cwd: PROJECT_ROOT,
      timeoutMs: 4000,
    },
  };
  const result = await runToolScript({
    toolUser,
    commandText: 'GET deploy:version',
    fullMessage: '@echo GET deploy:version',
    room: { id: 'r', name: 'test' },
    fromUser: { id: 'u', handle: 'tester' },
    projectRoot: PROJECT_ROOT,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'GET deploy:version');

  const slow = {
    ...toolUser,
    tool: { ...toolUser.tool, command: 'sleep 5', timeoutMs: 250 },
  };
  const timed = await runToolScript({
    toolUser: slow,
    commandText: '',
    fullMessage: '',
    room: { id: 'r', name: 'test' },
    fromUser: { id: 'u', handle: 'tester' },
    projectRoot: PROJECT_ROOT,
  });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.exitCode, 124);
});

test('template placeholders are shell-quoted', async () => {
  const toolUser = {
    id: 't_tpl',
    kind: 'tool',
    tool: {
      command: `node -e "process.stdout.write(process.argv[1])" {command}`,
      cwd: PROJECT_ROOT,
      timeoutMs: 4000,
    },
  };
  const result = await runToolScript({
    toolUser,
    commandText: `x'; touch /tmp/should-not-exist; #`,
    fullMessage: '',
    room: { id: 'r', name: 'test' },
    fromUser: { id: 'u', handle: 'tester' },
    projectRoot: PROJECT_ROOT,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, `x'; touch /tmp/should-not-exist; #`);
});

test('validation helpers', () => {
  assert.equal(isValidHandle('alice'), true);
  assert.equal(isValidHandle('a'), false);
  assert.equal(isValidHandle('Alice'), false);
  assert.equal(isSafeAgentUrl('http://127.0.0.1:1234'), true);
  assert.equal(isSafeAgentUrl('file:///etc/passwd'), false);
  assert.equal(isSafeAgentUrl('http://169.254.169.254/latest/meta-data'), false);

  const sanitized = sanitizeUser({
    id: 'u',
    handle: 'u',
    displayName: 'U',
    kind: 'human',
    agent: { enabled: true, password: 'secret', sessions: { r1: 'ses_1' } },
  });
  assert.equal(sanitized.agent.password, undefined);
  assert.equal(sanitized.agent.sessions, undefined);
  assert.equal(sanitized.agent.hasPassword, true);
});

test('model refs and summaries', () => {
  assert.deepEqual(parseModelRef('deepseek/deepseek-flash'), {
    providerID: 'deepseek',
    id: 'deepseek-flash',
  });
  assert.equal(parseModelRef(''), null);
  const summary = summarizeModels([
    {
      providerID: 'p',
      modelID: 'm',
      name: 'Model',
      status: 'active',
      variants: [{ id: 'low' }],
    },
  ]);
  assert.equal(summary[0].id, 'p/m');
  assert.deepEqual(summary[0].variants, ['low']);
});

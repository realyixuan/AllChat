import { now } from './util.mjs';

const HOUR = 3_600_000;

function agentConfig({ opencode, directory, trigger = 'mention', enabled = true }) {
  return {
    enabled,
    url: opencode?.url || '',
    username: opencode?.username || 'opencode',
    password: opencode?.password || '',
    model: null,
    agentID: null,
    directory: directory || null,
    trigger,
    sessions: {},
  };
}

/**
 * Build the demo dataset: a five-person product team, three tools, two groups and
 * one DM, plus a short seeded conversation that exercises every message style.
 */
export function createSeed({ projectRoot, opencode = null }) {
  const t = now();
  const users = [
    {
      id: 'u_alice',
      handle: 'alice',
      displayName: 'Alice Chen',
      kind: 'human',
      role: 'Frontend Engineer',
      description: 'Owns the web client and design system.',
      avatar: { emoji: '🦊', color: '#7c5cff' },
      status: 'online',
      createdAt: t - 30 * 24 * HOUR,
      agent: agentConfig({ opencode, directory: projectRoot, trigger: 'mention' }),
    },
    {
      id: 'u_bob',
      handle: 'bob',
      displayName: 'Bob Li',
      kind: 'human',
      role: 'Backend Engineer',
      description: 'APIs, search, and the deploy pipeline.',
      avatar: { emoji: '🐼', color: '#2f80ed' },
      status: 'online',
      createdAt: t - 30 * 24 * HOUR,
      agent: agentConfig({ opencode, directory: projectRoot, trigger: 'mention' }),
    },
    {
      id: 'u_carol',
      handle: 'carol',
      displayName: 'Carol Wu',
      kind: 'human',
      role: 'QA Engineer',
      description: 'Release quality and test automation.',
      avatar: { emoji: '🐧', color: '#f2994a' },
      status: 'online',
      createdAt: t - 28 * 24 * HOUR,
      agent: agentConfig({ opencode, directory: projectRoot, trigger: 'mention' }),
    },
    {
      id: 'u_dave',
      handle: 'dave',
      displayName: 'Dave Park',
      kind: 'human',
      role: 'Team Lead',
      description: 'Keeps the release train on time.',
      avatar: { emoji: '🦉', color: '#27ae60' },
      status: 'away',
      createdAt: t - 32 * 24 * HOUR,
      agent: agentConfig({ opencode, directory: projectRoot, trigger: 'off' }),
    },
    {
      id: 'u_iris',
      handle: 'iris',
      displayName: 'Iris Zhou',
      kind: 'human',
      role: 'IT Operations',
      description: 'Hosts, deployments, and on-call.',
      avatar: { emoji: '🐳', color: '#eb5757' },
      status: 'online',
      createdAt: t - 26 * 24 * HOUR,
      agent: agentConfig({ opencode, directory: projectRoot, trigger: 'mention' }),
    },
    {
      id: 'u_redis',
      handle: 'redis',
      displayName: 'Redis',
      kind: 'tool',
      role: 'Tool · Key-value store',
      description: 'Query and update the team Redis instance.',
      avatar: { emoji: '🧰', color: '#d63b2f' },
      status: 'online',
      createdAt: t - 20 * 24 * HOUR,
      tool: {
        command: 'node tools/redis-tool.mjs',
        cwd: projectRoot,
        timeoutMs: 15_000,
        description: 'Redis on 127.0.0.1:6379. Try: GET deploy:version, KEYS *, HGETALL team:oncall.',
      },
    },
    {
      id: 'u_ops',
      handle: 'ops',
      displayName: 'Ops',
      kind: 'tool',
      role: 'Tool · Host operations',
      description: 'Read-only host checks: uptime, disk, memory, ports.',
      avatar: { emoji: '🖥️', color: '#4f4f4f' },
      status: 'online',
      createdAt: t - 20 * 24 * HOUR,
      tool: {
        command: 'node tools/ops-tool.mjs',
        cwd: projectRoot,
        timeoutMs: 15_000,
        description: 'Try: uptime, disk, mem, ports, ping 1.1.1.1.',
      },
    },
    {
      id: 'u_ci',
      handle: 'ci',
      displayName: 'CI',
      kind: 'tool',
      role: 'Tool · Build pipeline',
      description: 'Mock CI/CD pipeline for the demo.',
      avatar: { emoji: '🚦', color: '#9b51e0' },
      status: 'online',
      createdAt: t - 20 * 24 * HOUR,
      tool: {
        command: 'node tools/ci-tool.mjs',
        cwd: projectRoot,
        timeoutMs: 15_000,
        description: 'Try: status, build main, deploy staging.',
      },
    },
  ];

  const rooms = [
    {
      id: 'r_dev',
      name: 'allchat-dev',
      type: 'group',
      topic: 'Product team · ships the web app',
      memberIds: users.map((u) => u.id),
      createdBy: 'u_dave',
      createdAt: t - 21 * 24 * HOUR,
      updatedAt: t - 2 * HOUR,
    },
    {
      id: 'r_release',
      name: 'release-room',
      type: 'group',
      topic: 'Release 2.4.1 · freeze at 18:00',
      memberIds: ['u_dave', 'u_alice', 'u_bob', 'u_carol', 'u_iris', 'u_ci', 'u_redis'],
      createdBy: 'u_dave',
      createdAt: t - 6 * 24 * HOUR,
      updatedAt: t - 5 * HOUR,
    },
    {
      id: 'r_dm_alice_bob',
      name: 'Alice Chen & Bob Li',
      type: 'dm',
      topic: 'Direct message',
      memberIds: ['u_alice', 'u_bob'],
      createdBy: 'u_alice',
      createdAt: t - 10 * 24 * HOUR,
      updatedAt: t - 3 * HOUR,
    },
  ];

  function msg(roomId, authorId, text, minuteOffset, extra = {}) {
    return {
      id: `m_seed_${roomId}_${minuteOffset}_${authorId}`,
      roomId,
      authorId,
      kind: extra.kind || 'human',
      text,
      createdAt: t - minuteOffset * 60_000,
      mentions: [],
      parentId: null,
      depth: 0,
      chainId: `c_seed_${roomId}_${minuteOffset}`,
      responders: [],
      meta: { seeded: true, ...(extra.meta || {}) },
    };
  }

  const messages = {
    r_dev: [
      msg('r_dev', 'u_dave', 'Morning team. **Release 2.4.1** freeze is at 18:00 today.', 185),
      msg('r_dev', 'u_iris', 'Hosts are patched. `api-01` and `api-02` are on the new kernel.', 170, {
        kind: 'human',
      }),
      msg('r_dev', 'u_bob', 'Staging search is slower than usual. Carol, can you reproduce?', 142),
      msg('r_dev', 'u_carol', 'Yes — p95 went from 240 ms to 1.8 s after the index rebuild. Writing it up.', 138),
      msg('r_dev', 'u_alice', 'I can ship the empty-state banner while you dig in. @redis GET deploy:version', 120, {
        kind: 'human',
      }),
      msg('r_dev', 'u_redis', 'v2.4.0', 119, {
        kind: 'tool',
        meta: { tool: { command: 'GET deploy:version', exitCode: 0, durationMs: 8 } },
      }),
      msg('r_dev', 'u_bob', 'Agent is looking at the index size now.\n\n| env | p95 |\n|---|---|\n| prod | 260 ms |\n| staging | 1.8 s |', 96),
      msg('r_dev', 'u_bob', 'Staging p95 is **1.8 s** because the rebuild left the optimizer stats stale. `ANALYZE` is running; should be back under 300 ms in ~10 minutes.', 94, {
        kind: 'agent',
        meta: { viaAgent: true, agentName: 'Bob’s agent', model: { providerID: 'deepseek', modelID: 'deepseek-flash' } },
      }),
      msg('r_dev', 'u_alice', 'Makes sense. I’ll take the banner and the release note entry.', 70),
      msg('r_dev', 'u_carol', 'Regression suite is green except the search latency check. Re-running after ANALYZE.', 35),
    ],
    r_release: [
      msg('r_release', 'u_dave', 'Checklist for 2.4.1 is pinned in the wiki. Only blocker: search p95.', 300),
      msg('r_release', 'u_bob', 'ANALYZE is running on staging. @ci status', 240),
      msg('r_release', 'u_ci', 'pipeline **#482** · main · ✅ passed in 6m12s\n- build ✅\n- unit ✅ (1,204)\n- e2e ✅ (86)\n- image pushed ✅', 239, {
        kind: 'tool',
        meta: { tool: { command: 'status', exitCode: 0, durationMs: 12 } },
      }),
      msg('r_release', 'u_iris', 'Once staging is green I’ll promote the image. @ops disk', 180),
      msg('r_release', 'u_ops', '`/dev/sda1`  61% used (412G / 720G) · `/data` 38% used', 179, {
        kind: 'tool',
        meta: { tool: { command: 'disk', exitCode: 0, durationMs: 25 } },
      }),
    ],
    r_dm_alice_bob: [
      msg('r_dm_alice_bob', 'u_alice', 'Do you have the API schema for the new filter endpoint?', 210),
      msg('r_dm_alice_bob', 'u_bob', 'Pushing it now. `GET /api/v2/filters?scope=team` — response is `{ items, cursor }`.', 205),
      msg('r_dm_alice_bob', 'u_alice', 'Perfect, wiring the picker against it.', 190),
    ],
  };

  return {
    version: 1,
    meta: {
      createdAt: t,
      name: 'AllChat demo workspace',
      seedVersion: 1,
      opencodeDetected: Boolean(opencode),
    },
    users,
    rooms,
    messages,
  };
}

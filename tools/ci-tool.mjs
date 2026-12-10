#!/usr/bin/env node
/**
 * Mock CI/CD tool participant. Persists lightweight state in data/ci-state.json
 * so builds/deploys feel real across messages.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(process.env.ALLCHAT_DATA_DIR || path.join(__dirname, '..', 'data'));
const STATE_FILE = path.join(DATA_DIR, 'ci-state.json');

const HELP = `### CI tool
Mock pipeline for the demo. Usage: \`@ci <command>\`.

| Command | Example |
|---|---|
| status | \`@ci status\` |
| queue | \`@ci queue\` |
| build | \`@ci build main\` |
| deploy | \`@ci deploy staging\` |
| logs | \`@ci logs last\` |`;

function tokenize(input) {
  return input.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((t) => t.replace(/^['"]|['"]$/g, '')) || [];
}

async function loadState() {
  try {
    return JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
  } catch {
    return {
      nextBuild: 482,
      builds: [
        { id: 481, branch: 'main', status: 'passed', duration: '5m48s', finishedAt: Date.now() - 3 * 3600_000 },
        { id: 480, branch: 'release/2.4', status: 'passed', duration: '6m02s', finishedAt: Date.now() - 8 * 3600_000 },
      ],
      deployments: [
        { env: 'staging', build: 481, status: 'success', at: Date.now() - 2.5 * 3600_000 },
        { env: 'production', build: 479, status: 'success', at: Date.now() - 26 * 3600_000 },
      ],
      queue: [],
    };
  }
}

async function saveState(state) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
}

function ago(ts) {
  const mins = Math.round((Date.now() - ts) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  return `${Math.round(mins / 60)} h ago`;
}

function statusReport(state) {
  const last = state.builds[0];
  const lastDeploy = state.deployments[0];
  return [
    `**Pipeline #${last?.id ?? '—'}** · \`${last?.branch ?? 'main'}\` · ${last?.status === 'passed' ? '✅ passed' : '❌ failed'} in ${last?.duration ?? '—'} (${ago(last?.finishedAt ?? Date.now())})`,
    '',
    '| stage | result |',
    '|---|---|',
    '| build | ✅ |',
    '| unit | ✅ 1,204 tests |',
    '| e2e | ✅ 86 tests |',
    '| image push | ✅ |',
    '',
    `Last deploy: **${lastDeploy?.env ?? '—'}** ← #${lastDeploy?.build ?? '—'} (${ago(lastDeploy?.at ?? Date.now())})`,
    state.queue.length ? `Queue: ${state.queue.map((b) => `#${b.id}`).join(', ')}` : 'Queue: empty',
  ].join('\n');
}

async function main() {
  const raw = (process.env.ALLCHAT_COMMAND || '').trim();
  const [commandRaw, arg] = tokenize(raw);
  const command = (commandRaw || 'status').toLowerCase();
  const state = await loadState();

  switch (command) {
    case 'help':
      console.log(HELP);
      return;
    case 'status':
      console.log(statusReport(state));
      return;
    case 'queue':
      console.log(
        state.queue.length
          ? state.queue.map((b) => `- #${b.id} \`${b.branch}\` (${b.status})`).join('\n')
          : 'Queue is empty.',
      );
      return;
    case 'build': {
      const branch = arg || 'main';
      if (!/^[a-zA-Z0-9._/-]+$/.test(branch)) throw new Error('Invalid branch name.');
      const build = {
        id: state.nextBuild++,
        branch,
        status: 'passed',
        duration: `${4 + Math.floor(Math.random() * 4)}m${String(Math.floor(Math.random() * 60)).padStart(2, '0')}s`,
        finishedAt: Date.now(),
      };
      state.builds.unshift(build);
      state.builds = state.builds.slice(0, 20);
      await saveState(state);
      console.log(
        `Started build **#${build.id}** on \`${branch}\`.\n\n✅ Passed in ${build.duration} · 1,204 unit · 86 e2e · image pushed.`,
      );
      return;
    }
    case 'deploy': {
      const env = (arg || 'staging').toLowerCase();
      if (!['staging', 'production', 'dev'].includes(env)) {
        throw new Error('Environment must be staging, production or dev.');
      }
      if (env === 'production') {
        console.log('⛔ Production deploys need a human approval. Ask @dave to approve the release.');
        return;
      }
      const build = state.builds[0];
      state.deployments.unshift({ env, build: build.id, status: 'success', at: Date.now() });
      await saveState(state);
      console.log(`🚀 Deployed **#${build.id}** (\`${build.branch}\`) to **${env}** · health check passed.`);
      return;
    }
    case 'logs': {
      const which = arg || 'last';
      const build = which === 'last' ? state.builds[0] : state.builds.find((b) => String(b.id) === which);
      if (!build) throw new Error(`No build "${which}". Try @ci status.`);
      console.log(
        [
          `\`\`\``,
          `build #${build.id}  branch=${build.branch}  status=${build.status}`,
          `[1/5] install      ok   11.2s`,
          `[2/5] typecheck    ok    8.4s`,
          `[3/5] unit tests   ok   42.1s  (1204 passed)`,
          `[4/5] e2e tests    ok   96.3s  (86 passed)`,
          `[5/5] image push   ok   18.7s`,
          `\`\`\``,
        ].join('\n'),
      );
      return;
    }
    default:
      console.error(`Unknown CI command "${command}". Try \`@ci help\`.`);
      process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

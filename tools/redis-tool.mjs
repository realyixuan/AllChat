#!/usr/bin/env node
/**
 * Redis tool participant.
 *
 * Receives the command text in ALLCHAT_COMMAND (e.g. "GET deploy:version"),
 * validates it against a read/write allowlist, and runs it against a dedicated
 * Redis database (db 15 by default) so the demo never touches app data.
 */
import { spawn } from 'node:child_process';

const HOST = process.env.REDIS_HOST || '127.0.0.1';
const PORT = process.env.REDIS_PORT || '6379';
const DB = process.env.REDIS_DB || '15';

const ALLOWED = new Set([
  'PING', 'ECHO', 'GET', 'MGET', 'SET', 'SETNX', 'DEL', 'EXISTS', 'TYPE', 'TTL', 'PTTL',
  'EXPIRE', 'PERSIST', 'INCR', 'DECR', 'INCRBY', 'DECRBY', 'KEYS', 'SCAN', 'DBSIZE',
  'HGET', 'HMGET', 'HSET', 'HGETALL', 'HKEYS', 'HVALS', 'HLEN', 'HDEL', 'HEXISTS',
  'LLEN', 'LPUSH', 'RPUSH', 'LPOP', 'RPOP', 'LRANGE', 'LINDEX',
  'SADD', 'SREM', 'SMEMBERS', 'SISMEMBER', 'SCARD',
  'ZADD', 'ZRANGE', 'ZSCORE', 'ZCARD', 'ZREM',
  'INFO', 'TIME', 'RANDOMKEY',
]);

const FORBIDDEN = /(FLUSH|CONFIG|SHUTDOWN|DEBUG|EVAL|SCRIPT|MONITOR|SAVE|BGSAVE|REPLICAOF|SLAVEOF|CLUSTER|ACL|MODULE|MIGRATE|RESTORE|RESET)/i;

const HELP = `### Redis tool
Usage: \`@redis <command>\` — runs against db ${DB} on ${HOST}:${PORT}.

| Command | Example |
|---|---|
| GET / SET | \`@redis GET deploy:version\` · \`@redis SET deploy:version v2.4.1\` |
| Hash | \`@redis HGETALL team:oncall\` |
| Keys | \`@redis KEYS *\` |
| Counters | \`@redis INCR queue:depth\` |
| TTL | \`@redis TTL release:window\` |

Demo keys are seeded on first use. Destructive/admin commands are blocked.`;

function tokenize(input) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const char of input) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function redis(args, { timeoutMs = 6_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('redis-cli', ['-h', HOST, '-p', PORT, '-n', DB, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: error.message, code: 127 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
  });
}

async function ensureSeed() {
  const check = await redis(['PING']);
  if (check.code !== 0) {
    throw new Error(
      `Redis is not reachable at ${HOST}:${PORT}. Start it with \`redis-server --daemonize yes\` or set REDIS_HOST/REDIS_PORT.`,
    );
  }
  const seed = [
    ['deploy:version', 'v2.4.0'],
    ['deploy:env', 'staging'],
    ['build:status', 'passing'],
    ['build:number', '482'],
    ['feature:search_v2', 'true'],
    ['queue:depth', '3'],
    ['incident:open', '0'],
    ['release:window', '18:00-19:30 UTC'],
  ];
  await Promise.all(seed.map(([key, value]) => redis(['SET', key, value, 'NX'])));
  const exists = await redis(['EXISTS', 'team:oncall']);
  if (exists.stdout.trim() === '0') {
    await redis(['HSET', 'team:oncall', 'primary', 'iris', 'backup', 'bob', 'escalation', 'dave']);
  }
}

function formatResult(command, out) {
  const trimmed = out.trim();
  if (command === 'HGETALL' && trimmed) {
    const lines = trimmed.split('\n').filter((line) => line !== '');
    const rows = [];
    for (let i = 0; i < lines.length; i += 2) {
      rows.push(`${lines[i]} = ${lines[i + 1] ?? ''}`);
    }
    return rows.join('\n');
  }
  if (command === 'KEYS' || command === 'SMEMBERS') {
    const lines = trimmed.split('\n').filter(Boolean);
    return lines.length ? lines.map((line) => `- \`${line}\``).join('\n') : '(empty)';
  }
  if (command === 'PING' && trimmed === 'PONG') return 'PONG — Redis is alive.';
  return trimmed || '(empty)';
}

async function main() {
  const raw = (process.env.ALLCHAT_COMMAND || '').trim();
  if (!raw || /^help\??$/i.test(raw)) {
    console.log(HELP);
    return;
  }

  const tokens = tokenize(raw);
  const command = (tokens[0] || '').toUpperCase();

  if (FORBIDDEN.test(command) || !ALLOWED.has(command)) {
    console.error(
      `Command "${command}" is not allowed by the AllChat Redis tool. Try \`@redis help\` for the supported set.`,
    );
    process.exitCode = 2;
    return;
  }

  await ensureSeed();
  const result = await redis(tokens);
  if (result.code !== 0) {
    console.error(result.stderr.trim() || `redis-cli exited with ${result.code}`);
    process.exitCode = result.code;
    return;
  }
  const rendered = formatResult(command, result.stdout);
  console.log(rendered);
  if (/^INFO$/i.test(command)) {
    const used = /used_memory_human:([^\r\n]+)/.exec(result.stdout)?.[1];
    const clients = /connected_clients:([^\r\n]+)/.exec(result.stdout)?.[1];
    if (used || clients) console.log(`\n_memory ${used || '?'} · clients ${clients || '?'}_`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

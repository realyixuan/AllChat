#!/usr/bin/env node
/**
 * Host operations tool participant. Read-only allowlist: uptime, disk, memory,
 * load, ports, process list, service status and a safe ping.
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const HELP = `### Ops tool
Read-only host checks. Usage: \`@ops <command>\`.

| Command | What it returns |
|---|---|
| \`uptime\` | uptime + load average |
| \`disk [path]\` | filesystem usage |
| \`mem\` | memory usage |
| \`load\` | load average |
| \`ports\` | listening TCP ports |
| \`ps\` | top processes by CPU |
| \`services [name]\` | active systemd services |
| \`ping <host>\` | 2 ICMP probes |
| \`date\` / \`hostname\` / \`whoami\` | basics |`;

function tokenize(input) {
  return input.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map((t) => t.replace(/^['"]|['"]$/g, '')) || [];
}

async function run(file, args, timeout = 8_000) {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, { timeout, maxBuffer: 1_000_000 });
    return (stdout || stderr || '').trim();
  } catch (error) {
    return (error.stdout || error.stderr || error.message || 'command failed').toString().trim();
  }
}

function memReport() {
  const total = os.totalmem();
  const free = os.freemem();
  const used = total - free;
  const pct = Math.round((used / total) * 100);
  const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
  return [
    `Memory **${pct}%** used`,
    '',
    '| | |',
    '|---|---|',
    `| total | ${gb(total)} |`,
    `| used | ${gb(used)} |`,
    `| free | ${gb(free)} |`,
  ].join('\n');
}

function uptimeReport() {
  const seconds = os.uptime();
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const load = os.loadavg().map((n) => n.toFixed(2)).join(', ');
  return [
    `**${days}d ${hours}h ${mins}m** uptime on \`${os.hostname()}\``,
    '',
    `Load average: **${load}** · ${os.cpus().length} vCPU · ${os.platform()} ${os.release()}`,
  ].join('\n');
}

async function main() {
  const raw = (process.env.ALLCHAT_COMMAND || '').trim();
  const tokens = tokenize(raw);
  const command = (tokens[0] || 'help').toLowerCase();
  const arg = tokens[1];

  switch (command) {
    case 'help':
      console.log(HELP);
      return;
    case 'uptime':
      console.log(uptimeReport());
      return;
    case 'mem':
    case 'memory':
      console.log(memReport());
      return;
    case 'load':
      console.log(`Load average **${os.loadavg().map((n) => n.toFixed(2)).join(', ')}** across ${os.cpus().length} vCPU.`);
      return;
    case 'disk': {
      const target = arg && arg.startsWith('/') ? arg : '/';
      const out = await run('df', ['-h', target]);
      console.log(`\`\`\`\n${out}\n\`\`\``);
      return;
    }
    case 'ports': {
      let out = await run('ss', ['-ltn']);
      if (!out || out.includes('not found')) out = await run('netstat', ['-ltn']);
      console.log(`\`\`\`\n${out.split('\n').slice(0, 16).join('\n')}\n\`\`\``);
      return;
    }
    case 'ps': {
      const out = await run('ps', ['-eo', 'pid,comm,%cpu,%mem', '--sort=-%cpu']);
      const lines = out.split('\n');
      console.log(`\`\`\`\n${[lines[0], ...lines.slice(1, 9)].join('\n')}\n\`\`\``);
      return;
    }
    case 'services': {
      if (!arg) {
        const out = await run('systemctl', ['list-units', '--type=service', '--state=running', '--no-pager', '--no-legend']);
        console.log(`\`\`\`\n${out.split('\n').slice(0, 12).join('\n')}\n\`\`\``);
        return;
      }
      if (!/^[a-zA-Z0-9_.@-]+$/.test(arg)) {
        throw new Error('Invalid service name.');
      }
      const state = await run('systemctl', ['is-active', arg]);
      console.log(`\`${arg}\` is **${state || 'unknown'}**.`);
      return;
    }
    case 'ping': {
      if (!arg || !/^[a-zA-Z0-9.-]+$/.test(arg)) throw new Error('Usage: @ops ping <hostname-or-ip>');
      const out = await run('ping', ['-c', '2', '-W', '2', arg], 9_000);
      console.log(`\`\`\`\n${out}\n\`\`\``);
      return;
    }
    case 'date':
      console.log(`Host time: **${new Date().toString()}**`);
      return;
    case 'hostname':
      console.log(`\`${os.hostname()}\``);
      return;
    case 'whoami':
      console.log(`\`${os.userInfo().username}\``);
      return;
    default:
      console.error(`Unknown ops command "${command}". Try \`@ops help\`.`);
      process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});

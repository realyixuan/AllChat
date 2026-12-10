import { spawn } from 'node:child_process';
import { DEFAULT_TOOL_TIMEOUT, MAX_TOOL_OUTPUT, shellQuote, stripAnsi, truncate } from './util.mjs';

const TEMPLATE_VARS = ['command', 'message', 'room', 'roomId', 'from', 'fromId'];

/**
 * Execute a tool participant's configured script.
 *
 * The command text is primarily delivered through ALLCHAT_* environment variables.
 * Templates may also interpolate shell-quoted values with {command}, {message},
 * {room}, {roomId}, {from}, {fromId}.
 */
export async function runToolScript({
  toolUser,
  commandText,
  fullMessage,
  room,
  fromUser,
  projectRoot,
}) {
  const tool = toolUser?.tool || {};
  const template = String(tool.command || '').trim();
  if (!template) {
    return {
      command: commandText,
      stdout: '',
      stderr: 'This tool has no command configured.',
      exitCode: 127,
      durationMs: 0,
      timedOut: false,
    };
  }

  const vars = {
    command: commandText ?? '',
    message: fullMessage ?? '',
    room: room?.name ?? '',
    roomId: room?.id ?? '',
    from: fromUser?.handle ?? '',
    fromId: fromUser?.id ?? '',
  };

  const hasTemplateVar = TEMPLATE_VARS.some((key) => template.includes(`{${key}}`));
  const shellCommand = hasTemplateVar
    ? template.replace(/\{(command|message|room|roomId|from|fromId)\}/g, (_m, key) =>
        shellQuote(vars[key]),
      )
    : template;

  const cwd = tool.cwd || projectRoot;
  const timeoutMs = Number(tool.timeoutMs) > 0 ? Number(tool.timeoutMs) : DEFAULT_TOOL_TIMEOUT;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;

    const finish = (exitCode, extra = {}) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const cleanOut = truncate(stripAnsi(stdout).trim(), MAX_TOOL_OUTPUT);
      const cleanErr = truncate(stripAnsi(stderr).trim(), MAX_TOOL_OUTPUT);
      resolve({
        command: commandText,
        stdout: cleanOut.text,
        stderr: cleanErr.text,
        exitCode,
        durationMs: Date.now() - startedAt,
        timedOut,
        ...extra,
      });
    };

    let child;
    try {
      child = spawn('/bin/bash', ['-lc', shellCommand], {
        cwd,
        env: {
          ...process.env,
          ALLCHAT_COMMAND: vars.command,
          ALLCHAT_MESSAGE: vars.message,
          ALLCHAT_ROOM: vars.room,
          ALLCHAT_ROOM_ID: vars.roomId,
          ALLCHAT_FROM: vars.from,
          ALLCHAT_FROM_ID: vars.fromId,
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish(127, { stderr: error.message });
      return;
    }

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_TOOL_OUTPUT * 2) stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_TOOL_OUTPUT * 2) stderr += chunk.toString();
    });
    child.on('error', (error) => finish(127, { stderr: error.message }));

    timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    }, timeoutMs);

    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(124, { stderr: `Tool timed out after ${timeoutMs} ms.` });
      } else if (signal) {
        finish(137, { stderr: `Tool killed by ${signal}.` });
      } else {
        finish(code ?? 0);
      }
    });
  });
}

/** Render the tool result as the message text posted into the room. */
export function formatToolOutput(result) {
  const parts = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) parts.push(`${result.stdout ? '\n' : ''}${result.stderr}`);
  if (!parts.length) parts.push(result.exitCode === 0 ? '(no output)' : '(failed with no output)');
  return parts.join('\n');
}

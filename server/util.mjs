import { randomBytes } from 'node:crypto';

export const MAX_HOPS = Number.parseInt(process.env.ALLCHAT_MAX_HOPS || '4', 10) || 4;
export const MAX_TOOL_OUTPUT = 16_000;
export const DEFAULT_TOOL_TIMEOUT = 20_000;

export function id(prefix) {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

export function now() {
  return Date.now();
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Quote a value for safe interpolation into a POSIX shell command. */
export function shellQuote(value) {
  const str = String(value ?? '');
  if (str === '') return "''";
  return `'${str.replace(/'/g, `'\\''`)}'`;
}

export function truncate(value, max = MAX_TOOL_OUTPUT) {
  const str = String(value ?? '');
  if (str.length <= max) return { text: str, truncated: false };
  return {
    text: `${str.slice(0, max)}\n… [truncated ${str.length - max} characters]`,
    truncated: true,
  };
}

/** Remove ANSI colour/control sequences so tool output renders cleanly. */
export function stripAnsi(value) {
  // eslint-disable-next-line no-control-regex
  return String(value ?? '').replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '');
}

export function asString(value, max = 4000) {
  if (typeof value !== 'string') return '';
  return value.slice(0, max);
}

export function isValidHandle(handle) {
  return typeof handle === 'string' && /^[a-z0-9][a-z0-9_-]{1,31}$/.test(handle);
}

export function isValidHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Refuse obvious SSRF targets (cloud metadata / link-local). Loopback and LAN are
 * allowed on purpose: agents usually run on the same host or nearby.
 */
export function isSafeAgentUrl(value) {
  if (!isValidHttpUrl(value)) return false;
  const host = new URL(value).hostname.toLowerCase();
  if (['169.254.169.254', 'metadata.google.internal', 'fd00:ec2::254'].includes(host)) {
    return false;
  }
  if (host.startsWith('169.254.')) return false;
  return true;
}

/** Strip credentials and per-room session ids before sending a user to a client. */
export function sanitizeUser(user) {
  if (!user) return null;
  const { agent, tool, ...rest } = user;
  const out = { ...rest };
  if (agent) {
    const { password, sessions, ...agentRest } = agent;
    out.agent = {
      ...agentRest,
      hasPassword: Boolean(password),
      sessionCount: sessions ? Object.keys(sessions).length : 0,
    };
  }
  if (tool) out.tool = { ...tool };
  return out;
}

export function sanitizeUsers(users) {
  return users.map(sanitizeUser);
}

export function publicError(message, status = 400, extra = {}) {
  return { error: { status, message, ...extra } };
}

import { MAX_HOPS } from './util.mjs';

const MENTION_RE = /(^|[^\w@/])@([a-z0-9][a-z0-9_-]{0,31})/gi;
const ALL_TOKENS = new Set(['all', 'everyone', 'channel', 'here']);

/**
 * Blank out fenced and inline code so `@name` inside code is not a mention.
 * Length is preserved so indices stay meaningful to callers that care.
 */
export function stripCode(text) {
  return String(text ?? '')
    .replace(/```[\s\S]*?```/g, (m) => ' '.repeat(m.length))
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
}

/** Collect handles in a message and resolve them to participant ids. */
export function extractMentions(text, users) {
  const scan = stripCode(text);
  const byHandle = new Map(users.map((u) => [u.handle.toLowerCase(), u]));
  const mentionedIds = new Set();
  const unknownHandles = new Set();
  let mentionAll = false;
  let match;
  MENTION_RE.lastIndex = 0;
  while ((match = MENTION_RE.exec(scan))) {
    const handle = match[2].toLowerCase();
    if (ALL_TOKENS.has(handle)) {
      mentionAll = true;
      continue;
    }
    const user = byHandle.get(handle);
    if (user) mentionedIds.add(user.id);
    else unknownHandles.add(handle);
  }
  return {
    mentionedIds: [...mentionedIds],
    mentionAll,
    unknownHandles: [...unknownHandles],
  };
}

/**
 * Remove addressed mentions from text, leaving the actual command. Used to turn
 * "@redis GET deploy:version" into "GET deploy:version".
 */
export function stripMentions(text, users) {
  const known = new Set(users.map((u) => u.handle.toLowerCase()));
  return String(text ?? '')
    .replace(MENTION_RE, (full, prefix, handle) => {
      const lowered = handle.toLowerCase();
      if (ALL_TOKENS.has(lowered) || known.has(lowered)) return prefix;
      return full;
    })
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/g, '')
    .trim();
}

export function isAgentEligible(user) {
  return Boolean(user && user.kind === 'human' && user.agent && user.agent.enabled && user.agent.trigger !== 'off');
}

/**
 * Server-authoritative dispatch plan for a freshly stored message.
 * Returns the tools to execute and the agents to notify. No side effects.
 */
export function planDispatch({ message, room, users, parent = null, maxHops = MAX_HOPS }) {
  const plan = { agentJobs: [], toolJobs: [], blockedBy: null };
  if (!message || !room || message.kind === 'system') return plan;
  if (message.meta?.seeded) return plan;
  if (message.depth >= maxHops) {
    plan.blockedBy = 'max-hops';
    return plan;
  }

  const byId = new Map(users.map((u) => [u.id, u]));
  const explicit = new Set(message.mentions || []);
  const responders = new Set(message.responders || []);
  const isToolResult = message.kind === 'tool';
  const isAgentMessage = message.kind === 'agent';

  for (const memberId of room.memberIds) {
    if (memberId === message.authorId) continue;
    const member = byId.get(memberId);
    if (!member) continue;

    if (member.kind === 'tool') {
      if (explicit.has(member.id)) {
        plan.toolJobs.push({ user: member, reason: 'mention' });
      }
      continue;
    }

    if (member.kind !== 'human') continue;
    if (!isAgentEligible(member)) continue;

    const isToolCallback = Boolean(
      isToolResult && parent && parent.kind === 'agent' && parent.authorId === member.id,
    );

    // A tool result only concerns the agent that called the tool.
    if (isToolResult && !isToolCallback) continue;
    // Agents never broadcast-storm on other agents' messages.
    if (isAgentMessage && !explicit.has(member.id) && !isToolCallback) continue;
    // Each participant gets at most one turn per chain, except consuming a tool result.
    if (responders.has(member.id) && !isToolCallback) continue;

    let reason = null;
    if (isToolCallback) reason = 'tool-result';
    else if (explicit.has(member.id)) reason = 'mention';
    else if (!explicit.size && message.kind === 'human' && room.type === 'dm') {
      reason = 'dm';
    } else if (!explicit.size && message.kind === 'human' && member.agent.trigger === 'all') {
      reason = 'trigger-all';
    }

    if (reason) plan.agentJobs.push({ user: member, reason });
  }

  return plan;
}

/** Is this participant addressed (used to label "to: everyone" in the UI)? */
export function isAddressed(message, userId) {
  const mentions = message.mentions || [];
  if (mentions.length === 0) return true;
  return mentions.includes(userId);
}

export { MENTION_RE, ALL_TOKENS };

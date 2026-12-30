/**
 * AllChat web client — presentation only.
 *
 * Renders rooms, messages, participants and runtime state delivered by the
 * relay/client node. It never runs agents or tools itself; runtime actions call
 * the same-origin client node endpoints. The visual layer follows the Weave
 * design system (rail + conversation sidebar + chat + context panel).
 */
import { api, ApiError, openSocket } from './api.js';
import { renderMarkdown } from './markdown.js';
import * as notify from './notify.js';
import {
  applyStatic,
  initLocale,
  LOCALES,
  localeInfo,
  onLocaleChange,
  setLocale,
  t,
} from './i18n.js';
import { copyText, fmtDay, fmtRelative, fmtTime, previewText, startOfDay, toast as uiToast } from './ui.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const LS_ROOM = 'allchat.room';
const LS_DENSITY = 'allchat.density';
const LS_REDUCE_MOTION = 'allchat.reduceMotion';
const LS_THEME = 'allchat.theme';
const LS_PANEL = 'allchat.panel';
const MAX_MESSAGE_BYTES = 1024 * 1024;

function storedPanelOpen() {
  const stored = localStorage.getItem(LS_PANEL);
  if (stored === 'open') return true;
  if (stored === 'closed') return false;
  return null;
}

const state = {
  meId: null,
  activeRoomId: localStorage.getItem(LS_ROOM) || null,
  users: new Map(),
  rooms: new Map(),
  groupDirectory: new Map(),
  messages: new Map(),
  hasMore: new Map(),
  unread: new Map(),
  unreadAgent: new Set(),
  online: new Set(),
  typing: new Map(), // roomId -> Map(userId -> { kind, at })
  triage: new Map(), // roomId -> { messageId, users: Map(userId -> { at, thinking }) }
  deltas: new Map(), // `${userId}:${roomId}` -> { userId, roomId, messageId, text, at }
  agentFailure: new Map(), // roomId -> { messageId, text, at }
  pendingAsk: new Map(), // `${roomId}:${userId}` -> { userId, question }
  notices: [], // local notification feed derived from incoming events
  settings: {},
  drafts: new Map(), // roomId -> { text, replyTo } composer draft per room
  replyTo: null,
  connected: false,
  booted: false,
  mention: { open: false, items: [], index: 0, start: 0, end: 0 },
  toolsExpanded: false,
  toolTemplates: null, // default tools offered as bases in the create-tool dialog
  expandedTools: new Set(), // message ids whose tool command header is expanded
};

const mqFallback = { matches: true, addEventListener() {}, removeEventListener() {} };
const mqDesktop = window.matchMedia ? window.matchMedia('(min-width: 1280px)') : mqFallback;
const mqWide = window.matchMedia ? window.matchMedia('(min-width: 1024px)') : mqFallback;

const ui = {
  panelOpen: (() => {
    const stored = storedPanelOpen();
    return stored === null ? mqDesktop.matches : stored;
  })(),
  panelView: 'info',
  sidebarOpen: mqWide.matches,
  noticeOpen: false,
  popover: null,
  modal: null,
  lastFocus: null,
  showAllMembers: false,
  agentQuery: '',
  agentFilter: 'all',
  createKind: 'people',
  searchQuery: '',
  searchIndex: 0,
  searchItems: [],
  settingsTab: 'profile',
  pendingAvatar: null,
  previewBlob: null,
  detectedAgent: null,
  density: localStorage.getItem(LS_DENSITY) === 'compact' ? 'compact' : 'comfortable',
  reduceMotion: localStorage.getItem(LS_REDUCE_MOTION) === '1',
  theme: (() => {
    const stored = localStorage.getItem(LS_THEME);
    if (stored === 'dark' || stored === 'light') return stored;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  })(),
};

let socket = null;
let renderQueued = false;
let pendingForceScroll = false;
const readMarkers = new Map();
const scrollMemory = new Map();
let typingStopTimer = null;
let lastTypingSent = 0;
let observedRoomId = null;
let ignoreReadSyncUntil = 0;
let imeComposing = false;
let compositionEndedAt = 0;
let sendingMessage = false;
let lastDesktop = mqDesktop.matches;
let lastWide = mqWide.matches;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function $(selector, root = document) {
  return root.querySelector(selector);
}

function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

function esc(value = '') {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function icon(name, extra = '') {
  return `<svg class="icon ${extra}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function htmlToEl(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html.trim();
  return tpl.content.firstElementChild;
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function toneFor(value) {
  const text = String(value || 'allchat');
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  return ['blue', 'sky', 'violet', 'green', 'amber', 'rose'][hash % 6];
}

function shortOf(name, kind = '') {
  const clean = String(name || '').trim();
  if (!clean) return kind === 'tool' ? '⚙' : '?';
  if (/^[\u3000-\u9fff]/.test(clean) || /[^\x00-\x7f]/.test(clean)) return Array.from(clean).slice(0, 2).join('');
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0][0] + words[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function isOnline(user) {
  return Boolean(user && state.online.has(user.id));
}

function getUser(id) {
  return state.users.get(id) || null;
}

function getRoom(id) {
  return state.rooms.get(id) || null;
}

function me() {
  return getUser(state.meId);
}

function resolveGroup(id) {
  const live = state.rooms.get(id);
  if (live && live.type === 'group') return live;
  const summary = state.groupDirectory.get(id);
  return summary && summary.type === 'group' ? summary : null;
}

function groupParticipant(group) {
  return { ...group, kind: 'group', displayName: group.name, handle: group.handle || '' };
}

function roomAllowsUser(room, userId = state.meId, seen = new Set()) {
  if (!room || !userId) return false;
  if ((room.memberIds || []).includes(userId)) return true;
  if (room.createdBy === userId) return true;
  if (room.type !== 'group') return false;
  if (seen.has(room.id)) return false;
  seen.add(room.id);
  for (const memberId of room.memberIds || []) {
    const member = state.rooms.get(memberId) || state.groupDirectory.get(memberId);
    if (member && member.type === 'group' && roomAllowsUser(member, userId, seen)) return true;
  }
  return false;
}

function roomMembers(room) {
  if (!room) return [];
  return (room.memberIds || []).map(getUser).filter(Boolean);
}

function roomHumans(room) {
  return roomMembers(room).filter((u) => u.kind === 'human');
}

function roomTools(room) {
  return roomMembers(room).filter((u) => u.kind === 'tool');
}

function roomGroups(room) {
  const seen = new Map();
  for (const id of room?.memberIds || []) {
    if (id === room.id) continue;
    const live = state.rooms.get(id);
    const group = live && live.type === 'group' ? live : state.groupDirectory.get(id);
    if (group && group.type === 'group') seen.set(id, group);
  }
  return [...seen.values()];
}

function myGroupParticipants() {
  return [...state.rooms.values()]
    .filter((room) => room.type === 'group' && roomAllowsUser(room))
    .map(groupParticipant);
}

function roomDisplayName(room) {
  if (!room) return '';
  if (room.type === 'dm') {
    const members = room.memberIds || [];
    if (members.length === 1) {
      const owner = getUser(members[0]) || me();
      return owner?.displayName || room.name;
    }
    const other = members.map(getUser).find((user) => user && user.id !== state.meId);
    if (other) return other.displayName;
  }
  return room.name;
}

function roomOtherUser(room) {
  if (!room) return null;
  if (room.type === 'dm') {
    const members = room.memberIds || [];
    if (members.length === 1) return getUser(members[0]) || me();
    return members.map(getUser).find((u) => u && u.id !== state.meId) || getUser(members[0]);
  }
  return null;
}

function lastMessage(room) {
  return room?.lastMessage || state.messages.get(room?.id)?.at(-1) || null;
}

function sortedRooms() {
  const rooms = [...state.rooms.values()];
  return rooms.sort((a, b) => {
    const ta = lastMessage(a)?.createdAt || a.updatedAt || a.createdAt || 0;
    const tb = lastMessage(b)?.createdAt || b.updatedAt || b.createdAt || 0;
    return tb - ta;
  });
}

function activeRoom() {
  return getRoom(state.activeRoomId);
}

function activeMessages() {
  return state.messages.get(state.activeRoomId) || [];
}

function roomTyping(roomId) {
  return state.typing.get(roomId) || new Map();
}

function hasWorking(roomId) {
  return roomTyping(roomId).size > 0;
}

function newClientId() {
  if (globalThis.crypto?.randomUUID) {
    try {
      return globalThis.crypto.randomUUID();
    } catch {
      /* insecure context */
    }
  }
  return `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function avatarHtml(user, { size = '', square = false, extra = '' } = {}) {
  if (!user) return `<span class="avatar ${size} tone-violet ${extra}" aria-hidden="true">?</span>`;
  const classes = ['avatar', size, square || user.kind === 'tool' ? 'square' : '', `tone-${toneFor(user.id || user.displayName)}`, extra].filter(Boolean).join(' ');
  const imageUrl = typeof user.avatar?.imageUrl === 'string' ? user.avatar.imageUrl.trim() : '';
  const emoji = user.avatar?.emoji || '';
  let content;
  if (imageUrl) content = `<img src="${esc(imageUrl)}" alt="" loading="lazy" referrerpolicy="no-referrer">`;
  else if (emoji) content = esc(emoji);
  else if (user.kind === 'tool') content = '⚙';
  else content = esc(shortOf(user.displayName || user.name || user.handle || '?'));
  return `<span class="${classes}" aria-hidden="true">${content}</span>`;
}

function avatarWrapHtml(user, opts = {}) {
  const online = opts.online ?? isOnline(user);
  const presence = opts.presence || (online ? 'online' : 'offline');
  return `<span class="avatar-wrap">${avatarHtml(user, opts)}<span class="presence ${presence}"></span></span>`;
}

function roomAvatarHtml(room, { size = '', square = true } = {}) {
  if (!room) return `<span class="avatar ${size} square tone-violet" aria-hidden="true">?</span>`;
  if (room.type === 'dm') {
    const user = roomOtherUser(room);
    return avatarHtml(user || { id: room.id, displayName: room.name }, { size });
  }
  return `<span class="avatar ${size} ${square ? 'square' : ''} tone-${toneFor(room.id || room.name)}" aria-hidden="true">${esc(shortOf(room.name || 'Group'))}</span>`;
}

function roleLabelFor(user) {
  return user?.role || (user?.kind === 'tool' ? t('common.tool') : t('common.teamMember'));
}

function previewWho(last) {
  if (!last) return '';
  if (last.kind === 'group') {
    const group = resolveGroup(last.authorId);
    return group ? group.name : '';
  }
  const author = getUser(last.authorId);
  if (!author) return '';
  if (last.kind === 'tool') return author.displayName;
  if (last.kind === 'agent') return `${author.displayName}’s agent`;
  if (author.id === state.meId) return t('chat.selfLabel');
  return author.displayName;
}

function typingLabel(user, kind) {
  if (!user) return t('common.someone');
  if (kind === 'tool') return t('typing.tool', { name: user.displayName });
  if (kind === 'agent') return t('typing.agent', { name: user.displayName });
  return t('typing.human', { name: user.displayName });
}

function showToast(message, level = 'info') {
  uiToast(message, level);
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

function applyPreferences() {
  const app = $('#app');
  if (app) app.dataset.density = ui.density;
  document.documentElement.classList.toggle('reduce-motion', !!ui.reduceMotion);
  document.documentElement.dataset.theme = ui.theme === 'dark' ? 'dark' : 'light';
  document.documentElement.style.colorScheme = ui.theme === 'dark' ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', ui.theme === 'dark' ? '#0d131d' : '#f5f8ff');
}

function setPanelOpen(open, { persist = true } = {}) {
  ui.panelOpen = open;
  if (persist && mqDesktop.matches) localStorage.setItem(LS_PANEL, open ? 'open' : 'closed');
}

function syncLayout() {
  const app = $('#app');
  const scrim = $('#scrim');
  if (!app || !scrim) return;
  const desktop = mqDesktop.matches;
  const wide = mqWide.matches;
  const sidebarOverlay = !wide && ui.sidebarOpen;
  const contextOverlay = !desktop && ui.panelOpen && !sidebarOverlay;
  app.classList.toggle('panel-closed', desktop ? !ui.panelOpen : !contextOverlay);
  app.classList.toggle('context-visible', contextOverlay);
  app.classList.toggle('sidebar-visible', sidebarOverlay);
  scrim.classList.toggle('show', sidebarOverlay || contextOverlay);
}

function closeSidebarOverlay() {
  if (!mqWide.matches) {
    ui.sidebarOpen = false;
    syncLayout();
  }
}

function openSidebarOverlay() {
  ui.noticeOpen = false;
  renderNotice();
  ui.panelOpen = false;
  ui.sidebarOpen = true;
  syncLayout();
}

// ---------------------------------------------------------------------------
// Rendering — rail, sidebar, header, pin bar
// ---------------------------------------------------------------------------

function renderRail() {
  const user = me();
  const av = $('#railAvatar');
  if (av) {
    if (user?.avatar?.imageUrl) av.innerHTML = `<img src="${esc(user.avatar.imageUrl)}" alt="" referrerpolicy="no-referrer">`;
    else av.textContent = user?.avatar?.emoji || shortOf(user?.displayName || user?.handle || '?');
    const label = user ? t('profile.avatar') + ': ' + user.displayName : t('profile.title');
    av.setAttribute('aria-label', label);
    av.dataset.tip = user ? `${user.displayName}${user.role ? ' · ' + user.role : ''}` : label;
  }
  const dot = $('#noticeDot');
  if (dot) {
    const unreadNotices = state.notices.some((n) => n.unread);
    const anyUnread = unreadNotices || [...state.unread.values()].some((n) => n > 0);
    dot.hidden = !anyUnread;
  }
  $('#rail-chats')?.classList.toggle('is-active', ui.modal?.type !== 'agents' && !state.searchMode);
}

function renderSidebar() {
  const sideList = $('#sideList');
  const sideFoot = $('#sideFoot');
  if (!sideList) return;
  const rooms = sortedRooms();
  const groups = rooms.filter((room) => room.type === 'group');
  const dms = rooms.filter((room) => room.type === 'dm');

  const rowHtml = (room) => {
    const active = room.id === state.activeRoomId;
    const last = lastMessage(room);
    const unread = state.unread.get(room.id) || 0;
    const fromAgent = state.unreadAgent.has(room.id);
    const who = previewWho(last);
    const preview = last ? previewText(last.text || '', 56) || (last.kind === 'agent' ? t('chat.agentReply') : '') : t('sidebar.noMessages');
    const time = fmtRelative(last?.createdAt || room.updatedAt || room.createdAt);
    const working = hasWorking(room.id) ? `<span class="working-dot" title="${esc(t('agents.working'))}"></span>` : '';
    const badge = unread > 0
      ? `<span class="unread${fromAgent ? ' has-agent' : ''}" title="${esc(t(fromAgent ? 'unread.agent' : 'unread.human', { count: unread }))}">${fromAgent ? icon('sparkles') : ''}<span>${unread > 99 ? '99+' : unread}</span></span>`
      : '';
    const avatar = room.type === 'dm'
      ? avatarWrapHtml(roomOtherUser(room) || { id: room.id, displayName: room.name }, { online: isOnline(roomOtherUser(room)) })
      : roomAvatarHtml(room);
    const previewLine = last
      ? `${who ? `<span class="preview-who${last.kind === 'agent' ? ' preview-agent' : ''}">${esc(who)}:</span> ` : ''}${esc(preview)}`
      : esc(preview);
    return `<button type="button" class="conv-row${active ? ' is-active' : ''}" data-action="open-room" data-id="${esc(room.id)}" data-od-id="conv-${esc(room.id)}" aria-current="${active ? 'true' : 'false'}">
      ${avatar}
      <span class="conv-body">
        <span class="conv-top"><strong class="conv-name">${esc(roomDisplayName(room))}</strong><time class="conv-time">${esc(time)}</time></span>
        <span class="conv-bottom"><span class="conv-prev">${previewLine}</span>${working}${badge}</span>
      </span>
    </button>`;
  };

  const groupRows = groups.map(rowHtml).join('');
  const dmRows = dms.map(rowHtml).join('');
  sideList.innerHTML = `
    <section class="side-section" aria-label="${esc(t('common.groups'))}" data-od-id="sidebar-groups">
      <div class="section-label"><span>${esc(t('common.groups'))}</span><span class="count">${groups.length}</span><span class="line"></span></div>
      ${groupRows || `<p class="ctx-note" style="padding:8px">${esc(t('sidebar.noConversationsYet'))}</p>`}
    </section>
    <section class="side-section" aria-label="${esc(t('sidebar.dms'))}" data-od-id="sidebar-dms">
      <div class="section-label"><span>${esc(t('sidebar.dms'))}</span><span class="count">${dms.length}</span><span class="line"></span></div>
      ${dmRows || `<p class="ctx-note" style="padding:8px">${esc(t('sidebar.noConversationsYet'))}</p>`}
    </section>`;

  if (sideFoot) {
    const user = me();
    sideFoot.innerHTML = user
      ? `<div class="side-quick">
          <button type="button" data-action="open-agents">${icon('bot')}<span>${esc(t('sidebar.agentsTools'))}</span></button>
          <button type="button" data-action="open-settings">${icon('settings')}<span>${esc(t('sidebar.settings'))}</span></button>
        </div>`
      : '';
  }
  renderRail();
}

function renderHeader() {
  const head = $('#chatHead');
  if (!head) return;
  const room = activeRoom();
  if (!room) {
    head.innerHTML = `<button type="button" class="icon-btn head-menu" data-action="open-sidebar" aria-label="${esc(t('common.menu'))}">${icon('menu')}</button><div class="head-main"><h1 class="chat-title">AllChat</h1></div>`;
    return;
  }
  const typing = roomTyping(room.id);
  const typingEntry = [...typing.entries()][0];
  const typingText = typingEntry ? typingLabel(getUser(typingEntry[0]), typingEntry[1].kind) : '';
  const menuBtn = `<button type="button" class="icon-btn head-menu" data-action="open-sidebar" aria-label="${esc(t('common.menu'))}">${icon('menu')}</button>`;
  const searchBtn = `<button type="button" class="icon-btn head-search has-tip tip-bottom" data-action="open-search" aria-label="${esc(t('header.search'))}" data-tip="${esc(t('header.search'))}">${icon('search')}</button>`;
  const panelActive = ui.panelOpen && ui.panelView === 'info';

  if (room.type === 'dm') {
    const other = roomOtherUser(room);
    const online = isOnline(other);
    const status = online ? t('common.online') : t('status.offline');
    const infoLabel = panelActive ? t('header.infoClose') : t('header.infoOpen');
    head.innerHTML = `${menuBtn}
      ${avatarWrapHtml(other || { id: room.id, displayName: room.name }, { size: 'md', online, presence: online ? 'online' : 'offline' })}
      <div class="head-main">
        <div class="head-title-line"><h1 class="chat-title">${esc(roomDisplayName(room))}</h1></div>
        <p class="head-meta"><span>${esc(typingText || status)}</span>${other?.role ? `<span class="dot"></span><span class="meta-extra">${esc(other.role)}</span>` : ''}</p>
      </div>
      <div class="head-actions">
        ${searchBtn}
        <button type="button" class="icon-btn has-tip tip-bottom ${panelActive ? 'is-active' : ''}" data-action="toggle-info" aria-label="${esc(infoLabel)}" aria-pressed="${panelActive}" data-tip="${esc(infoLabel)}" data-od-id="toggle-info">${icon('info')}</button>
      </div>`;
    return;
  }

  const humans = roomHumans(room);
  const tools = roomTools(room);
  const groups = roomGroups(room);
  const agents = humans.filter((u) => u.agent?.enabled);
  const metaBits = [];
  metaBits.push(t('header.membersCount', { count: humans.length + tools.length + groups.length }));
  if (agents.length) metaBits.push(t('header.agentsCount', { count: agents.length }));
  if (tools.length) metaBits.push(t('header.toolsCount', { count: tools.length }));
  if (groups.length) metaBits.push(`${groups.length} ${t('common.groups').toLowerCase()}`);
  if (!state.connected) metaBits.push(t('header.reconnecting'));
  const topic = room.topic && room.topic !== t('room.groupConversation') ? room.topic : '';
  const infoLabel = panelActive ? t('header.infoClose') : t('header.infoOpen');
  head.innerHTML = `${menuBtn}
    ${roomAvatarHtml(room, { size: 'md' })}
    <div class="head-main">
      <div class="head-title-line"><h1 class="chat-title">${esc(roomDisplayName(room))}</h1><span class="head-vis" title="${esc(t('header.groupChat'))}">${icon('lock')}<span class="sr-only">${esc(t('header.groupChat'))}</span></span></div>
      <p class="head-meta">${typingText ? `<span>${esc(typingText)}</span><span class="dot"></span>` : ''}${metaBits.map((bit) => `<span>${esc(bit)}</span>`).join('<span class="dot"></span>')}${topic ? `<span class="dot meta-dot-extra"></span><span class="meta-extra">${esc(topic)}</span>` : ''}</p>
    </div>
    <div class="head-actions">
      ${searchBtn}
      <button type="button" class="soft-btn add-agent-head has-tip tip-bottom" data-action="open-agents" data-tip="${esc(t('header.addAgent'))}" data-od-id="header-add-agent">${icon('bot')}<span>${esc(t('header.addAgent'))}</span></button>
      <button type="button" class="icon-btn has-tip tip-bottom ${panelActive ? 'is-active' : ''}" data-action="toggle-info" aria-label="${esc(infoLabel)}" aria-pressed="${panelActive}" data-tip="${esc(infoLabel)}" data-od-id="toggle-info">${icon('info')}</button>
    </div>`;
}

function renderPinBar() {
  const bar = $('#pinBar');
  if (!bar) return;
  const room = activeRoom();
  if (!room || room.type !== 'group') {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  const topic = room.topic || '';
  if (!topic) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  bar.hidden = false;
  bar.innerHTML = `<span class="pin-label">${icon('pin')}<span>${esc(t('room.pinned'))}</span></span>
    <span class="pin-copy"><span class="pin-meta">${esc(topic)}</span></span>
    <button type="button" class="text-btn" data-action="toggle-info">${esc(t('room.view'))}</button>`;
}

// ---------------------------------------------------------------------------
// Rendering — messages
// ---------------------------------------------------------------------------

const rendered = { roomId: null, ids: [], lastDay: null, transient: '', people: '' };

function messageRowById(id) {
  const list = $('#msgList');
  if (!list) return null;
  return list.querySelector(`[data-id="${CSS.escape(id)}"]`);
}

function buildMessageRow(message, previous = null) {
  const groupAuthor = message.kind === 'group' ? resolveGroup(message.authorId) : null;
  const author = groupAuthor
    ? groupParticipant(groupAuthor)
    : getUser(message.authorId) || { id: message.authorId, handle: 'unknown', displayName: t('common.unknown'), kind: 'human' };
  const room = getRoom(message.roomId);
  const selfChat = room?.type === 'dm' && (room.memberIds || []).length === 1;
  const self = message.authorId === state.meId;
  const isAgent = message.kind === 'agent';
  const isTool = message.kind === 'tool';
  const isGroup = message.kind === 'group';

  const grouped = Boolean(
    previous &&
    previous.authorId === message.authorId &&
    previous.kind === message.kind &&
    (previous.parentId || null) === (message.parentId || null) &&
    startOfDay(previous.createdAt) === startOfDay(message.createdAt) &&
    message.createdAt - previous.createdAt < 5 * 60 * 1000,
  );
  const row = document.createElement('article');
  row.className = `msg msg-row${self ? ' msg-row-self self' : ''}${isAgent ? ' dev' : ''}${selfChat && isAgent ? ' selfchat-agent' : ''}${grouped ? ' msg-cont' : ''}`;
  row.dataset.id = message.id;
  row.dataset.msgId = message.id;

  const avatar = groupAuthor
    ? roomAvatarHtml(groupAuthor, { size: 'msg-av' })
    : avatarHtml(author, { size: 'msg-av', square: isTool || author.kind === 'tool' });

  const forwardedBadge = message.meta?.forwardedAnswer
    ? `<span class="forwarded-tag badge forward" title="${esc(t('chat.forwardedFrom', { room: resolveGroup(message.meta?.forwardedFrom?.roomId)?.name || t('common.group') }))}">${esc(t('chat.forwarded'))}</span>`
    : '';

  const rolePill = isAgent
    ? `<span class="role-pill" title="${esc(message.meta?.agentName || t('chat.replyByAgent'))}">${esc(t('common.agent'))}</span>`
    : isTool
      ? `<span class="role-pill">${esc(t('common.tool'))}</span>`
      : isGroup
        ? `<span class="role-pill">${esc(t('common.group'))}</span>`
        : '';
  const youPill = '';
  const badges = isAgent ? `<span class="badge agent" style="display:none">${esc(t('chat.viaAgent'))}</span>` : '';

  let quoteHtml = '';
  if (message.parentId && ['human', 'agent', 'group'].includes(message.kind)) {
    const parent = (state.messages.get(message.roomId) || []).find((item) => item.id === message.parentId);
    if (parent) {
      const parentAuthor = getUser(parent.authorId);
      const who = parent.kind === 'group' ? resolveGroup(parent.authorId)?.name || t('common.group') : parentAuthor?.displayName || t('common.someone');
      quoteHtml = `<button type="button" class="quote-block" data-action="jump-msg" data-msg="${esc(parent.id)}" title="${esc(t('chat.quoteJump'))}">
        ${icon('reply')}<span class="quote-name">${esc(who)}:</span><span class="quote-text">${esc(previewText(parent.text || '', 140))}</span>
      </button>`;
    }
  }

  const actions = [];
  actions.push(`<button type="button" class="act-btn" data-action="start-reply" data-msg="${esc(message.id)}" aria-label="${esc(t('chat.reply'))}" title="${esc(t('chat.reply'))}">${icon('reply')}</button>`);
  actions.push(`<button type="button" class="act-btn" data-action="copy-msg" data-msg="${esc(message.id)}" aria-label="${esc(t('chat.copy'))}" title="${esc(t('chat.copyText'))}">${icon('copy')}</button>`);
  const meUser = me();
  if (author.id !== state.meId && author.kind === 'human' && meUser?.kind === 'human' && meUser.agent?.enabled) {
    actions.push(`<button type="button" class="act-btn ask-agent" data-action="ask-agent-msg" data-msg="${esc(message.id)}" aria-label="${esc(t('chat.runMyAgent'))}" title="${esc(t('chat.runMyAgent'))}">${icon('sparkles')}</button>`);
  }
  actions.push(`<button type="button" class="act-btn" data-action="msg-menu" data-msg="${esc(message.id)}" aria-label="${esc(t('chat.more'))}">${icon('more', 'fill')}</button>`);

  const head = `<div class="msg-head">
    <span class="msg-author">${esc(author.displayName)}</span>
    ${rolePill}${youPill}${badges}${forwardedBadge}
    <time class="msg-time">${esc(fmtTime(message.createdAt))}</time>
    <div class="msg-actions" role="group" aria-label="${esc(t('chat.more'))}">${actions.join('')}</div>
  </div>`;

  row.innerHTML = `${avatar}<div class="msg-main">${head}${quoteHtml}<div class="msg-body"></div></div>`;
  const body = row.querySelector('.msg-body');

  const question = isAgent && typeof message.meta?.question === 'string' ? message.meta.question.trim() : '';
  if (isTool) {
    const tool = message.meta?.tool || {};
    const failed = Number(tool.exitCode) !== 0;
    const expanded = state.expandedTools.has(message.id);
    const card = document.createElement('section');
    card.className = `agent-card tool-card tool-bubble${expanded ? ' is-expanded' : ''}`;
    const toggleLabel = expanded ? t('tool.collapseCommand') : t('tool.expandCommand');
    card.innerHTML = `<div class="ac-head"><span class="ac-kicker">${icon('code')}${esc(t('common.tool'))}</span></div>
      <div class="tool-head"><span class="prompt-sign">$</span><span class="tool-command">${esc(tool.command || t('room.noCommand'))}</span>
        <button type="button" class="tool-toggle" data-action="toggle-tool-command" data-msg="${esc(message.id)}" aria-expanded="${expanded}" aria-label="${esc(toggleLabel)}" title="${esc(toggleLabel)}" hidden>${icon('chevron-down')}</button>
        <span class="exit${failed ? ' fail' : ''}"><span>exit ${esc(tool.exitCode ?? 0)}</span>${tool.durationMs !== undefined ? `<span>${esc(tool.durationMs)} ms</span>` : ''}${tool.timedOut ? `<span>${esc(t('tool.timeoutBadge'))}</span>` : ''}${tool.truncated ? `<span>${esc(t('tool.truncated'))}</span>` : ''}</span>
      </div><div class="tool-body"></div>`;
    const mdHost = card.querySelector('.tool-body');
    mdHost.append(renderMarkdown(message.text, { users: [...state.users.values()], meId: state.meId }));
    body.classList.add('has-card');
    body.append(card);
  } else if (question) {
    const card = document.createElement('section');
    card.className = 'agent-card exchange-card agent-exchange';
    card.innerHTML = `<div class="ac-head"><span class="ac-kicker">${icon('sparkles')}${esc(t('chat.agentReply'))}</span></div>
      <div class="agent-question">${esc(question)}</div><div class="agent-answer"></div>`;
    card.querySelector('.agent-answer').append(renderMarkdown(message.text, { users: [...state.users.values()], meId: state.meId }));
    body.classList.add('has-card');
    body.append(card);
  } else {
    const textWrap = document.createElement('div');
    textWrap.className = 'msg-text md-wrap';
    textWrap.append(renderMarkdown(message.text || '', { users: [...state.users.values()], meId: state.meId }));
    body.append(textWrap);
  }
  return row;
}

function buildLiveRow(user, entry, delta, { selfChat = false } = {}) {
  const self = user.id === state.meId;
  const row = document.createElement('article');
  row.className = `msg msg-row typing-row${self ? ' msg-row-self self' : ''}${entry.kind === 'agent' ? ' dev' : ''}${selfChat && entry.kind === 'agent' ? ' selfchat-agent' : ''}`;
  const avatar = avatarHtml(user, { size: 'msg-av', square: user.kind === 'tool' });
  const label = entry.kind === 'agent' ? t('common.agentOf', { name: user.displayName }) : user.displayName;
  const pill = entry.kind === 'agent' ? `<span class="role-pill">${esc(t('status.working'))}</span>` : entry.kind === 'tool' ? `<span class="role-pill">${esc(t('status.runningShort'))}</span>` : '';
  row.innerHTML = `${avatar}<div class="msg-main"><div class="msg-head"><span class="msg-author">${esc(label)}</span>${pill}<time class="msg-time">${esc(t('status.now'))}</time></div><div class="msg-body"></div></div>`;
  const body = row.querySelector('.msg-body');
  if (delta?.text) {
    const wrap = document.createElement('div');
    wrap.className = 'msg-text md-wrap';
    wrap.append(renderMarkdown(delta.text, { users: [...state.users.values()], meId: state.meId }));
    wrap.append(htmlToEl('<span class="delta-cursor" aria-hidden="true"></span>'));
    body.append(wrap);
  } else {
    const labelText = entry.kind === 'agent' ? t('chat.thinking') : entry.kind === 'tool' ? t('chat.runningCommand') : t('chat.typing');
    body.append(htmlToEl(`<div class="typing-copy">${esc(labelText)}<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>`));
  }
  return row;
}

function buildPendingAskRow(user, question, deltaText = '') {
  const row = document.createElement('article');
  row.className = `msg msg-row dev pending pending-ask${user.id === state.meId ? ' msg-row-self self' : ''}`;
  row.innerHTML = `${avatarHtml(user, { size: 'msg-av' })}<div class="msg-main">
    <div class="msg-head"><span class="msg-author">${esc(user.displayName)}</span><span class="role-pill">${esc(t('chat.viaAgent'))}</span><time class="msg-time">${esc(t('status.now'))}</time></div>
    <section class="agent-card exchange-card agent-exchange">
      <div class="ac-head"><span class="ac-kicker">${icon('sparkles')}${esc(t('chat.agentReply'))}</span></div>
      <div class="agent-question">${esc(question)}</div>
      <div class="agent-answer"></div>
    </section></div>`;
  const answer = row.querySelector('.agent-answer');
  if (deltaText) {
    const wrap = document.createElement('div');
    wrap.className = 'agent-answer-streaming';
    wrap.append(renderMarkdown(deltaText, { users: [...state.users.values()], meId: state.meId }));
    wrap.append(htmlToEl('<span class="delta-cursor" aria-hidden="true"></span>'));
    answer.append(wrap);
  } else {
    answer.innerHTML = `<div class="agent-answer-pending"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>${esc(t('chat.agentThinking'))}</span></div>`;
  }
  return row;
}

function buildAgentFailureRow(room, failure) {
  return htmlToEl(`<div class="agent-failure">
    <div class="agent-failure-icon">!</div>
    <div class="agent-failure-body">
      <div class="agent-failure-title">${esc(t('agents.failureTitle'))}</div>
      <div class="agent-failure-text">${esc(failure.text)}</div>
    </div>
    <div class="agent-failure-actions">
      <button type="button" class="btn small primary" data-action="retry-agent">${esc(t('agents.retry'))}</button>
      <button type="button" class="icon-btn sm" data-action="clear-failure" title="${esc(t('common.close'))}" aria-label="${esc(t('common.close'))}">${icon('close')}</button>
    </div>
  </div>`);
}

function removeTransientNodes() {
  const list = $('#msgList');
  if (!list) return;
  for (const node of list.querySelectorAll('.typing-row, .agent-failure, .empty-state, .pending-ask, .unread-divider')) node.remove();
}

function appendTransientRows(fragment, room, typing) {
  const pendingUsers = new Set(
    [...state.pendingAsk.entries()].filter(([key]) => key.startsWith(`${room.id}:`)).map(([, pending]) => pending.userId),
  );
  for (const [userId, entry] of typing) {
    const user = getUser(userId);
    if (!user) continue;
    if (entry.kind === 'human' && userId === state.meId) continue;
    if (pendingUsers.has(userId)) continue;
    const delta = state.deltas.get(`${userId}:${room.id}`);
    fragment.append(buildLiveRow(user, entry, delta));
  }
  for (const [key, pending] of state.pendingAsk) {
    if (!key.startsWith(`${room.id}:`)) continue;
    const user = getUser(pending.userId);
    if (user) {
      const delta = state.deltas.get(`${pending.userId}:${room.id}`)?.text || '';
      fragment.append(buildPendingAskRow(user, pending.question, delta));
    }
  }
  const failure = state.agentFailure.get(room.id);
  if (failure) fragment.append(buildAgentFailureRow(room, failure));

  const messages = state.messages.get(room.id) || [];
  if (!messages.length && !typing.size && !state.pendingAsk.size) {
    const isGroup = room.type === 'group';
    const avatar = isGroup ? roomAvatarHtml(room, { size: 'lg' }) : avatarHtml(roomOtherUser(room), { size: 'lg' });
    const title = isGroup
      ? `“${esc(room.name)}”`
      : `${esc(roomDisplayName(room))}`;
    fragment.append(htmlToEl(`<div class="empty-state" data-od-id="empty-conversation">${avatar}
      <h2>${esc(t('room.welcome', { name: title }))}</h2>
      <p>${esc(isGroup ? t('room.emptyGroup') : t('room.emptyDm'))}</p>
    </div>`));
  }
}

function appendMessageRows(fragment, messages, start, currentDay) {
  let day = currentDay;
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i];
    const messageDay = startOfDay(message.createdAt);
    if (messageDay !== day) {
      day = messageDay;
      fragment.append(htmlToEl(`<div class="day-divider"><span>${esc(fmtDay(message.createdAt))}</span></div>`));
    }
    if (message.kind === 'system') {
      fragment.append(htmlToEl(`<div class="system-line">${icon('bot')}<span>${esc(message.text)}</span></div>`));
    } else {
      fragment.append(buildMessageRow(message, i > 0 ? messages[i - 1] : null));
    }
  }
  return day;
}

function placeUnreadDivider(room) {
  document.getElementById('unread-divider')?.remove();
  if (!room) return;
  const marker = readMarkers.get(room.id) || 0;
  const first = (state.messages.get(room.id) || []).find((message) => message.createdAt > marker && message.authorId !== state.meId);
  if (!first) return;
  const row = messageRowById(first.id);
  if (!row) return;
  row.before(htmlToEl(`<div class="unread-divider" id="unread-divider"><span>${esc(t('chat.unreadDivider'))}</span></div>`));
}

function refreshToolToggles(root = document) {
  root.querySelectorAll('.tool-card').forEach((card) => {
    const cmd = card.querySelector('.tool-command');
    const toggle = card.querySelector('.tool-toggle');
    if (!cmd || !toggle) return;
    const expanded = card.classList.contains('is-expanded');
    if (!expanded) card.dataset.expandable = cmd.scrollWidth > cmd.clientWidth + 1 ? '1' : '';
    toggle.hidden = !(expanded || card.dataset.expandable === '1');
  });
}

function renderMessages({ forceScroll = false } = {}) {
  const list = $('#msgList');
  const box = $('#msgScroll');
  if (!list || !box) return;
  const room = activeRoom();
  if (!room) {
    rendered.roomId = null;
    list.innerHTML = `<div class="empty-state"><h2>${esc(t('chat.pickConversation'))}</h2><p>${esc(t('chat.pickHint'))}</p></div>`;
    return;
  }
  const messages = state.messages.get(room.id);
  if (!messages) {
    rendered.roomId = null;
    list.innerHTML = `<div class="empty-state"><p>${esc(t('chat.loading'))}</p></div>`;
    return;
  }
  const typing = roomTyping(room.id);
  const pendingForRoom = [...state.pendingAsk.entries()].filter(([key]) => key.startsWith(`${room.id}:`)).map(([key, p]) => [key, p.question]);
  const deltasForRoom = [...state.deltas.values()].filter((delta) => delta.roomId === room.id).map((delta) => [delta.userId, delta.text]);
  const peopleSignature = [...state.users.values()]
    .map((user) => `${user.id}:${user.displayName}:${user.avatar?.emoji || ''}:${user.avatar?.imageUrl || ''}:${user.role || ''}`)
    .join('|');
  const transient = JSON.stringify([
    [...typing.entries()].map(([userId, entry]) => [userId, entry.kind]),
    state.agentFailure.get(room.id)?.text || '',
    pendingForRoom,
    deltasForRoom,
  ]);
  const prefixMatches =
    rendered.roomId === room.id &&
    rendered.people === peopleSignature &&
    rendered.ids.length <= messages.length &&
    rendered.ids.every((id, index) => messages[index]?.id === id);

  if (prefixMatches && rendered.ids.length === messages.length && transient === rendered.transient) {
    placeUnreadDivider(room);
    updateJumpLatest();
    if (forceScroll) scrollToBottom();
    return;
  }

  if (prefixMatches) {
    removeTransientNodes();
    const fragment = document.createDocumentFragment();
    if (rendered.ids.length < messages.length) {
      rendered.lastDay = appendMessageRows(fragment, messages, rendered.ids.length, rendered.lastDay);
    }
    appendTransientRows(fragment, room, typing);
    if (fragment.childNodes.length) list.append(fragment);
    rendered.ids = messages.map((message) => message.id);
    rendered.transient = transient;
    rendered.people = peopleSignature;
  } else {
    const fragment = document.createDocumentFragment();
    const lastDay = appendMessageRows(fragment, messages, 0, null);
    appendTransientRows(fragment, room, typing);
    list.replaceChildren(fragment);
    rendered.roomId = room.id;
    rendered.ids = messages.map((message) => message.id);
    rendered.lastDay = lastDay;
    rendered.transient = transient;
    rendered.people = peopleSignature;
  }

  placeUnreadDivider(room);
  refreshToolToggles(list);
  updateJumpLatest();
  if (forceScroll) scrollToBottom();
  if (!observedRoomId || observedRoomId !== room.id) observedRoomId = room.id;
}

// ---------------------------------------------------------------------------
// Scroll, read state and jump-to-latest
// ---------------------------------------------------------------------------

function scroller() {
  return $('#msgScroll');
}

function distanceToBottom() {
  const node = scroller();
  if (!node) return 0;
  return node.scrollHeight - node.scrollTop - node.clientHeight;
}

function atBottom(threshold = 80) {
  return distanceToBottom() <= threshold;
}

function scrollToBottom() {
  const node = scroller();
  if (!node) return;
  node.scrollTop = node.scrollHeight;
  requestAnimationFrame(() => {
    node.scrollTop = node.scrollHeight;
  });
  setTimeout(() => {
    node.scrollTop = node.scrollHeight;
  }, 120);
}

function updateJumpLatest() {
  const jump = $('#jump-latest');
  if (!jump) return;
  const room = activeRoom();
  const count = room ? state.unread.get(room.id) || 0 : 0;
  const show = Boolean(room) && !atBottom() && count > 0;
  jump.hidden = !show;
  if (!show) return;
  jump.textContent = t(count === 1 ? 'chat.newMessage' : 'chat.newMessages', { count });
  jump.setAttribute('aria-label', t('chat.jumpToLatest'));
}

function jumpToLatest() {
  const room = activeRoom();
  if (!room) return;
  state.unread.set(room.id, 0);
  state.unreadAgent.delete(room.id);
  readMarkers.set(room.id, Date.now());
  markRoomRead(room.id, { immediate: true });
  renderMessages();
  removeUnreadDivider();
  scrollToBottom();
  renderSidebar();
  renderHeader();
  updateTitle();
  updateJumpLatest();
}

function removeUnreadDivider() {
  document.getElementById('unread-divider')?.remove();
}

function markRoomRead(roomId, { immediate = false, at = null } = {}) {
  if (!roomId) return;
  const stamp = at ?? Date.now();
  const timers = markRoomRead.timers || (markRoomRead.timers = new Map());
  const send = () => {
    timers.delete(roomId);
    if (!state.rooms.has(roomId)) return;
    api(`/api/rooms/${encodeURIComponent(roomId)}/read`, { method: 'POST', body: { at: stamp } }).catch(() => {});
  };
  if (immediate) {
    const pending = timers.get(roomId);
    if (pending) clearTimeout(pending);
    send();
    return;
  }
  if (timers.has(roomId)) return;
  timers.set(roomId, setTimeout(send, 500));
}

function syncReadProgress(room, bottom) {
  if (performance.now() < ignoreReadSyncUntil) return;
  const messages = state.messages.get(room.id) || [];
  const marker = readMarkers.get(room.id) || 0;

  if (bottom) {
    const stamp = Date.now();
    readMarkers.set(room.id, stamp);
    markRoomRead(room.id, { at: stamp });
    if ((state.unread.get(room.id) || 0) !== 0) {
      state.unread.set(room.id, 0);
      state.unreadAgent.delete(room.id);
      renderSidebar();
      updateTitle();
    }
    placeUnreadDivider(room);
    updateJumpLatest();
    return;
  }

  const box = scroller();
  if (!box) return;
  const boxRect = box.getBoundingClientRect();
  let highest = marker;
  const remaining = [];
  for (const message of messages) {
    if (message.authorId === state.meId || message.createdAt <= marker) continue;
    const row = messageRowById(message.id);
    const seen = row
      ? row.getBoundingClientRect().bottom > boxRect.top && row.getBoundingClientRect().top < boxRect.bottom - 4
      : false;
    if (seen) highest = Math.max(highest, message.createdAt);
    else remaining.push(message);
  }
  if (highest > marker) {
    readMarkers.set(room.id, highest);
    markRoomRead(room.id, { at: highest });
    placeUnreadDivider(room);
  }
  if ((state.unread.get(room.id) || 0) !== remaining.length) {
    state.unread.set(room.id, remaining.length);
    if (remaining.some((message) => message.kind === 'agent')) state.unreadAgent.add(room.id);
    else state.unreadAgent.delete(room.id);
    renderSidebar();
    updateTitle();
  }
  updateJumpLatest();
}

function jumpToMessage(messageId) {
  const row = messageRowById(messageId);
  if (!row) {
    showToast(t('chat.quoteMissing'), 'info');
    return;
  }
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1200);
}

// ---------------------------------------------------------------------------
// Context panel
// ---------------------------------------------------------------------------

function agentTriggerText(user) {
  const agent = user?.agent || {};
  if (!agent.enabled) return t('context.agentDisabled');
  return agent.trigger === 'off' ? t('context.agentManual') : t('context.agentMention');
}

function renderContext() {
  const ctx = $('#context');
  if (!ctx) return;
  const room = activeRoom();
  if (!room) {
    ctx.innerHTML = '';
    return;
  }
  if (room.type === 'dm') renderContactPanel(ctx, room);
  else renderGroupPanel(ctx, room);
}

function renderGroupPanel(ctx, room) {
  const humans = roomHumans(room);
  const tools = roomTools(room);
  const groups = roomGroups(room);
  const agents = humans.filter((user) => user.agent?.enabled);
  const agentRows = agents
    .map((user) => `<button type="button" class="agent-mini clickable" data-action="open-profile" data-user="${esc(user.id)}" data-od-id="panel-agent-${esc(user.id)}">
      ${avatarHtml(user, { square: true })}
      <span class="agent-mini-info"><strong>${esc(user.displayName)}<span>${esc(roleLabelFor(user))}</span></strong><small>${esc(agentTriggerText(user))}</small></span>
      <span class="ai-status" title="${esc(isOnline(user) ? t('common.online') : t('status.offline'))}"></span>
    </button>`)
    .join('');
  const agentsBlock = agentRows || `<div class="ctx-empty"><p>${esc(t('context.noAgentsHint'))}</p></div>`;

  const allMembers = [
    ...humans.map((user) => ({ kind: 'user', entity: user, id: user.id, name: user.displayName, sub: `${roleLabelFor(user)} · @${user.handle}` })),
    ...tools.map((user) => ({ kind: 'tool', entity: user, id: user.id, name: user.displayName, sub: `${t('common.tool')} · @${user.handle}` })),
    ...groups.map((group) => ({ kind: 'group', entity: group, id: group.id, name: group.name, sub: group.topic || t('room.groupConversation') })),
  ];
  const shownMembers = ui.showAllMembers ? allMembers : allMembers.slice(0, 4);
  const memberRows = shownMembers
    .map((entry) => {
      const inner = entry.kind === 'group'
        ? `${roomAvatarHtml(entry.entity)}<span class="member-info"><strong>${esc(entry.name)}</strong><small>${esc(entry.sub)}</small></span>`
        : `${avatarHtml(entry.entity, { showPresence: false })}<span class="member-info"><strong>${esc(entry.name)}${entry.id === state.meId ? `<span class="you-inline">${esc(t('common.you'))}</span>` : ''}</strong><small>${esc(entry.sub)}</small></span>`;
      const action = entry.kind === 'group'
        ? (state.rooms.has(entry.id) ? ` data-action="open-room" data-id="${esc(entry.id)}"` : '')
        : ` data-action="open-profile" data-user="${esc(entry.id)}"`;
      const tag = entry.kind === 'username' ? '' : entry.kind === 'group' ? `<span class="ctx-tag">${esc(t('common.group'))}</span>` : entry.kind === 'tool' ? `<span class="ctx-tag">${esc(t('common.tool'))}</span>` : '';
      const owner = entry.id === room.createdBy ? `<span class="owner-pill">${esc(t('context.owner'))}</span>` : '';
      return `<button type="button" class="member-row ${entry.kind === 'group' && !state.rooms.has(entry.id) ? '' : 'member-clickable'}"${action}>
        ${inner}${owner}${tag}
      </button>`;
    })
    .join('');

  ctx.innerHTML = `
    <header class="ctx-head">
      <h2>${esc(t('context.groupInfo'))}</h2>
      <div class="ctx-actions">
        <button type="button" class="icon-btn sm has-tip tip-bottom" data-action="open-group-settings" aria-label="${esc(t('room.groupSettings'))}" data-tip="${esc(t('room.groupSettings'))}" data-od-id="open-group-settings">${icon('settings')}</button>
        <button type="button" class="icon-btn sm" data-action="close-panel" aria-label="${esc(t('common.close'))}">${icon('close')}</button>
      </div>
    </header>
    <div class="ctx-scroll">
      <section class="ctx-hero" data-od-id="group-summary">
        ${roomAvatarHtml(room, { size: 'lg' })}
        <h3>${esc(room.name)}</h3>
        <p class="ctx-topic${room.topic ? '' : ' is-empty'}">${esc(room.topic || t('context.topicEmpty'))}</p>
        <div class="ctx-meta">${icon('lock')}<span>${esc(t('header.groupChat'))}</span><span class="dot"></span><span>${esc(t('context.createdAt', { date: fmtDay(room.createdAt) }))}</span></div>
      </section>
      <section class="ctx-section" data-od-id="panel-agents">
        <div class="ctx-section-head"><h4>${esc(t('context.agents'))}</h4><span class="ctx-count">${agents.length}</span><button type="button" class="text-btn" data-action="open-agents" data-od-id="panel-add-agent">${icon('plus')}${esc(t('context.add'))}</button></div>
        ${agentsBlock}
      </section>
      <section class="ctx-section" data-od-id="panel-members">
        <div class="ctx-section-head"><h4>${esc(t('context.memberCount'))}</h4><span class="ctx-count">${allMembers.length}</span></div>
        <div class="member-list">${memberRows}</div>
        ${allMembers.length > 4 ? `<button type="button" class="text-btn wide ${ui.showAllMembers ? 'is-open' : ''}" data-action="expand-members" aria-expanded="${ui.showAllMembers}">${esc(ui.showAllMembers ? t('context.collapseMembers') : t('context.expandMembers', { count: allMembers.length }))}${icon('chevron-down')}</button>` : ''}
      </section>
    </div>`;
}

function renderContactPanel(ctx, room) {
  const user = roomOtherUser(room);
  if (!user) {
    ctx.innerHTML = '';
    return;
  }
  const isSelf = user.id === state.meId;
  const online = isOnline(user);
  const sharedGroups = [...state.rooms.values()].filter((entry) => entry.type === 'group' && entry.id !== room.id && roomAllowsUser(entry, user.id));
  const groupRows = sharedGroups.length
    ? sharedGroups.map((group) => `<button type="button" class="file-row" data-action="open-room" data-id="${esc(group.id)}">
        ${roomAvatarHtml(group, { size: 'sm' })}
        <span class="file-info"><strong>${esc(group.name)}</strong><small>${esc(t('header.membersCount', { count: roomHumans(group).length + roomTools(group).length + roomGroups(group).length }))}</small></span>
        ${icon('chevron-right', 'chev')}
      </button>`).join('')
    : `<p class="ctx-note">${esc(t('context.noSharedGroups'))}</p>`;

  const agent = user.agent || null;
  const agentRows = agent
    ? `<div class="profile-info">
        <div class="profile-info-row"><span class="profile-info-label">${esc(t('agent.enable'))}</span><span class="profile-info-value">${esc(agent.enabled ? t('common.yes') : t('common.no'))}</span></div>
        <div class="profile-info-row"><span class="profile-info-label">${esc(t('agent.trigger'))}</span><span class="profile-info-value">${esc(agentTriggerText(user))}</span></div>
        <div class="profile-info-row"><span class="profile-info-label">${esc(t('agent.model'))}</span><span class="profile-info-value">${esc(agent.model ? `${agent.model.providerID}/${agent.model.id || agent.model.modelID}` : t('agent.modelDefault'))}</span></div>
        <div class="profile-info-row"><span class="profile-info-label">${esc(t('common.agent'))}</span><span class="profile-info-value">${esc(agent.agentID || t('agent.agentDefault'))}</span></div>
      </div>`
    : '';

  ctx.innerHTML = `
    <header class="ctx-head">
      <h2>${esc(t('context.contactInfo'))}</h2>
      <div class="ctx-actions"><button type="button" class="icon-btn sm" data-action="close-panel" aria-label="${esc(t('common.close'))}">${icon('close')}</button></div>
    </header>
    <div class="ctx-scroll">
      <section class="ctx-hero" data-od-id="contact-summary">
        ${avatarWrapHtml(user, { size: 'lg', online, presence: online ? 'online' : 'offline' })}
        <h3>${esc(user.displayName)}${isSelf ? ` <span class="you-inline">${esc(t('common.you'))}</span>` : ''}</h3>
        <p class="ctx-topic">${esc(user.description || roleLabelFor(user))}</p>
        <div class="ctx-meta"><span class="presence-dot ${online ? 'online' : 'offline'}"></span><span>${esc(online ? t('common.online') : t('status.offline'))}</span><span class="dot"></span><span>@${esc(user.handle)}</span></div>
      </section>
      <section class="ctx-section">
        <div class="ctx-section-head"><h4>${esc(t('contact.details'))}</h4></div>
        <div class="profile-info">
          <div class="profile-info-row"><span class="profile-info-label">${esc(t('profile.role'))}</span><span class="profile-info-value">${esc(user.role || t('common.memberFallback'))}</span></div>
          <div class="profile-info-row"><span class="profile-info-label">${esc(t('profile.description'))}</span><span class="profile-info-value">${esc(user.description || t('contact.noDescription'))}</span></div>
          <div class="profile-info-row"><span class="profile-info-label">${esc(t('contact.created'))}</span><span class="profile-info-value">${esc(user.createdAt ? fmtDay(user.createdAt) : '—')}</span></div>
          <div class="profile-info-row"><span class="profile-info-label">${esc(t('contact.id'))}</span><span class="profile-info-value">${esc(user.id)}</span></div>
        </div>
      </section>
      ${agent ? `<section class="ctx-section">
        <div class="ctx-section-head"><h4>${esc(t('context.agentSummary'))}</h4></div>
        ${agentRows}
      </section>` : ''}
      <section class="ctx-section" data-od-id="contact-groups">
        <div class="ctx-section-head"><h4>${esc(t('context.sharedGroups'))}</h4><span class="ctx-count">${sharedGroups.length}</span></div>
        ${groupRows}
      </section>
      <section class="ctx-section">
        <div class="ctx-section-head"><h4>${esc(t('context.actions'))}</h4></div>
        <div class="ctx-actions-row">
          ${isSelf
            ? `<button type="button" class="btn btn-secondary" data-action="open-settings" data-tab="profile">${icon('settings')}${esc(t('context.actionEditProfile'))}</button>`
            : `<button type="button" class="btn btn-primary" data-action="open-dm" data-id="${esc(user.id)}">${icon('chat')}${esc(t('context.actionMessage'))}</button>
               <button type="button" class="btn btn-secondary" data-action="open-profile" data-user="${esc(user.id)}">${icon('info')}${esc(t('agents.viewProfile'))}</button>`}
        </div>
      </section>
    </div>`;
}

// ---------------------------------------------------------------------------
// Composer, triage and mentions
// ---------------------------------------------------------------------------

function autoGrow(el, min = 30, max = 132) {
  if (!el) return;
  el.style.height = 'auto';
  const h = el.scrollHeight;
  el.style.height = `${Math.min(Math.max(h, min), max)}px`;
}

function updateSendButton() {
  const ta = $('#composerInput');
  const btn = $('#sendBtn');
  if (!ta || !btn) return;
  const hasText = Boolean(ta.value.trim());
  btn.hidden = !hasText;
  btn.disabled = sendingMessage || !hasText;
}

function saveDraft(roomId = state.activeRoomId) {
  if (!roomId) return;
  const ta = $('#composerInput');
  if (!ta) return;
  if (ta.value) state.drafts.set(roomId, { text: ta.value, replyTo: state.replyTo || null });
  else state.drafts.delete(roomId);
}

function restoreDraft(roomId) {
  const draft = state.drafts.get(roomId);
  const ta = $('#composerInput');
  state.replyTo = draft?.replyTo || null;
  if (ta) ta.value = draft?.text || '';
}

function renderComposer() {
  const room = activeRoom();
  const ta = $('#composerInput');
  if (!room || !ta) return;
  const replyTarget = state.replyTo ? activeMessages().find((m) => m.id === state.replyTo) : null;
  if (replyTarget) {
    const author = getUser(replyTarget.authorId);
    ta.placeholder = t('chat.replyPlaceholder', { name: author?.displayName || t('common.someone') });
  } else if (room.type === 'dm') {
    const isSelfChat = (room.memberIds || []).length === 1;
    ta.placeholder = isSelfChat ? t('chat.placeholderSelf') : t('chat.placeholderDm', { name: roomDisplayName(room) });
  } else {
    ta.placeholder = t('chat.placeholderGroup', { name: roomDisplayName(room) });
  }
  const rs = $('#replyStrip');
  if (rs) {
    if (replyTarget) {
      const author = getUser(replyTarget.authorId);
      rs.hidden = false;
      rs.innerHTML = `${icon('reply')}<div class="reply-strip-body"><strong>${esc(t('chat.replyingTo'))} ${esc(author?.displayName || t('common.someone'))}</strong><p>${esc(previewText(replyTarget.text || '', 100))}</p></div><button type="button" class="icon-btn xs" data-action="cancel-reply" aria-label="${esc(t('chat.cancelReply'))}">${icon('close')}</button>`;
    } else {
      rs.hidden = true;
      rs.innerHTML = '';
    }
  }
  const stopBtn = $('#agent-stop-btn');
  if (stopBtn) stopBtn.hidden = !ownAgentReplying(room);
  updateSendButton();
  autoGrow(ta);
  renderTriage();
}

function ownAgentReplying(room) {
  if (!room || !state.meId) return false;
  if (state.pendingAsk.has(`${room.id}:${state.meId}`)) return true;
  return roomTyping(room.id).get(state.meId)?.kind === 'agent';
}

async function cancelAgentReply() {
  const room = activeRoom();
  if (!room) return;
  const btn = $('#agent-stop-btn');
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/agent/cancel', { method: 'POST', body: { roomId: room.id } });
    if (data?.cancelled) {
      clearAgentPreview(state.meId, room.id);
      state.pendingAsk.delete(`${room.id}:${state.meId}`);
      setTyping(room.id, state.meId, 'agent', false);
      renderComposer();
      showToast(t('agents.stopped'), 'info');
    }
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
    renderComposer();
  }
}

function renderTriage() {
  const bar = $('#triage-bar');
  if (!bar) return;
  const room = activeRoom();
  const batch = room ? state.triage.get(room.id) : null;
  const chips = [];
  if (batch) {
    for (const [userId, entry] of batch.users) {
      const user = getUser(userId);
      if (!user) continue;
      chips.push(`<span class="triage-chip${entry.thinking ? ' thinking' : ''}" title="${esc(t('triage.chipTitle', { name: user.displayName }))}">
        <span class="triage-name">${esc(user.displayName)}</span>
        <span class="triage-state">${esc(t(entry.thinking ? 'triage.analyzing' : 'triage.waiting'))}${entry.thinking ? '<span class="triage-dots" aria-hidden="true"><i></i><i></i><i></i></span>' : ''}</span>
      </span>`);
    }
  }
  if (!chips.length) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  bar.hidden = false;
  bar.innerHTML = `<span class="triage-label">${icon('sparkles')}<span>${esc(t('triage.title'))}</span></span><span class="triage-chips">${chips.join('')}</span>`;
}

function mentionContext() {
  const ta = $('#composerInput');
  if (!ta) return null;
  const before = ta.value.slice(0, ta.selectionStart ?? 0);
  const match = before.match(/(?:^|[\s([{,;:])@([a-zA-Z0-9_-]*)$/);
  if (!match) return null;
  const start = before.length - match[1].length - 1;
  return { start, end: ta.selectionStart, query: match[1] };
}

function hideMentionPop() {
  state.mention.open = false;
  state.mention.items = [];
  const menu = $('#mentionMenu');
  if (menu) {
    menu.hidden = true;
    menu.innerHTML = '';
  }
}

function updateMentionPop() {
  const room = activeRoom();
  const menu = $('#mentionMenu');
  if (!room || !menu) return hideMentionPop();
  const ctx = mentionContext();
  if (!ctx) return hideMentionPop();
  const query = ctx.query.toLowerCase();
  const candidates = [
    ...roomMembers(room).filter((u) => u.id !== state.meId),
    ...roomGroups(room).map(groupParticipant).filter((g) => g.handle),
  ];
  const rank = { human: 0, tool: 1, group: 2 };
  const items = candidates
    .filter((u) => !query || (u.handle || '').toLowerCase().includes(query) || (u.displayName || '').toLowerCase().includes(query))
    .sort((a, b) => {
      const ra = rank[a.kind] ?? 1;
      const rb = rank[b.kind] ?? 1;
      if (ra !== rb) return ra - rb;
      return (a.handle || '').localeCompare(b.handle || '');
    })
    .slice(0, 8);
  if (!items.length) return hideMentionPop();
  const previousId = state.mention.items[state.mention.index]?.id;
  const keepIndex = items.findIndex((u) => u.id === previousId);
  state.mention = { open: true, items, index: keepIndex === -1 ? 0 : keepIndex, start: ctx.start, end: ctx.end };
  menu.hidden = false;
  menu.innerHTML = `<div class="menu-label">${esc(t('chat.mentionTitle'))}</div>${items.map((user, index) => {
    const visual = user.kind === 'group' ? roomAvatarHtml(user, { size: 'sm' }) : avatarHtml(user, { size: 'sm', square: user.kind === 'tool' });
    const role = user.role || (user.kind === 'tool' ? t('common.tool') : user.kind === 'group' ? t('common.group') : '');
    const tag = user.kind === 'group' ? `<span class="m-type">${esc(t('common.group'))}</span>` : user.kind === 'tool' ? `<span class="m-type">${esc(t('common.tool'))}</span>` : '';
    return `<button type="button" class="mention-item${index === state.mention.index ? ' is-active' : ''}" data-action="insert-mention" data-index="${index}" role="option" aria-selected="${index === state.mention.index}">
      ${visual}<span class="mention-item-info"><strong>${esc(user.displayName)}</strong><small>@${esc(user.handle)} · ${esc(role)}</small></span>${tag}
    </button>`;
  }).join('')}`;
}

function moveMention(delta) {
  if (!state.mention.items.length) return;
  const count = state.mention.items.length;
  state.mention.index = (state.mention.index + delta + count) % count;
  const menu = $('#mentionMenu');
  if (!menu) return;
  $$('.mention-item', menu).forEach((node, index) => node.classList.toggle('is-active', index === state.mention.index));
}

function chooseMention(index) {
  const user = state.mention.items[index];
  if (!user) return;
  const ta = $('#composerInput');
  if (!ta) return;
  const { start, end } = state.mention;
  const value = ta.value;
  ta.value = `${value.slice(0, start)}@${user.handle} ${value.slice(end)}`;
  const cursor = start + user.handle.length + 2;
  ta.selectionStart = ta.selectionEnd = cursor;
  hideMentionPop();
  autoGrow(ta);
  updateSendButton();
  ta.focus();
}

function openMentionFromButton() {
  const ta = $('#composerInput');
  if (!ta) return;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? start;
  const before = ta.value.slice(0, start);
  const after = ta.value.slice(end);
  const prefix = before && !/[\s,.;:]$/.test(before) ? ' ' : '';
  const insert = `${prefix}@`;
  ta.value = before + insert + after;
  const caret = before.length + insert.length;
  ta.focus();
  try {
    ta.setSelectionRange(caret, caret);
  } catch {
    /* noop */
  }
  updateSendButton();
  autoGrow(ta);
  updateMentionPop();
}

function insertAtCursor(text) {
  const ta = $('#composerInput');
  if (!ta) return;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
  ta.selectionStart = ta.selectionEnd = start + text.length;
  renderComposer();
}

function notifyTyping() {
  if (!socket || !state.meId || !state.activeRoomId) return;
  const nowTs = Date.now();
  const ta = $('#composerInput');
  if (nowTs - lastTypingSent > 2200 && ta?.value.trim()) {
    socket.send({ type: 'typing', roomId: state.activeRoomId, userId: state.meId, state: 'start' });
    lastTypingSent = nowTs;
  }
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(() => {
    if (socket && state.activeRoomId) socket.send({ type: 'typing', roomId: state.activeRoomId, userId: state.meId, state: 'stop' });
  }, 2600);
}

function notifyTypingStop() {
  clearTimeout(typingStopTimer);
  if (socket && state.activeRoomId) socket.send({ type: 'typing', roomId: state.activeRoomId, userId: state.meId, state: 'stop' });
}

function parseAgentCommand(text) {
  const match = /^\/agent(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? { question: (match[1] || '').trim() } : null;
}

async function sendMessage() {
  if (sendingMessage) return;
  const room = activeRoom();
  const user = me();
  const ta = $('#composerInput');
  if (!room || !user || !ta) return;
  const raw = ta.value.trim();
  if (!raw) return;
  if (new TextEncoder().encode(raw).length > MAX_MESSAGE_BYTES) {
    showToast(t('chat.messageTooLong'), 'warn');
    return;
  }
  const command = parseAgentCommand(raw);
  sendingMessage = true;
  updateSendButton();
  try {
    if (command) {
      await askAgent(room, user, raw, command.question);
      return;
    }
    if (notify.usable() && notify.permission() === 'default') void notify.maybeAskOnGesture();
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}/messages`, {
      method: 'POST',
      body: { authorId: user.id, text: raw, clientId: newClientId(), parentId: state.replyTo || undefined },
    });
    onIncomingMessage(data.message);
    ta.value = '';
    state.replyTo = null;
    state.drafts.delete(room.id);
    renderComposer();
    pendingForceScroll = true;
    scrollToBottom();
    notifyTypingStop();
  } catch (error) {
    showToast(t('status.messageFailed', { error: error.message }), 'error');
  } finally {
    sendingMessage = false;
    updateSendButton();
  }
}

async function askAgent(room, user, raw, question) {
  if (!question) {
    showToast(t('chat.agentCommandEmpty'), 'warn');
    return;
  }
  if (!user.agent?.enabled) {
    showToast(t('chat.agentCommandDisabled'), 'warn');
    return;
  }
  const key = `${room.id}:${user.id}`;
  state.pendingAsk.set(key, { userId: user.id, question });
  const ta = $('#composerInput');
  if (ta) ta.value = '';
  state.replyTo = null;
  state.drafts.delete(room.id);
  renderComposer();
  pendingForceScroll = true;
  renderMessages();
  scrollToBottom();
  try {
    const result = await api('/api/agent/ask', { method: 'POST', body: { roomId: room.id, text: question } });
    state.pendingAsk.delete(key);
    if (result?.cancelled) clearAgentPreview(user.id, room.id);
    else if (result?.partial) showToast(t('agents.timeout'), 'warn');
  } catch (error) {
    state.pendingAsk.delete(key);
    if (room.id === state.activeRoomId && ta && !ta.value.trim()) {
      ta.value = raw;
    }
    showToast(t('agents.failed', { name: user.displayName, error: error.message }), 'error');
  } finally {
    renderComposer();
    if (room.id === state.activeRoomId) {
      renderMessages();
      if (pendingForceScroll) scrollToBottom();
    }
  }
}

// ---------------------------------------------------------------------------
// Socket events and incoming messages
// ---------------------------------------------------------------------------

function announce(message) {
  const live = $('#live-region');
  if (!live) return;
  const author = getUser(message.authorId) || resolveGroup(message.authorId);
  const text = previewText(message.text || '', 120);
  live.textContent = `${author?.displayName || author?.name || t('common.someone')}: ${text}`;
}

function announceIncoming(message) {
  const room = state.rooms.get(message.roomId);
  if (!room) return;
  if (!notify.shouldNotify({ message, meId: state.meId, roomId: message.roomId, activeRoomId: state.activeRoomId, hidden: document.hidden })) return;
  notify.notifyMessage({
    room,
    author: state.users.get(message.authorId),
    message,
    onClick: (roomId) => { void openRoom(roomId, { load: true, forceScroll: true }); },
  });
}

function pushNotice(message) {
  if (!message || message.kind === 'system') return;
  const room = state.rooms.get(message.roomId);
  if (!room) return;
  const author = getUser(message.authorId);
  const active = message.roomId === state.activeRoomId && !document.hidden;
  const mentionsMe = Array.isArray(message.mentions) && message.mentions.includes(state.meId);
  const kind = message.kind === 'agent' ? 'agent' : mentionsMe ? 'mention' : 'message';
  if (active && kind === 'message') return;
  const name = author?.displayName || t('common.someone');
  const text = kind === 'mention'
    ? t('notice.mention', { name, room: roomDisplayName(room) })
    : kind === 'agent'
      ? t('notice.agent', { name, room: roomDisplayName(room) })
      : t('notice.message', { name, room: roomDisplayName(room) });
  state.notices.unshift({ id: `n_${message.id}`, type: kind, text, meta: t('notice.justNow'), target: room.id, unread: true });
  if (state.notices.length > 40) state.notices.length = 40;
  renderNotice();
  renderRail();
}

function onIncomingMessage(message) {
  const room = getRoom(message.roomId);
  if (!room || !roomAllowsUser(room)) return;
  const list = state.messages.get(message.roomId);
  const exists = (list || []).some(
    (m) =>
      m.id === message.id ||
      (m.meta?.clientId && message.meta?.clientId && m.meta.clientId === message.meta.clientId && m.authorId === message.authorId),
  );
  if (!exists) {
    if (!state.messages.has(message.roomId)) state.messages.set(message.roomId, []);
    const target = state.messages.get(message.roomId);
    target.push(message);
    target.sort((a, b) => a.createdAt - b.createdAt);
  }
  room.lastMessage = message;
  room.updatedAt = message.createdAt;
  state.rooms.set(room.id, room);

  if (message.kind === 'agent') {
    for (const [key, delta] of state.deltas) {
      if (delta.userId === message.authorId && delta.roomId === message.roomId) state.deltas.delete(key);
    }
  }

  const active = message.roomId === state.activeRoomId;
  const visible = active && !document.hidden;
  const wasAtBottom = visible && atBottom();
  const follow = wasAtBottom;
  if (!exists && message.authorId !== state.meId && !follow) {
    const count = (state.unread.get(message.roomId) || 0) + 1;
    state.unread.set(message.roomId, count);
    if (message.kind === 'agent') state.unreadAgent.add(message.roomId);
  }
  if (!exists) pushNotice(message);

  if (active) {
    renderMessages();
    renderComposer();
    if (follow) scrollToBottom();
    if (visible) syncReadProgress(room, follow || atBottom());
  }
  renderSidebar();
  renderHeader();
  renderPinBar();
  renderContext();
  updateTitle();
  if (active) updateJumpLatest();
  announce(message);
}

function handleSocketEvent(event) {
  switch (event.type) {
    case 'hello':
      state.online = new Set(event.online || []);
      renderAll();
      break;
    case 'presence':
      state.online = new Set(event.users || []);
      renderSidebar();
      renderHeader();
      renderContext();
      break;
    case 'triage:start': {
      const room = getRoom(event.roomId);
      if (!room || !roomAllowsUser(room)) break;
      const sameBatch = state.triage.get(event.roomId)?.messageId === event.messageId;
      const batch = sameBatch ? state.triage.get(event.roomId) : { messageId: event.messageId, users: new Map() };
      for (const userId of event.userIds || []) {
        const previous = batch.users.get(userId);
        batch.users.set(userId, { at: Date.now(), thinking: previous?.thinking || false });
      }
      state.triage.set(event.roomId, batch);
      if (event.roomId === state.activeRoomId) renderTriage();
      break;
    }
    case 'triage:done': {
      const batch = state.triage.get(event.roomId);
      if (!batch) break;
      batch.users.delete(event.userId);
      if (!batch.users.size) state.triage.delete(event.roomId);
      if (event.roomId === state.activeRoomId) renderTriage();
      break;
    }
    case 'message': {
      const message = event.message;
      const room = getRoom(message?.roomId);
      if (!room || !roomAllowsUser(room)) break;
      announceIncoming(message);
      onIncomingMessage(message);
      break;
    }
    case 'room': {
      const room = event.room;
      if (!room || !roomAllowsUser(room)) break;
      for (const group of event.groups || []) state.groupDirectory.set(group.id, group);
      state.rooms.set(room.id, room);
      renderSidebar();
      renderContext();
      if (room.id === state.activeRoomId) {
        renderHeader();
        renderPinBar();
      }
      break;
    }
    case 'room:removed':
      removeRoomLocally(event.roomId);
      break;
    case 'room:cleared':
      clearRoomHistoryLocally(event.roomId);
      break;
    case 'user':
      state.users.set(event.user.id, event.user);
      if (event.user.id === state.meId) {
        // Keep preferences referencing the fresh profile.
      }
      renderAll();
      if (ui.modal?.type === 'profile' || ui.modal?.type === 'agents') renderModal();
      break;
    case 'user:removed':
      state.users.delete(event.userId);
      for (const room of state.rooms.values()) {
        room.memberIds = (room.memberIds || []).filter((id) => id !== event.userId);
      }
      renderAll();
      break;
    case 'agent:error': {
      clearAgentPreview(event.userId, event.roomId);
      setTyping(event.roomId, event.userId, 'agent', false);
      if (!event.triage) {
        if (event.userId === state.meId) {
          recordAgentFailure(event.roomId, event.messageId, { message: event.message_text || t('common.unknown') });
        } else {
          showToast(t('agents.failedShort'), 'error');
        }
      }
      renderComposer();
      if (event.roomId === state.activeRoomId) renderMessages();
      break;
    }
    case 'agent:delta': {
      const room = getRoom(event.roomId);
      if (!room || !roomAllowsUser(room)) break;
      if (event.text) {
        state.deltas.set(`${event.userId}:${event.roomId}`, {
          userId: event.userId,
          roomId: event.roomId,
          messageId: event.messageId,
          text: event.text,
          at: Date.now(),
        });
        if (event.roomId === state.activeRoomId && atBottom()) pendingForceScroll = true;
        scheduleRender({ messages: event.roomId === state.activeRoomId });
        if (event.roomId !== state.activeRoomId) renderSidebar();
      }
      break;
    }
    case 'agent:cancelled': {
      clearAgentPreview(event.userId, event.roomId);
      if (event.userId === state.meId) state.pendingAsk.delete(`${event.roomId}:${state.meId}`);
      setTyping(event.roomId, event.userId, 'agent', false);
      renderComposer();
      if (event.roomId === state.activeRoomId) renderMessages();
      break;
    }
    case 'agent:typing':
    case 'typing': {
      const room = getRoom(event.roomId);
      if (!room || !roomAllowsUser(room)) break;
      if (event.userId === state.meId && event.kind === 'agent' && event.state === 'start' && !event.triage && event.roomId === state.activeRoomId) {
        pendingForceScroll = true;
      }
      if (event.triage) {
        const batch = state.triage.get(event.roomId);
        const entry = batch?.users.get(event.userId);
        if (entry) {
          entry.thinking = event.state === 'start';
          entry.at = Date.now();
          if (event.roomId === state.activeRoomId) renderTriage();
        }
        break;
      }
      setTyping(event.roomId, event.userId, event.type === 'typing' ? 'human' : event.kind || 'agent', event.state === 'start');
      break;
    }
    case 'toast':
      showToast(event.code ? t(event.code, event.params || {}) : event.message, event.level || 'info');
      break;
    default:
      break;
  }
}

function setTyping(roomId, userId, kind, active) {
  if (!state.typing.has(roomId)) state.typing.set(roomId, new Map());
  const map = state.typing.get(roomId);
  if (active) {
    map.set(userId, { kind, at: Date.now() });
  } else {
    map.delete(userId);
    if (kind === 'agent') {
      const key = `${userId}:${roomId}`;
      const delta = state.deltas.get(key);
      if (delta && !activeMessages().some((m) => m.kind === 'agent' && m.parentId === delta.messageId && m.authorId === userId)) {
        delta.at = Date.now();
      }
    }
  }
  if (roomId === state.activeRoomId) scheduleRender({ messages: true });
  renderSidebar();
  renderHeader();
}

function tickEphemeral() {
  let changed = false;
  const nowTs = Date.now();
  for (const [roomId, map] of state.typing) {
    for (const [userId, entry] of map) {
      if (nowTs - entry.at > (entry.kind === 'human' ? 4500 : 60_000)) {
        map.delete(userId);
        if (roomId === state.activeRoomId) changed = true;
      }
    }
  }
  for (const [key, delta] of state.deltas) {
    if (nowTs - delta.at > (state.typing.get(delta.roomId)?.size ? 90_000 : 20_000)) {
      state.deltas.delete(key);
      changed = true;
    }
  }
  let triageChanged = false;
  for (const [roomId, batch] of state.triage) {
    for (const [userId, entry] of batch.users) {
      if (nowTs - entry.at > 45_000) {
        batch.users.delete(userId);
        triageChanged = true;
      }
    }
    if (!batch.users.size) state.triage.delete(roomId);
  }
  if (triageChanged && state.activeRoomId) renderTriage();
  if (changed) {
    renderSidebar();
    renderHeader();
    if (state.activeRoomId) renderMessages();
  }
}

function recordAgentFailure(roomId, messageId, error, extra = {}) {
  state.agentFailure.set(roomId, {
    messageId,
    text: extra.postError || (error && error.message) || t('common.unknown'),
    at: Date.now(),
    ...extra,
  });
  renderMessages();
  renderHeader();
  if (roomId !== state.activeRoomId) showToast(t('agents.failedShort'), 'error');
}

function clearAgentFailure(roomId) {
  state.agentFailure.delete(roomId);
  renderMessages();
  renderHeader();
}

async function retryAgentFailure(roomId) {
  const failure = state.agentFailure.get(roomId);
  if (!failure) return;
  state.agentFailure.delete(roomId);
  renderMessages();
  renderHeader();
  try {
    await api('/api/agent/invoke', { method: 'POST', body: { roomId, messageId: failure.messageId } });
  } catch (error) {
    state.agentFailure.set(roomId, { ...failure, text: error.message || failure.text, at: Date.now() });
    renderMessages();
  }
}

function clearAgentPreview(userId, roomId) {
  let changed = false;
  for (const [key, delta] of state.deltas) {
    if (delta.userId === userId && delta.roomId === roomId) {
      state.deltas.delete(key);
      changed = true;
    }
  }
  if (changed && roomId === state.activeRoomId) renderMessages();
}

async function runAgentForMessage(userId, message) {
  const user = getUser(userId);
  if (!user?.agent?.enabled) return;
  if (message.roomId === state.activeRoomId) {
    pendingForceScroll = true;
    scrollToBottom();
  }
  try {
    await api('/api/agent/invoke', { method: 'POST', body: { roomId: message.roomId, messageId: message.id } });
    state.agentFailure.delete(message.roomId);
    if (message.roomId === state.activeRoomId) scheduleRender({ messages: true });
  } catch (error) {
    clearAgentPreview(userId, message.roomId);
    if (error instanceof ApiError && error.status === 409) showToast(t('agents.alreadyWorking'), 'warn');
    else recordAgentFailure(message.roomId, message.id, error);
  }
}

// ---------------------------------------------------------------------------
// Aggregate rendering
// ---------------------------------------------------------------------------

function renderAll({ scroll = 'preserve' } = {}) {
  if (!state.booted) return;
  renderSidebar();
  renderHeader();
  renderPinBar();
  renderMessages();
  renderComposer();
  renderContext();
  renderRail();
  renderNotice();
  syncLayout();
  updateTitle();
  if (scroll === 'bottom') scrollToBottom();
}

function scheduleRender({ messages = false, forceScroll = false } = {}) {
  if (forceScroll) pendingForceScroll = true;
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const force = pendingForceScroll;
    pendingForceScroll = false;
    renderSidebar();
    renderHeader();
    renderPinBar();
    renderComposer();
    if (messages) renderMessages({ forceScroll: force });
    else if (force) scrollToBottom();
  });
}

function updateTitle() {
  const total = [...state.unread.values()].reduce((sum, n) => sum + n, 0);
  document.title = `${total > 0 ? `(${total}) ` : ''}${t('app.title')}`;
}

// ---------------------------------------------------------------------------
// Room navigation and history
// ---------------------------------------------------------------------------

async function openRoom(roomId, { load = true, forceScroll = false } = {}) {
  const room = getRoom(roomId);
  if (!room) return;
  const previousRoomId = state.activeRoomId;
  const scrollerEl = scroller();
  if (previousRoomId && previousRoomId !== roomId) {
    saveDraft(previousRoomId);
    if ($('#composerInput')?.value.trim()) notifyTypingStop();
    hideMentionPop();
    if (scrollerEl) scrollMemory.set(previousRoomId, { top: scrollerEl.scrollTop });
  }
  const saved = scrollMemory.get(roomId);
  state.activeRoomId = roomId;
  restoreDraft(roomId);
  ignoreReadSyncUntil = performance.now() + 500;
  setTimeout(() => {
    if (state.activeRoomId !== roomId) return;
    ignoreReadSyncUntil = 0;
    syncReadProgress(room, atBottom());
  }, 550);
  observedRoomId = null;
  localStorage.setItem(LS_ROOM, roomId);
  ui.showAllMembers = false;
  ui.panelView = 'info';
  closeSidebarOverlay();
  renderSidebar();
  renderHeader();
  renderPinBar();
  renderComposer();
  renderContext();
  renderRail();

  if (load && !state.messages.has(roomId)) {
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=80`);
      state.messages.set(roomId, data.messages || []);
      state.hasMore.set(roomId, Boolean(data.hasMore));
    } catch (error) {
      showToast(t('status.couldNotLoad', { error: error.message }), 'error');
      state.messages.set(roomId, []);
    }
  }
  const marker = readMarkers.get(roomId) || 0;
  const hasUnread = (state.messages.get(roomId) || []).some((message) => message.createdAt > marker && message.authorId !== state.meId);
  if (!forceScroll && hasUnread) {
    renderMessages();
    requestAnimationFrame(() => {
      const box = scroller();
      const divider = document.getElementById('unread-divider');
      if (!box || !divider) return;
      const boxRect = box.getBoundingClientRect();
      const rect = divider.getBoundingClientRect();
      box.scrollTop = Math.max(0, box.scrollTop + (rect.top - boxRect.top) - 16);
      updateJumpLatest();
    });
  } else if (!forceScroll && saved) {
    renderMessages();
    requestAnimationFrame(() => {
      const box = scroller();
      if (!box) return;
      box.scrollTop = Math.max(0, Math.min(saved.top, box.scrollHeight - box.clientHeight));
      updateJumpLatest();
    });
  } else {
    state.unread.set(roomId, 0);
    state.unreadAgent.delete(roomId);
    readMarkers.set(roomId, Date.now());
    if ((state.messages.get(roomId) || []).length > 0) markRoomRead(roomId, { immediate: true });
    renderMessages();
    scrollToBottom();
  }
  updateJumpLatest();
  updateTitle();
  renderSidebar();
  if (window.innerWidth <= 1023) closeSidebarOverlay();
  if (!load) $('#composerInput')?.focus();
}

async function loadOlder() {
  const room = activeRoom();
  if (!room || !state.hasMore.get(room.id)) return;
  const messages = state.messages.get(room.id) || [];
  if (!messages.length) return;
  const before = messages[0].createdAt;
  try {
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}/messages?limit=60&before=${before}`);
    const merged = [...(data.messages || []), ...messages];
    state.messages.set(room.id, merged);
    state.hasMore.set(room.id, Boolean(data.hasMore));
    const box = scroller();
    const heightBefore = box?.scrollHeight || 0;
    renderMessages();
    requestAnimationFrame(() => {
      const el = scroller();
      if (el) el.scrollTop = el.scrollHeight - heightBefore + 40;
    });
  } catch (error) {
    showToast(t('status.couldNotLoadOlder', { error: error.message }), 'error');
  }
}

function removeRoomLocally(roomId) {
  if (!state.rooms.has(roomId)) return;
  const wasActive = state.activeRoomId === roomId;
  state.rooms.delete(roomId);
  state.messages.delete(roomId);
  state.unread.delete(roomId);
  state.unreadAgent.delete(roomId);
  state.typing.delete(roomId);
  state.triage.delete(roomId);
  state.drafts.delete(roomId);
  state.agentFailure.delete(roomId);
  readMarkers.delete(roomId);
  const pendingRead = markRoomRead.timers?.get(roomId);
  if (pendingRead) {
    clearTimeout(pendingRead);
    markRoomRead.timers.delete(roomId);
  }
  for (const key of [...state.pendingAsk.keys()]) if (key.startsWith(`${roomId}:`)) state.pendingAsk.delete(key);
  for (const [key, delta] of [...state.deltas]) if (delta.roomId === roomId) state.deltas.delete(key);
  if (wasActive) {
    state.activeRoomId = sortedRooms()[0]?.id || null;
    if (state.activeRoomId) void openRoom(state.activeRoomId, { load: true, forceScroll: true });
    else renderAll();
  } else {
    renderAll();
  }
}

function clearRoomHistoryLocally(roomId) {
  const room = getRoom(roomId);
  const wasActive = state.activeRoomId === roomId;
  state.messages.set(roomId, []);
  state.hasMore.set(roomId, false);
  state.unread.delete(roomId);
  state.unreadAgent.delete(roomId);
  state.typing.delete(roomId);
  state.triage.delete(roomId);
  state.agentFailure.delete(roomId);
  for (const key of [...state.pendingAsk.keys()]) if (key.startsWith(`${roomId}:`)) state.pendingAsk.delete(key);
  for (const [key, delta] of [...state.deltas]) if (delta.roomId === roomId) state.deltas.delete(key);
  if (room) {
    room.lastMessage = null;
    room.updatedAt = Date.now();
    state.rooms.set(roomId, room);
  }
  if (wasActive) {
    state.replyTo = null;
    readMarkers.set(roomId, Date.now());
    rendered.roomId = null;
    rendered.ids = [];
    rendered.lastDay = null;
    rendered.transient = '';
    rendered.people = '';
    renderMessages();
    renderHeader();
    renderPinBar();
    renderComposer();
    renderContext();
    updateTitle();
    updateJumpLatest();
  }
  renderSidebar();
}

async function deleteGroup(room) {
  openConfirm({
    title: t('room.delete'),
    body: t('room.deleteConfirmBody', { name: roomDisplayName(room) }),
    confirmLabel: t('room.delete'),
    danger: true,
    onConfirm: async () => {
      await api(`/api/rooms/${encodeURIComponent(room.id)}`, { method: 'DELETE' });
      removeRoomLocally(room.id);
      showToast(t('profile.removed'), 'success');
    },
  });
}

async function clearRoomHistory(room) {
  openConfirm({
    title: t('room.clearHistory'),
    body: t('room.clearHistoryConfirmBody', { name: roomDisplayName(room) }),
    confirmLabel: t('room.clearHistory'),
    danger: true,
    onConfirm: async () => {
      await api(`/api/rooms/${encodeURIComponent(room.id)}/messages`, { method: 'DELETE' });
      clearRoomHistoryLocally(room.id);
      showToast(t('room.cleared'), 'success');
    },
  });
}

async function openDm(userId) {
  if (!me()) return;
  const self = userId === state.meId;
  const existing = [...state.rooms.values()].find((room) => {
    if (room.type !== 'dm') return false;
    if (self) return (room.memberIds || []).length === 1 && room.memberIds[0] === state.meId;
    return room.memberIds.includes(state.meId) && room.memberIds.includes(userId);
  });
  if (existing) {
    closeModal();
    await openRoom(existing.id);
    return;
  }
  try {
    const data = await api('/api/rooms', {
      method: 'POST',
      body: {
        type: 'dm',
        memberIds: self ? [state.meId] : [state.meId, userId],
        createdBy: state.meId,
        ...(self ? { name: me()?.displayName || '', topic: t('room.selfTopic') } : {}),
      },
    });
    state.rooms.set(data.room.id, data.room);
    closeModal();
    await openRoom(data.room.id, { load: true, forceScroll: true });
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function openToolConversation(toolId) {
  const tool = getUser(toolId);
  if (!tool || tool.kind !== 'tool') return;
  const existing = sortedRooms().find((room) => {
    if (room.type !== 'group' || room.createdBy !== state.meId) return false;
    const ids = room.memberIds || [];
    return ids.length === 1 && ids[0] === toolId;
  });
  if (existing) {
    closeModal();
    await openRoom(existing.id);
    return;
  }
  try {
    const data = await api('/api/rooms', {
      method: 'POST',
      body: { type: 'group', name: tool.displayName, topic: tool.description || '', memberIds: [toolId] },
    });
    state.rooms.set(data.room.id, data.room);
    closeModal();
    await openRoom(data.room.id, { load: true, forceScroll: true });
  } catch (error) {
    showToast(error.message, 'error');
  }
}

// ---------------------------------------------------------------------------
// Notifications popover
// ---------------------------------------------------------------------------

function noticeItems() {
  const items = [...state.notices];
  const seenRooms = new Set(items.map((n) => n.target));
  for (const room of sortedRooms()) {
    if (items.length >= 40) break;
    if (!(state.unread.get(room.id) > 0) || seenRooms.has(room.id)) continue;
    const last = lastMessage(room);
    if (!last) continue;
    const author = getUser(last.authorId);
    const name = author?.displayName || t('common.someone');
    const kind = last.kind === 'agent' ? 'agent' : 'message';
    const text = kind === 'agent'
      ? t('notice.agent', { name, room: roomDisplayName(room) })
      : t('notice.message', { name, room: roomDisplayName(room) });
    items.push({ id: `room:${room.id}`, type: kind, text, meta: fmtRelative(last.createdAt), target: room.id, unread: true });
  }
  return items;
}

function renderNotice() {
  const pop = $('#noticePopover');
  if (!pop) return;
  if (!ui.noticeOpen) {
    pop.hidden = true;
    pop.innerHTML = '';
    return;
  }
  const items = noticeItems();
  ui.noticeItems = items;
  const unread = items.filter((n) => n.unread).length;
  pop.hidden = false;
  const icons = { mention: 'at', agent: 'sparkles', message: 'bell' };
  const tones = { mention: 'blue', agent: 'green', message: 'ink' };
  pop.innerHTML = `<div class="notice-head">
    <div><h2>${esc(t('notice.title'))}</h2><p>${unread ? esc(t('notice.unreadCount', { count: unread })) : esc(t('notice.allRead'))}</p></div>
    ${unread ? `<button type="button" class="text-btn" data-action="mark-all-read">${esc(t('notice.markAllRead'))}</button>` : ''}
  </div>
  <div class="notice-list">
    ${items.length
      ? items.map((n) => `<button type="button" class="notice-item ${n.unread ? 'is-unread' : ''}" data-action="notice-pick" data-id="${esc(n.id)}">
          <span class="notice-icon tone-${tones[n.type] || 'ink'}">${icon(icons[n.type] || 'bell')}</span>
          <span class="notice-body"><strong>${esc(n.text)}</strong><small>${esc(n.meta)}</small></span>
          ${n.unread ? '<span class="unread-dot" aria-label="unread"></span>' : ''}
        </button>`).join('')
      : `<div class="empty-state" style="padding:24px 12px"><p>${esc(t('notice.none'))}</p></div>`}
  </div>`;
}

function pickNotice(id) {
  const notice = (ui.noticeItems || noticeItems()).find((n) => n.id === id);
  if (!notice) return;
  notice.unread = false;
  ui.noticeOpen = false;
  renderNotice();
  renderRail();
  if (!notice.target || !state.rooms.has(notice.target)) {
    showToast(t('notice.archived'), 'info');
    return;
  }
  void openRoom(notice.target);
}

function markAllNoticesRead() {
  for (const notice of state.notices) notice.unread = false;
  const now = Date.now();
  for (const room of state.rooms.values()) {
    if ((state.unread.get(room.id) || 0) > 0) {
      state.unread.set(room.id, 0);
      state.unreadAgent.delete(room.id);
      readMarkers.set(room.id, now);
      markRoomRead(room.id, { immediate: true, at: now });
    }
  }
  renderNotice();
  renderSidebar();
  renderRail();
  updateTitle();
}

// ---------------------------------------------------------------------------
// Popover (message actions menu)
// ---------------------------------------------------------------------------

function renderPopover() {
  const root = $('#popoverRoot');
  if (!root) return;
  const pop = ui.popover;
  if (!pop) {
    root.innerHTML = '';
    return;
  }
  const message = (state.messages.get(state.activeRoomId) || []).find((m) => m.id === pop.msgId);
  if (!message) {
    ui.popover = null;
    root.innerHTML = '';
    return;
  }
  const author = getUser(message.authorId);
  const meUser = me();
  const askAgent = author && author.id !== state.meId && author.kind === 'human' && meUser?.agent?.enabled;
  root.innerHTML = `<div class="msg-popover msg-menu" style="top:${pop.top}px;left:${pop.left}px" role="menu" aria-label="${esc(t('chat.more'))}">
    <button type="button" data-action="copy-msg" data-msg="${esc(message.id)}" role="menuitem">${icon('copy')}${esc(t('chat.copyText'))}</button>
    <button type="button" data-action="start-reply" data-msg="${esc(message.id)}" role="menuitem">${icon('reply')}${esc(t('chat.reply'))}</button>
    ${author?.handle ? `<button type="button" data-action="mention-author" data-msg="${esc(message.id)}" role="menuitem">${icon('at')}${esc(t('chat.mentionHandle', { handle: author.handle }))}</button>` : ''}
    ${askAgent ? `<button type="button" data-action="ask-agent-msg" data-msg="${esc(message.id)}" role="menuitem">${icon('sparkles')}${esc(t('chat.runMyAgent'))}</button>` : ''}
  </div>`;
}

function openMsgMenu(btn, msgId) {
  const rect = btn.getBoundingClientRect();
  const width = 196;
  const height = 160;
  const left = clamp(rect.right - width, 8, window.innerWidth - width - 8);
  let top = rect.bottom + 6;
  if (top + height > window.innerHeight - 8) top = rect.top - height - 6;
  ui.popover = { type: 'menu', msgId, top: Math.max(8, top), left };
  renderPopover();
}

// ---------------------------------------------------------------------------
// Modals
// ---------------------------------------------------------------------------

function openModal(type, data = {}) {
  if (!ui.modal) {
    const active = document.activeElement;
    ui.lastFocus = active && active !== document.body ? active : null;
  }
  ui.modal = { type, ...data };
  if (type === 'agents') {
    ui.agentQuery = '';
    ui.agentFilter = 'all';
  }
  if (type === 'search') {
    ui.searchQuery = '';
    ui.searchIndex = 0;
    ui.searchItems = [];
  }
  if (type === 'create-group') ui.createKind = 'people';
  if (type === 'settings' && data.tab) ui.settingsTab = data.tab;
  ui.noticeOpen = false;
  renderNotice();
  renderModal();
}

function closeModal(restoreFocus = true) {
  if (!ui.modal) return;
  const focusTarget = ui.lastFocus;
  if (ui.previewBlob) {
    URL.revokeObjectURL(ui.previewBlob);
    ui.previewBlob = null;
  }
  ui.pendingAvatar = null;
  ui.detectedAgent = null;
  ui.modal = null;
  const root = $('#modalRoot');
  if (root) root.innerHTML = '';
  ui.lastFocus = null;
  if (restoreFocus && focusTarget && document.contains(focusTarget)) {
    try {
      focusTarget.focus({ preventScroll: true });
    } catch {
      /* noop */
    }
  }
}

function modalHead(iconName, title, desc, { danger = false, closeAction = 'close-modal' } = {}) {
  return `<div class="modal-head">
    <div class="modal-icon ${danger ? 'danger' : ''}">${icon(iconName)}</div>
    <div class="modal-head-copy"><h2 id="modalTitle">${title}</h2>${desc ? `<p>${desc}</p>` : ''}</div>
    <button type="button" class="icon-btn" data-action="${closeAction}" aria-label="${esc(t('common.close'))}">${icon('close')}</button>
  </div>`;
}

function renderModal() {
  const root = $('#modalRoot');
  if (!root) return;
  const modal = ui.modal;
  if (!modal) {
    root.innerHTML = '';
    return;
  }
  let html = '';
  let layerClass = 'modal-layer';
  if (modal.type === 'create-group') html = createGroupModal();
  else if (modal.type === 'agents') html = agentsModal();
  else if (modal.type === 'search') {
    html = searchModal();
    layerClass += ' search-layer';
  } else if (modal.type === 'group-settings') html = groupSettingsModal(modal);
  else if (modal.type === 'settings') html = settingsModal();
  else if (modal.type === 'tool-editor') html = toolEditorModal(modal);
  else if (modal.type === 'tool-builder') html = toolBuilderModal();
  else if (modal.type === 'profile') html = profileModal(modal);
  else if (modal.type === 'confirm') html = confirmModal(modal);
  if (!html) {
    root.innerHTML = '';
    return;
  }
  root.innerHTML = `<div class="${layerClass}">${html}</div>`;
  if (modal.type === 'agents') renderAgentResults();
  else if (modal.type === 'search') renderSearchResults();
  else if (modal.type === 'tool-editor' && !modal.userId) void hydrateToolTemplatePicker();
  else if (modal.type === 'create-group') updateCreateGroupCounts();
  else if (modal.type === 'group-settings') updateGroupSettingsCounts();
  const auto = root.querySelector('[data-autofocus]');
  if (auto) {
    try {
      auto.focus({ preventScroll: true });
      if (typeof auto.select === 'function' && auto.tagName === 'INPUT') auto.select();
    } catch {
      /* noop */
    }
  }
  if (modal.type === 'settings') hydrateSettingsCapabilities();
}

function checkRowHtml(entity, { checked = false, locked = false, kind = 'user' } = {}) {
  const name = entity.displayName || entity.name || entity.handle;
  const role = kind === 'group'
    ? (entity.topic || t('room.groupConversation'))
    : kind === 'tool'
      ? `${t('common.tool')} · @${entity.handle}`
      : `${roleLabelFor(entity)} · @${entity.handle}`;
  const visual = kind === 'group' ? roomAvatarHtml(entity, { size: 'sm' }) : avatarHtml(entity, { size: 'sm', square: kind === 'tool' });
  const badge = kind === 'group' ? `<span class="ctx-tag">${esc(t('common.group'))}</span>` : kind === 'tool' ? `<span class="ctx-tag">${esc(t('common.tool'))}</span>` : '';
  return `<label class="check-row${locked ? ' locked' : ''}" title="${locked ? esc(t('room.memberLocked')) : ''}">
    <input type="checkbox" name="memberIds" value="${esc(entity.id)}" ${checked ? 'checked' : ''} ${locked ? 'disabled' : ''}>
    <span class="check-box">${icon('check')}</span>
    ${visual}
    <span class="cr-main"><span class="cr-name">${esc(name)}</span><span class="cr-role">${esc(role)}</span></span>
    ${badge}
  </label>`;
}

function createGroupModal() {
  const humans = [...state.users.values()].filter((u) => u.kind === 'human' && u.id !== state.meId);
  const myTools = [...state.users.values()].filter((u) => u.kind === 'tool' && (u.ownerId === state.meId || !u.ownerId));
  const groups = myGroupParticipants().filter((g) => g.id !== state.activeRoomId);
  const meUser = me();
  const peopleOptions = (meUser ? checkRowHtml(meUser, { checked: true, locked: true, kind: 'user' }) : '')
    + humans.map((u) => checkRowHtml(u, { kind: 'user' })).join('');
  const toolOptions = myTools.length
    ? myTools.map((u) => checkRowHtml(u, { kind: 'tool' })).join('')
    : `<p class="ctx-note">${esc(t('sidebar.noToolsYet'))} <button type="button" class="text-btn" data-action="open-tool-create">${esc(t('agents.createTool'))}</button></p>`;
  const groupOptions = groups.length
    ? groups.map((g) => checkRowHtml(g, { kind: 'group' })).join('')
    : `<p class="ctx-note">${esc(t('sidebar.noParticipantsYet'))}</p>`;
  const kind = ui.createKind;
  return `<div class="modal modal-md" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="create-group-modal">
    ${modalHead('users', t('room.new'), t('room.newSubtitle'))}
    <form id="createGroupForm" novalidate>
      <div class="modal-body">
        <div class="field">
          <label for="groupName">${esc(t('room.name'))}</label>
          <input type="text" id="groupName" name="groupName" maxlength="60" autocomplete="off" placeholder="${esc(t('room.namePlaceholder'))}" data-autofocus>
        </div>
        <div class="field">
          <label for="groupTopic">${esc(t('room.topic'))}</label>
          <textarea id="groupTopic" name="groupTopic" rows="2" maxlength="200" placeholder="${esc(t('room.topicPlaceholder'))}"></textarea>
        </div>
        <fieldset class="field">
          <legend>${esc(t('room.kindLegend'))}</legend>
          <div class="seg-options">
            <label class="seg-option"><input type="radio" name="kind" value="people" ${kind === 'people' ? 'checked' : ''}><span>${esc(t('room.kindPeople'))}</span></label>
            <label class="seg-option"><input type="radio" name="kind" value="tools" ${kind === 'tools' ? 'checked' : ''}><span>${esc(t('room.kindTools'))}</span></label>
            <label class="seg-option"><input type="radio" name="kind" value="groups" ${kind === 'groups' ? 'checked' : ''}><span>${esc(t('room.kindGroups'))}</span></label>
          </div>
          <p class="field-hint">${esc(kind === 'people' ? t('room.creatorHint') : kind === 'tools' ? t('room.toolsOnlyHint') : t('room.groupsOnlyHint'))}</p>
        </fieldset>
        <div class="form-section" data-kind-section="people" ${kind === 'people' ? '' : 'hidden'}>
          <div class="field-label"><span>${esc(t('room.kindPeople'))}</span><span class="field-count" id="membersCount"></span></div>
          <div class="member-checks">${peopleOptions}</div>
        </div>
        <div class="form-section" data-kind-section="tools" ${kind === 'tools' ? '' : 'hidden'}>
          <div class="field-label"><span>${esc(t('room.kindTools'))}</span><span class="field-count" id="toolsCount"></span></div>
          <div class="member-checks">${toolOptions}</div>
        </div>
        <div class="form-section" data-kind-section="groups" ${kind === 'groups' ? '' : 'hidden'}>
          <div class="field-label"><span>${esc(t('room.kindGroups'))}</span><span class="field-count" id="groupsCount"></span></div>
          <div class="member-checks">${groupOptions}</div>
        </div>
      </div>
      <div class="modal-foot">
        <div class="foot-right">
          <button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-od-id="submit-create-group">${esc(t('room.create'))}</button>
        </div>
      </div>
    </form>
  </div>`;
}

function updateCreateGroupCounts() {
  const form = $('#createGroupForm');
  if (!form) return;
  const kind = form.querySelector('input[name="kind"]:checked')?.value || 'people';
  const active = form.querySelector(`[data-kind-section="${kind}"]`);
  const checked = active ? active.querySelectorAll('input[name="memberIds"]:checked').length : 0;
  const target = kind === 'people' ? $('#membersCount') : kind === 'tools' ? $('#toolsCount') : $('#groupsCount');
  if (!target) return;
  if (kind === 'people') target.textContent = t('room.membersSelected', { count: checked });
  else if (kind === 'tools') target.textContent = t('room.selectedTools', { count: checked });
  else target.textContent = t('room.selectedGroups', { count: checked });
}

function updateGroupSettingsCounts() {
  const form = $('#groupSettingsForm');
  const target = $('#gsMembersCount');
  if (!form || !target) return;
  const count = form.querySelectorAll('input[name="memberIds"]:checked').length;
  target.textContent = t('room.membersSelected', { count });
}

async function handleCreateGroup(form) {
  const nameEl = form.elements.groupName;
  const name = nameEl.value.trim();
  if (!name) {
    showToast(t('room.namePlaceholder'), 'warn');
    nameEl.focus();
    return;
  }
  const kind = form.querySelector('input[name="kind"]:checked')?.value || 'people';
  const section = form.querySelector(`[data-kind-section="${kind}"]`);
  const memberIds = section ? [...section.querySelectorAll('input[name="memberIds"]:checked:not(:disabled)')].map((input) => input.value) : [];
  if (kind === 'people') {
    if (memberIds.length < 1) return showToast(t('room.pickTwo'), 'warn');
  } else if (kind === 'tools') {
    if (!memberIds.length) return showToast(t('room.pickOneTool'), 'warn');
  } else if (!memberIds.length) return showToast(t('room.pickOneGroup'), 'warn');
  try {
    const data = await api('/api/rooms', {
      method: 'POST',
      body: {
        type: 'group',
        name,
        topic: form.elements.groupTopic.value.trim(),
        memberIds: kind === 'people' ? memberIds : memberIds,
        createdBy: state.meId,
      },
    });
    state.rooms.set(data.room.id, data.room);
    closeModal(false);
    if (mqDesktop.matches) setPanelOpen(true);
    await openRoom(data.room.id, { load: true, forceScroll: true });
    renderAll();
    showToast(t('room.created', { name: roomDisplayName(data.room) }), 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function agentsModal() {
  return `<div class="modal modal-lg" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="agents-modal">
    ${modalHead('bot', t('agents.modalTitle'), t('agents.modalSubtitle'))}
    <div class="modal-body">
      <div class="agent-toolbar">
        <label class="search-input">${icon('search')}<input type="search" id="agentSearch" placeholder="${esc(t('agents.searchPlaceholder'))}" aria-label="${esc(t('agents.searchPlaceholder'))}" value="${esc(ui.agentQuery)}" autocomplete="off" data-autofocus></label>
        <div class="filter-chips" role="group" aria-label="${esc(t('agents.searchPlaceholder'))}">
          ${[
            ['all', 'agents.filterAll'],
            ['people', 'agents.filterPeople'],
            ['agents', 'agents.filterAgents'],
            ['tools', 'agents.filterTools'],
          ].map(([id, key]) => `<button type="button" class="filter-chip ${ui.agentFilter === id ? 'is-active' : ''}" data-action="agent-filter" data-filter="${id}" aria-pressed="${ui.agentFilter === id}">${esc(t(key))}</button>`).join('')}
        </div>
      </div>
      <div id="agentGrid" class="agent-grid" aria-live="polite"></div>
      <p class="modal-note">${icon('info')}${esc(t('agents.note'))}</p>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn btn-soft" data-action="open-tool-create">${icon('plus')}${esc(t('agents.createTool'))}</button>
      <div class="foot-right"><button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.close'))}</button></div>
    </div>
  </div>`;
}

function activeGroupKind(room) {
  if (!room || room.type !== 'group') return null;
  if (roomGroups(room).length) return 'groups';
  if (roomTools(room).length) return 'tools';
  return 'people';
}

function canAddToActiveGroup(user) {
  const room = activeRoom();
  if (!room || room.type !== 'group' || !user) return false;
  if ((room.memberIds || []).includes(user.id) || room.createdBy === user.id) return false;
  const kind = activeGroupKind(room);
  if (kind === 'people' && user.kind === 'human' && user.id !== state.meId) return true;
  if (kind === 'tools' && user.kind === 'tool' && (user.ownerId === state.meId || !user.ownerId)) return true;
  return false;
}

function renderAgentResults() {
  const grid = $('#agentGrid');
  if (!grid) return;
  const query = ui.agentQuery.trim().toLowerCase();
  let people = [...state.users.values()].filter((u) => u.kind === 'human');
  const myTools = [...state.users.values()].filter((u) => u.kind === 'tool' && (u.ownerId === state.meId || !u.ownerId));
  let items = [];
  if (ui.agentFilter === 'all') items = [...people, ...myTools];
  else if (ui.agentFilter === 'people') items = people;
  else if (ui.agentFilter === 'agents') items = people.filter((u) => u.agent?.enabled);
  else if (ui.agentFilter === 'tools') items = myTools;
  if (query) {
    items = items.filter((u) => `${u.displayName} ${u.role || ''} ${u.description || ''} @${u.handle}`.toLowerCase().includes(query));
  }
  if (!items.length) {
    grid.innerHTML = `<div class="agent-empty">${icon('search')}<span>${esc(t('agents.empty'))}</span><button type="button" class="text-btn" data-action="reset-agent-filter">${esc(t('agents.resetFilter'))}</button></div>`;
    return;
  }
  grid.innerHTML = items.map((user) => {
    const isTool = user.kind === 'tool';
    const isAgent = user.kind === 'human' && user.agent?.enabled;
    const canAdd = canAddToActiveGroup(user);
    const inGroup = (() => {
      const room = activeRoom();
      if (!room || room.type !== 'group') return false;
      if (user.id === state.meId) return true;
      if ((room.memberIds || []).includes(user.id)) return true;
      return false;
    })();
    const tags = [
      isTool ? `<span>${esc(t('common.tool'))}</span>` : isAgent ? `<span>${esc(t('agents.typeAgent'))}</span>` : `<span>${esc(t('agents.typePerson'))}</span>`,
      user.role ? `<span>${esc(user.role)}</span>` : '',
      isTool ? `<span class="agent-mode">${esc(t('agents.owner', { name: getUser(user.ownerId)?.displayName || '—' }))}</span>` : `<span class="agent-mode">${esc(isAgent ? t('agents.enabled') : t('agents.disabled'))}</span>`,
    ].join('');
    const ownerName = getUser(user.ownerId)?.displayName || '—';
    const desc = user.description || (isTool ? user.tool?.description || t('common.tool') : t('common.memberFallback'));
    const footer = `<div class="agent-option-foot">
      <span class="agent-avail">${icon(isTool ? 'code' : isAgent ? 'check-circle' : 'users')}${esc(isTool ? t('agents.owner', { name: ownerName }) : isAgent ? t('agents.enabled') : t('agents.disabled'))}</span>
      <div class="agent-option-actions">
        <button type="button" class="soft-btn sm" data-action="open-profile" data-user="${esc(user.id)}">${esc(t('agents.viewProfile'))}</button>
        ${isTool ? `<button type="button" class="soft-btn sm" data-action="edit-user" data-user="${esc(user.id)}">${esc(t('agents.editTool'))}</button>` : ''}
        ${inGroup && activeRoom()?.type === 'group' ? `<button type="button" class="add-agent-btn" disabled>${icon('check')}${esc(t('agents.inGroup'))}</button>` : canAdd ? `<button type="button" class="add-agent-btn" data-action="add-to-group" data-user="${esc(user.id)}">${icon('plus')}${esc(t('agents.addToGroup'))}</button>` : ''}
      </div>
    </div>`;
    return `<article class="agent-option${inGroup && activeRoom()?.type === 'group' ? ' is-added' : ''}" data-od-id="agent-option-${esc(user.id)}">
      <div class="agent-option-top">${avatarHtml(user, { square: isTool })}<div class="agent-option-copy"><h3>${esc(user.displayName)}<span class="agent-role-sep">${esc(roleLabelFor(user))}</span></h3><p>${esc(desc)}</p></div></div>
      <div class="agent-tags">${tags}</div>
      ${footer}
    </article>`;
  }).join('');
}

async function addParticipantToActiveGroup(userId) {
  const room = activeRoom();
  const user = getUser(userId);
  if (!room || room.type !== 'group' || !user || !canAddToActiveGroup(user)) return;
  try {
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}`, {
      method: 'PATCH',
      body: { memberIds: [...(room.memberIds || []), userId] },
    });
    state.rooms.set(data.room.id, data.room);
    renderAll();
    renderModal();
    showToast(t('agents.addedToast', { name: user.displayName, room: roomDisplayName(room) }), 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function searchModal() {
  return `<div class="modal modal-search" role="dialog" aria-modal="true" aria-label="${esc(t('common.search'))}" data-od-id="search-modal">
    <div class="search-box">${icon('search')}<input type="search" id="globalSearch" placeholder="${esc(t('search.placeholder'))}" autocomplete="off" aria-label="${esc(t('search.placeholder'))}" value="${esc(ui.searchQuery)}" data-autofocus><kbd>${esc(t('search.escHint'))}</kbd></div>
    <div class="search-results" id="searchResults" role="listbox" aria-label="${esc(t('common.search'))}"></div>
    <div class="search-foot"><span><kbd>↑</kbd><kbd>↓</kbd> ${esc(t('common.select'))}</span><span><kbd>Enter</kbd> ${esc(t('common.open'))}</span><span><kbd>Esc</kbd> ${esc(t('common.close'))}</span></div>
  </div>`;
}

function buildSearchItems() {
  const q = ui.searchQuery.trim().toLowerCase();
  const items = [];
  const actions = [
    { kind: 'action', id: 'create-group', label: t('search.actionNewGroup'), desc: t('search.actionNewGroupDesc'), icon: 'users' },
    { kind: 'action', id: 'agents', label: t('search.actionAgents'), desc: t('search.actionAgentsDesc'), icon: 'bot' },
    { kind: 'action', id: 'settings', label: t('search.actionSettings'), desc: t('search.actionSettingsDesc'), icon: 'settings' },
  ];
  for (const action of actions) {
    if (!q || `${action.label} ${action.desc}`.toLowerCase().includes(q)) items.push({ ...action, group: t('search.actions') });
  }
  for (const room of sortedRooms()) {
    const label = roomDisplayName(room);
    const desc = room.type === 'group' ? room.topic || t('room.groupConversation') : `@${roomOtherUser(room)?.handle || ''}`;
    if (q && !`${label} ${desc} ${previewText(lastMessage(room)?.text || '', 100)}`.toLowerCase().includes(q)) continue;
    items.push({
      kind: 'room',
      id: room.id,
      label,
      desc,
      color: toneFor(room.id),
      short: room.type === 'dm' ? shortOf(label) : shortOf(label),
      square: room.type === 'group',
      group: t('search.conversations'),
    });
  }
  for (const user of state.users.values()) {
    if (q && !`${user.displayName} ${user.role || ''} ${user.description || ''} ${user.handle}`.toLowerCase().includes(q)) continue;
    items.push({
      kind: user.kind === 'tool' ? 'tool' : 'user',
      id: user.id,
      label: user.displayName,
      desc: `${roleLabelFor(user)} · @${user.handle}`,
      color: toneFor(user.id),
      short: shortOf(user.displayName),
      square: user.kind === 'tool',
      group: t('search.peopleTools'),
    });
  }
  return items;
}

function renderSearchResults() {
  const box = $('#searchResults');
  if (!box) return;
  const items = buildSearchItems();
  ui.searchItems = items;
  if (!items.length) {
    ui.searchIndex = -1;
    box.innerHTML = `<div class="search-empty">${esc(t('search.noResults', { query: ui.searchQuery.trim() }))}</div>`;
    return;
  }
  if (ui.searchIndex < 0 || ui.searchIndex >= items.length) ui.searchIndex = 0;
  let html = '';
  let lastGroup = '';
  let idx = -1;
  for (const item of items) {
    if (item.group !== lastGroup) {
      html += `<div class="search-group-label">${esc(item.group)}</div>`;
      lastGroup = item.group;
    }
    idx += 1;
    const selected = idx === ui.searchIndex;
    const visual = item.kind === 'action'
      ? `<span class="search-item-icon">${icon(item.icon)}</span>`
      : `<span class="avatar ${item.square ? 'square' : ''} tone-${item.color}" aria-hidden="true">${esc(item.short)}</span>`;
    html += `<button type="button" class="search-item ${selected ? 'is-selected' : ''}" data-action="search-pick" data-index="${idx}" role="option" aria-selected="${selected}">
      ${visual}<span class="search-item-info"><strong>${esc(item.label)}</strong><small>${esc(item.desc)}</small></span><span class="enter-hint">↵</span>
    </button>`;
  }
  box.innerHTML = html;
}

function pickSearchItem(item) {
  if (!item) return;
  if (item.kind === 'action') {
    if (item.id === 'create-group') openModal('create-group');
    else if (item.id === 'agents') openModal('agents');
    else if (item.id === 'settings') openModal('settings');
    return;
  }
  if (item.kind === 'room') {
    closeModal(false);
    void openRoom(item.id);
    return;
  }
  closeModal(false);
  openProfileModal(item.id);
}

function handleSearchKey(event) {
  const items = ui.searchItems || buildSearchItems();
  if (!items.length) return;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    ui.searchIndex = (ui.searchIndex + 1) % items.length;
    renderSearchResults();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    ui.searchIndex = (ui.searchIndex - 1 + items.length) % items.length;
    renderSearchResults();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    pickSearchItem(items[clamp(ui.searchIndex, 0, items.length - 1)]);
  }
}

function groupSettingsModal(modal) {
  const room = getRoom(modal.roomId) || activeRoom();
  if (!room) return '';
  const isCreator = room.createdBy === state.meId;
  const members = roomMembers(room);
  const groupsOnly = roomGroups(room).length > 0;
  const toolsOnly = !groupsOnly && members.some((u) => u.kind === 'tool');
  const lockedIds = groupsOnly || toolsOnly
    ? new Set(isCreator ? [] : room.memberIds)
    : new Set(isCreator ? [room.createdBy] : room.memberIds);
  const candidates = new Map();
  if (groupsOnly) {
    for (const group of myGroupParticipants()) if (group.id !== room.id) candidates.set(group.id, group);
    for (const memberId of room.memberIds || []) {
      if (candidates.has(memberId)) continue;
      const group = state.groupDirectory.get(memberId) || state.rooms.get(memberId);
      if (group && group.type === 'group') candidates.set(memberId, groupParticipant(group));
    }
  } else if (toolsOnly) {
    for (const user of state.users.values()) if (user.kind === 'tool' && (user.ownerId === state.meId || !user.ownerId)) candidates.set(user.id, user);
    for (const memberId of room.memberIds || []) {
      if (candidates.has(memberId)) continue;
      const tool = getUser(memberId);
      if (tool && tool.kind === 'tool') candidates.set(memberId, tool);
    }
  } else {
    for (const user of state.users.values()) if (user.kind === 'human') candidates.set(user.id, user);
  }
  const selected = new Set(room.memberIds || []);
  const rows = [...candidates.values()].map((entity) => checkRowHtml(entity, {
    checked: selected.has(entity.id),
    locked: lockedIds.has(entity.id),
    kind: entity.kind === 'group' ? 'group' : entity.kind === 'tool' ? 'tool' : 'user',
  })).join('');
  return `<div class="modal modal-md" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="group-settings-modal">
    ${modalHead('settings', t('room.groupSettings'), esc(t('room.groupSettingsSubtitle', { name: room.name })))}
    <form id="groupSettingsForm" data-group="${esc(room.id)}" novalidate>
      <div class="modal-body">
        <div class="field"><label for="gsName">${esc(t('room.name'))}</label><input type="text" id="gsName" name="name" maxlength="60" autocomplete="off" value="${esc(room.name)}" data-autofocus></div>
        <div class="field"><label for="gsTopic">${esc(t('room.topic'))}</label><textarea id="gsTopic" name="topic" rows="3" maxlength="200" placeholder="${esc(t('room.topicPlaceholder'))}">${esc(room.topic || '')}</textarea></div>
        <div class="form-section">
          <div class="field-label"><span>${esc(t('common.members'))}</span><span class="field-count" id="gsMembersCount"></span></div>
          <div class="member-checks">${rows || `<p class="ctx-note">${esc(t('room.nobodyLeft'))}</p>`}</div>
          ${!isCreator ? `<p class="field-hint">${esc(t('room.editHint'))}</p>` : ''}
        </div>
        <div class="form-section">
          <div class="field-label"><span>${esc(t('room.settingsActions'))}</span></div>
          <div class="inline-actions">
            <button type="button" class="btn btn-secondary small" data-action="clear-history">${icon('trash')}${esc(t('room.clearHistory'))}</button>
            ${isCreator ? `<button type="button" class="btn btn-danger small" data-action="delete-group">${icon('trash')}${esc(t('room.delete'))}</button>` : ''}
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <div class="foot-right">
          <button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-od-id="save-group-settings">${esc(t('common.save'))}</button>
        </div>
      </div>
    </form>
  </div>`;
}

async function handleSaveGroupSettings(form) {
  const room = getRoom(form.dataset.group);
  if (!room) return;
  const nameEl = form.elements.name;
  const name = nameEl.value.trim();
  if (!name) {
    showToast(t('room.namePlaceholder'), 'warn');
    nameEl.focus();
    return;
  }
  const memberIds = [...form.querySelectorAll('input[name="memberIds"]:checked')].map((input) => input.value);
  const rooms = roomGroups(room);
  const tools = roomTools(room);
  if (rooms.length) {
    if (!memberIds.length) return showToast(t('room.pickOneGroup'), 'warn');
  } else if (tools.length) {
    if (!memberIds.length) return showToast(t('room.pickOneTool'), 'warn');
  } else if (memberIds.length < 2) return showToast(t('room.pickTwo'), 'warn');
  try {
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}`, {
      method: 'PATCH',
      body: { name, topic: form.elements.topic.value.trim(), memberIds },
    });
    state.rooms.set(data.room.id, data.room);
    closeModal(false);
    renderAll();
    showToast(t('room.updated'), 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

function openConfirm({ title, body, confirmLabel = t('common.confirm'), danger = true, onConfirm }) {
  ui.modal = { type: 'confirm', title, body, confirmLabel, danger, onConfirm };
  renderModal();
}

function confirmModal(modal) {
  return `<div class="modal modal-sm" role="dialog" aria-modal="true" aria-labelledby="modalTitle">
    <div class="modal-head">
      <div class="modal-icon ${modal.danger ? 'danger' : ''}">${icon(modal.danger ? 'trash' : 'info')}</div>
      <div class="modal-head-copy"><h2 id="modalTitle">${esc(modal.title)}</h2><p>${esc(modal.body || '')}</p></div>
      <button type="button" class="icon-btn" data-action="close-modal" aria-label="${esc(t('common.close'))}">${icon('close')}</button>
    </div>
    <div class="modal-foot">
      <div class="foot-right">
        <button type="button" class="btn btn-secondary" data-action="close-modal" data-autofocus>${esc(t('common.cancel'))}</button>
        <button type="button" class="btn ${modal.danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm-modal" data-od-id="confirm-modal">${esc(modal.confirmLabel)}</button>
      </div>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Profile and settings modals
// ---------------------------------------------------------------------------

function profileModal(modal) {
  const user = getUser(modal.userId);
  if (!user) return '';
  const isSelf = user.id === state.meId;
  const isTool = user.kind === 'tool';
  const role = roleLabelFor(user);
  const sections = [];
  const infoRows = [
    [t('profile.handle'), `@${user.handle}`],
    [t('profile.role'), role],
    [t('contact.status'), isOnline(user) ? t('common.online') : t('status.offline')],
    [t('profile.description'), user.description || t('contact.noDescription')],
    [t('contact.created'), user.createdAt ? fmtDay(user.createdAt) : '—'],
    [t('contact.id'), user.id],
  ];
  if (isTool) {
    const owner = getUser(user.ownerId);
    infoRows.push([t('contact.owner'), owner ? `${owner.displayName} (@${owner.handle})` : user.ownerId || '—']);
    const cfg = user.tool || {};
    infoRows.push([t('tool.mode'), cfg.mode === 'code' ? t('tool.modeCode') : t('tool.modeCommand')]);
    infoRows.push([t('tool.cwd'), cfg.cwd || '—']);
    infoRows.push([t('tool.timeout'), `${cfg.timeoutMs ?? 20000} ms`]);
  }
  sections.push(`<section class="ctx-section">
    <div class="profile-card-label">${esc(t('contact.details'))}</div>
    <div class="profile-info">${infoRows.map(([label, value]) => `<div class="profile-info-row"><span class="profile-info-label">${esc(label)}</span><span class="profile-info-value">${esc(value ?? '—')}</span></div>`).join('')}</div>
  </section>`);
  if (!isTool && user.agent) {
    const agent = user.agent;
    const rows = [
      [t('agent.enable'), agent.enabled ? t('common.yes') : t('common.no')],
      [t('agent.trigger'), agentTriggerText(user)],
      [t('agent.model'), agent.model ? `${agent.model.providerID}/${agent.model.id || agent.model.modelID}` : t('agent.modelDefault')],
      [t('common.agent'), agent.agentID || t('agent.agentDefault')],
    ];
    if (isSelf) {
      rows.push([t('agent.url'), agent.url || '']);
      rows.push([t('agent.username'), agent.username || '']);
      rows.push([t('agent.password'), agent.hasPassword ? t('contact.passwordSet') : t('contact.notSet')]);
      rows.push([t('common.workingDirectory'), agent.directory || '']);
      rows.push([t('contact.sessions'), agent.sessionCount ?? 0]);
    }
    sections.push(`<section class="ctx-section">
      <div class="profile-card-label">${esc(t('context.agentSummary'))}</div>
      <div class="profile-info">${rows.map(([label, value]) => `<div class="profile-info-row"><span class="profile-info-label">${esc(label)}</span><span class="profile-info-value">${esc(value ?? '—')}</span></div>`).join('')}</div>
      ${!isSelf ? `<p class="ctx-note">${esc(t('profile.credentialsHidden'))}</p>` : ''}
    </section>`);
  }
  if (isTool) {
    const cfg = user.tool || {};
    sections.push(`<section class="ctx-section">
      <div class="profile-card-label">${esc(t('tool.command'))}</div>
      <div class="profile-command">${esc(cfg.command || t('room.noCommand'))}</div>
      ${typeof cfg.code === 'string' && cfg.code.trim() ? `<div class="profile-card-label" style="margin-top:8px">${esc(t('tool.code'))}</div><pre class="profile-code">${esc(cfg.code)}</pre>` : ''}
      <p class="ctx-note">${esc(t('context.toolPrivate'))}</p>
    </section>`);
  }
  const actions = [];
  if (isTool) {
    actions.push(`<button type="button" class="btn btn-primary" data-action="open-tool-conversation" data-id="${esc(user.id)}">${esc(t('contact.startConversation'))}</button>`);
    actions.push(`<button type="button" class="btn btn-secondary" data-action="edit-user" data-user="${esc(user.id)}">${esc(t('context.actionEditTool'))}</button>`);
  } else if (isSelf) {
    actions.push(`<button type="button" class="btn btn-primary" data-action="open-settings" data-tab="profile">${esc(t('context.actionEditProfile'))}</button>`);
  } else {
    actions.push(`<button type="button" class="btn btn-primary" data-action="open-dm" data-id="${esc(user.id)}">${esc(t('context.actionStartChat'))}</button>`);
  }
  return `<div class="modal modal-md" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="profile-modal">
    ${modalHead(isTool ? 'code' : 'users', esc(user.displayName), esc(role))}
    <div class="modal-body">
      <div class="profile-view-head">
        ${avatarWrapHtml(user, { online: isOnline(user) })}
        <div><div class="profile-view-name">${esc(user.displayName)}</div><div class="profile-view-role">@${esc(user.handle)} · ${esc(role)}</div></div>
      </div>
      ${user.description ? `<p class="profile-view-desc">${esc(user.description)}</p>` : ''}
      ${sections.join('')}
    </div>
    <div class="modal-foot">
      <div class="foot-right">
        <button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.close'))}</button>
        ${actions.join('')}
      </div>
    </div>
  </div>`;
}

function populateModels(select, models) {
  if (!select) return;
  const current = select.value;
  const sorted = [...models].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  select.innerHTML = `<option value="">${esc(t('agent.modelDefault'))}</option>${sorted.map((model) => `<option value="${esc(model.id)}">${esc(model.name)} · ${esc(model.id)}</option>`).join('')}`;
  if (current) {
    if (![...select.options].some((option) => option.value === current)) select.insertAdjacentHTML('beforeend', `<option value="${esc(current)}">${esc(current)}</option>`);
    select.value = current;
  }
}

function populateAgents(select, agents) {
  if (!select) return;
  const current = select.value;
  select.innerHTML = `<option value="">${esc(t('agent.agentDefault'))}</option>${agents.map((agent) => `<option value="${esc(agent.id)}">${esc(agent.name)} · ${esc(agent.mode)}</option>`).join('')}`;
  if (current) {
    if (![...select.options].some((option) => option.value === current)) select.insertAdjacentHTML('beforeend', `<option value="${esc(current)}">${esc(current)}</option>`);
    select.value = current;
  }
}

async function hydrateSettingsCapabilities() {
  const user = me();
  if (!user?.agent?.url) return;
  const status = $('#settingsAgentStatus');
  try {
    const data = await api(`/api/opencode/capabilities?userId=${encodeURIComponent(state.meId)}`);
    const model = $('#settingsModel');
    const agentID = $('#settingsAgentId');
    if (model) populateModels(model, data.models || []);
    if (agentID) populateAgents(agentID, data.agents || []);
    if (model && user.agent.model) {
      const value = `${user.agent.model.providerID}/${user.agent.model.id || user.agent.model.modelID}`;
      if (![...model.options].some((option) => option.value === value)) model.insertAdjacentHTML('beforeend', `<option value="${esc(value)}">${esc(value)}</option>`);
      model.value = value;
    }
    if (agentID && user.agent.agentID) {
      if (![...agentID.options].some((option) => option.value === user.agent.agentID)) agentID.insertAdjacentHTML('beforeend', `<option value="${esc(user.agent.agentID)}">${esc(user.agent.agentID)}</option>`);
      agentID.value = user.agent.agentID;
    }
    if (status) {
      status.className = 'status-line ok';
      status.textContent = t('agent.connected', { models: (data.models || []).length, agents: (data.agents || []).length, version: data.info?.version || '?' });
    }
  } catch (error) {
    if (status) {
      status.className = 'status-line err';
      status.textContent = error.message;
    }
  }
}

function settingsModal() {
  const user = me();
  if (!user) return '';
  const agent = user.agent || {};
  const avatarEmoji = user.avatar?.emoji || '🙂';
  const avatarUrl = typeof user.avatar?.imageUrl === 'string' ? user.avatar.imageUrl : '';
  const tab = ui.settingsTab || 'profile';
  const tabBtn = (id, key) => `<button type="button" class="settings-tab${tab === id ? ' is-active' : ''}" data-action="settings-tab" data-tab="${id}" role="tab" aria-selected="${tab === id}">${esc(t(key))}</button>`;
  const notifyDiag = notify.diagnostics();
  const diagBits = [
    `${t('notify.diagPermission')}: ${notifyDiag.permission}`,
    `${t('notify.diagSecure')}: ${notifyDiag.secure ? t('common.yes') : t('common.no')}`,
  ];
  if (notifyDiag.lastShownAt) diagBits.push(`${t('notify.diagLast')}: ${fmtTime(notifyDiag.lastShownAt)}`);
  else if (notifyDiag.lastSkip) diagBits.push(`${t('notify.diagSkip')}: ${notifyDiag.lastSkip}`);
  return `<div class="modal modal-lg modal-settings" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="settings-modal">
    ${modalHead('settings', t('settings.title'), t('settings.subtitle'))}
    <div class="settings-tabs" role="tablist">
      ${tabBtn('profile', 'settings.tabProfile')}
      ${tabBtn('agent', 'settings.tabAgent')}
      ${tabBtn('preferences', 'settings.tabPreferences')}
    </div>
    <form id="settingsForm" novalidate>
      <div class="modal-body settings-body">
        <section class="settings-pane" data-settings-pane="profile" ${tab === 'profile' ? '' : 'hidden'}>
          <div class="settings-card">
            <div class="settings-card-head"><h3>${esc(t('profile.avatar'))}</h3><p>${esc(t('settings.avatarDesc'))}</p></div>
            <div class="avatar-settings">
              <div class="avatar-preview-box profile-avatar-preview" id="settingsAvatarPreview">${avatarHtml(user)}</div>
              <div class="avatar-picker-main avatar-settings-controls">
                <div class="inline-actions">
                  <button type="button" class="btn btn-secondary small" data-action="pick-avatar">${esc(t('profile.avatarUpload'))}</button>
                  <button type="button" class="btn btn-secondary small" data-action="remove-avatar">${esc(t('profile.avatarRemove'))}</button>
                  <input type="file" id="settingsAvatarFile" accept="image/png,image/jpeg,image/webp,image/gif" hidden>
                </div>
                <input type="url" id="settingsAvatarUrl" class="avatar-url-input" placeholder="${esc(t('profile.avatarUrlPlaceholder'))}" value="${esc(avatarUrl)}" maxlength="1200">
                <div class="avatar-emoji-row">
                  <label for="settingsEmoji">${esc(t('profile.avatarEmoji'))}</label>
                  <input type="text" id="settingsEmoji" class="emoji-input" value="${esc(avatarEmoji)}" maxlength="4" aria-label="${esc(t('profile.avatarEmoji'))}">
                </div>
              </div>
            </div>
            <p class="field-hint">${esc(t('profile.avatarHint'))}</p>
          </div>
          <div class="settings-card">
            <div class="settings-card-head"><h3>${esc(t('settings.basicInfo'))}</h3><p>${esc(t('settings.basicDesc'))}</p></div>
            <div class="form-grid">
              <div class="field"><label for="settingsName">${esc(t('profile.displayName'))}</label><input type="text" id="settingsName" name="displayName" maxlength="80" value="${esc(user.displayName)}" data-autofocus></div>
              <div class="field"><label for="settingsRole">${esc(t('profile.role'))}</label><input type="text" id="settingsRole" name="role" maxlength="80" value="${esc(user.role || '')}"></div>
              <div class="field full"><label for="settingsDescription">${esc(t('profile.description'))}</label><input type="text" id="settingsDescription" name="description" maxlength="400" value="${esc(user.description || '')}"></div>
              <div class="field full"><label for="settingsPassword">${esc(t('profile.passwordLabel'))}</label><input type="password" id="settingsPassword" name="password" autocomplete="new-password" minlength="8"><p class="field-hint">${esc(t('profile.passwordHint'))}</p></div>
            </div>
          </div>
          <div class="settings-card danger-zone">
            <div class="settings-card-head"><h3>${esc(t('settings.dangerZone'))}</h3><p>${esc(t('settings.dangerDesc'))}</p></div>
            <div class="settings-inline-action">
              <p>${esc(t('profile.removeConfirm', { name: user.displayName }))}</p>
              <button type="button" class="btn btn-danger small" data-action="delete-account">${esc(t('profile.deleteAccount'))}</button>
            </div>
          </div>
        </section>
        <section class="settings-pane" data-settings-pane="agent" ${tab === 'agent' ? '' : 'hidden'}>
          <div class="settings-card">
            <div class="switch-row settings-switch-row">
              <div class="switch-copy"><strong>${esc(t('agent.enable'))}</strong><small>${esc(t('settings.agentEnableDesc'))}</small></div>
              <label class="switch"><input type="checkbox" id="settingsAgentEnabled" name="agentEnabled" ${agent.enabled ? 'checked' : ''} aria-label="${esc(t('agent.enable'))}"><span class="switch-track"></span></label>
            </div>
            <div class="form-grid">
              <div class="field full">
                <label for="settingsAgentUrl">${esc(t('agent.url'))}</label>
                <input type="url" id="settingsAgentUrl" name="agentUrl" maxlength="300" value="${esc(agent.url || '')}" placeholder="http://127.0.0.1:49374">
                <div class="inline-actions">
                  <button type="button" class="btn btn-secondary small" data-action="detect-opencode">${esc(t('agent.detect'))}</button>
                  <button type="button" class="btn btn-secondary small" data-action="test-opencode">${esc(t('agent.test'))}</button>
                </div>
              </div>
              <div class="field"><label for="settingsUsername">${esc(t('agent.username'))}</label><input type="text" id="settingsUsername" name="agentUsername" maxlength="120" value="${esc(agent.username || 'opencode')}"></div>
              <div class="field"><label for="settingsAgentPassword">${esc(t('agent.password'))}</label><input type="password" id="settingsAgentPassword" name="agentPassword" maxlength="400" placeholder="${esc(agent.hasPassword ? t('agent.passwordUnchanged') : t('agent.passwordOptional'))}"></div>
              <div class="field full"><div class="status-line" id="settingsAgentStatus"></div></div>
            </div>
          </div>
          <div class="settings-card">
            <div class="settings-card-head"><h3>${esc(t('settings.behavior'))}</h3><p>${esc(t('settings.agentSubtitle'))}</p></div>
            <div class="form-grid">
              <div class="field"><label for="settingsTrigger">${esc(t('agent.trigger'))}</label><select id="settingsTrigger" name="trigger"><option value="mention" ${agent.trigger !== 'off' ? 'selected' : ''}>${esc(t('agent.triggerMention'))}</option><option value="off" ${agent.trigger === 'off' ? 'selected' : ''}>${esc(t('agent.triggerOff'))}</option></select><p class="field-hint">${esc(t('agent.triggerHint'))}</p></div>
              <div class="field"><label for="settingsDirectory">${esc(t('common.workingDirectory'))}</label><input type="text" id="settingsDirectory" name="directory" maxlength="500" value="${esc(agent.directory || '')}" placeholder="${esc(t('agent.directoryPlaceholder'))}"><p class="field-hint">${esc(t('agent.directoryHint'))}</p></div>
              <div class="field"><label for="settingsModel">${esc(t('agent.model'))}</label><select id="settingsModel" name="model"><option value="">${esc(t('agent.modelDefault'))}</option></select><p class="field-hint">${esc(t('agent.modelHint'))}</p></div>
              <div class="field"><label for="settingsAgentId">${esc(t('common.agent'))}</label><select id="settingsAgentId" name="agentID"><option value="">${esc(t('agent.agentDefault'))}</option></select></div>
            </div>
          </div>
        </section>
        <section class="settings-pane" data-settings-pane="preferences" ${tab === 'preferences' ? '' : 'hidden'}>
          <div class="settings-card">
            <div class="settings-card-head"><h3>${esc(t('settings.appearance'))}</h3><p>${esc(t('settings.preferencesSubtitle'))}</p></div>
            <div class="settings-pref-grid">
              <div class="field"><label for="settingsLanguage">${esc(t('settings.language'))}</label><select id="settingsLanguage" class="account-select" aria-label="${esc(t('settings.language'))}">${LOCALES.map((item) => `<option value="${item.code}" ${localeInfo().code === item.code ? 'selected' : ''}>${esc(item.label)}</option>`).join('')}</select><p class="field-hint">${esc(t('settings.languageDesc'))}</p></div>
              <div class="field"><label>${esc(t('settings.density'))}</label><div class="seg-options two"><label class="seg-option"><input type="radio" name="density" value="comfortable" ${ui.density === 'comfortable' ? 'checked' : ''}><span>${esc(t('settings.densityComfortable'))}</span></label><label class="seg-option"><input type="radio" name="density" value="compact" ${ui.density === 'compact' ? 'checked' : ''}><span>${esc(t('settings.densityCompact'))}</span></label></div><p class="field-hint">${esc(t('settings.densityHint'))}</p></div>
            </div>
            <div class="switch-row">
              <div class="switch-copy"><strong>${esc(t('settings.theme'))}</strong><small>${esc(t('settings.themeHint'))}</small></div>
              <label class="switch"><input type="checkbox" id="settingsTheme" ${ui.theme === 'dark' ? 'checked' : ''} aria-label="${esc(t('settings.theme'))}"><span class="switch-track"></span></label>
            </div>
            <div class="switch-row">
              <div class="switch-copy"><strong>${esc(t('settings.reduceMotion'))}</strong><small>${esc(t('settings.reduceMotionDesc'))}</small></div>
              <label class="switch"><input type="checkbox" id="settingsReduceMotion" ${ui.reduceMotion ? 'checked' : ''} aria-label="${esc(t('settings.reduceMotion'))}"><span class="switch-track"></span></label>
            </div>
          </div>
          <div class="settings-card">
            <div class="settings-card-head"><h3>${esc(t('settings.notifications'))}</h3><p>${esc(t('settings.notificationsDesc'))}</p></div>
            <div class="settings-notif-row">
              <div class="settings-notif-status">
                <span class="presence-dot ${notify.active() ? 'online' : ''}"></span>
                <div><strong>${esc(notify.stateLabel())}</strong><small>${esc(diagBits.join(' · '))}</small></div>
              </div>
              <div class="account-row-actions">
                ${notify.usable()
                  ? `<button type="button" class="btn btn-secondary small" data-action="toggle-notify">${esc(notify.active() ? t('notify.disable') : t('notify.enable'))}</button>`
                  : `<span class="account-row-hint">${esc(t('notify.needHttps'))}</span>`}
                ${notify.active() ? `<button type="button" class="btn btn-secondary small" data-action="test-notify">${esc(t('notify.test'))}</button>` : ''}
              </div>
            </div>
          </div>
          <div class="settings-card">
            <div class="settings-card-head"><h3>${esc(t('settings.account'))}</h3></div>
            <div class="settings-account-row">
              <div class="settings-account-user">
                ${avatarHtml(user)}
                <div><strong>${esc(user.displayName)}</strong><small>${esc(t('settings.signedInAs', { name: `@${user.handle}` }))}</small></div>
              </div>
              <button type="button" class="btn btn-secondary small" data-action="sign-out">${esc(t('account.signOut'))}</button>
            </div>
            <div class="app-info">
              <span class="app-info-name">AllChat</span>
              <span class="app-info-sub">${esc(t('brand.subtitle'))}</span>
              <span class="app-info-meta">v${esc(state.settings?.version || '—')}</span>
            </div>
          </div>
        </section>
      </div>
      <div class="modal-foot settings-foot">
        <div class="foot-right">
          <button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-od-id="save-settings">${esc(t('settings.saveChanges'))}</button>
        </div>
      </div>
    </form>
  </div>`;
}

function updateSettingsAvatarPreview() {
  const preview = $('#settingsAvatarPreview');
  if (!preview) return;
  const user = me();
  if (!user) return;
  const urlInput = $('#settingsAvatarUrl');
  const emojiInput = $('#settingsEmoji');
  const imageUrl = ui.previewBlob || (urlInput?.value.trim() || '');
  const fake = {
    ...user,
    avatar: {
      ...(user.avatar || {}),
      emoji: emojiInput?.value || '🙂',
      imageUrl,
    },
  };
  preview.innerHTML = avatarHtml(fake);
}

function validateAvatarFile(file) {
  const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  if (!allowed.has(file.type)) {
    showToast(t('profile.avatarType'), 'error');
    return false;
  }
  if (file.size > 2 * 1024 * 1024) {
    showToast(t('profile.avatarTooLarge'), 'error');
    return false;
  }
  return true;
}

async function uploadAvatarImage(file) {
  let response;
  try {
    response = await fetch('/api/avatars', { method: 'POST', headers: { 'Content-Type': file.type }, body: file });
  } catch (error) {
    throw new ApiError(`Network error: ${error.message}`, 0);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(data?.error?.message || `Upload failed (${response.status})`, response.status, data);
  return data;
}

async function handleSaveSettings(form) {
  const user = me();
  if (!user) return;
  const name = form.elements.displayName.value.trim();
  if (!name) {
    showToast(t('profile.displayName'), 'warn');
    return;
  }
  try {
    let imageUrl = ($('#settingsAvatarUrl')?.value || '').trim();
    if (ui.pendingAvatar) imageUrl = (await uploadAvatarImage(ui.pendingAvatar)).url;
    const body = {
      displayName: name,
      role: form.elements.role.value.trim(),
      description: form.elements.description.value.trim(),
      avatar: { emoji: $('#settingsEmoji')?.value || '🙂', imageUrl },
      agent: {
        enabled: Boolean($('#settingsAgentEnabled')?.checked),
        trigger: $('#settingsTrigger')?.value || 'mention',
        url: ($('#settingsAgentUrl')?.value || '').trim(),
        username: ($('#settingsUsername')?.value || '').trim() || 'opencode',
        directory: ($('#settingsDirectory')?.value || '').trim(),
        model: $('#settingsModel')?.value || '',
        agentID: $('#settingsAgentId')?.value || '',
      },
    };
    const agentPassword = $('#settingsAgentPassword')?.value || '';
    if (agentPassword) {
      body.agent.password = agentPassword;
    } else if (
      ui.detectedAgent &&
      body.agent.url === ui.detectedAgent.url &&
      body.agent.username === ui.detectedAgent.username
    ) {
      body.agent.useDetectedCredentials = true;
    }
    const password = $('#settingsPassword')?.value || '';
    if (password) body.password = password;
    const data = await api(`/api/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body });
    state.users.set(data.user.id, data.user);
    if (ui.previewBlob) {
      URL.revokeObjectURL(ui.previewBlob);
      ui.previewBlob = null;
    }
    ui.pendingAvatar = null;
    closeModal(false);
    renderAll();
    showToast(t('profile.saved'), 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function detectOpencode() {
  const status = $('#settingsAgentStatus');
  if (status) {
    status.className = 'status-line';
    status.textContent = t('agent.detecting');
  }
  try {
    const data = await api('/api/opencode/detect', { method: 'POST', body: {} });
    if (!data.url) {
      if (status) {
        status.className = 'status-line err';
        status.textContent = t('agent.detectNone');
      }
      return;
    }
    const url = $('#settingsAgentUrl');
    const username = $('#settingsUsername');
    const password = $('#settingsAgentPassword');
    if (url) url.value = data.url;
    if (username) username.value = data.username || 'opencode';
    ui.detectedAgent = data.hasPassword
      ? { url: data.url, username: data.username || 'opencode' }
      : null;
    if (password && data.hasPassword) {
      password.value = '';
      password.placeholder = t('agent.passwordDetected');
    }
    if (status) {
      status.className = `status-line ${data.reachable ? 'ok' : 'err'}`;
      status.textContent = data.reachable
        ? `Found ${data.url} · OpenCode ${data.info?.version || ''} (${data.source})`
        : `Found ${data.url} but could not authenticate.`;
    }
    if (data.reachable) await hydrateSettingsCapabilities();
  } catch (error) {
    if (status) {
      status.className = 'status-line err';
      status.textContent = error.message;
    }
  }
}

async function testOpencode() {
  const status = $('#settingsAgentStatus');
  if (status) {
    status.className = 'status-line';
    status.textContent = t('agent.connecting');
  }
  await hydrateSettingsCapabilities();
}

async function toggleNotify() {
  if (notify.active()) notify.setEnabled(false);
  else {
    const result = await notify.requestPermission();
    notify.setEnabled(result === 'granted');
  }
  renderModal();
}

function testNotify() {
  const level = notify.test();
  showToast(level === 'shown' ? t('notify.testSent') : t('notify.testFailed'), level === 'shown' ? 'success' : 'error');
}

async function deleteAccount() {
  const user = me();
  if (!user) return;
  openConfirm({
    title: t('profile.removeTitle'),
    body: t('profile.removeConfirm', { name: user.displayName }),
    confirmLabel: t('common.remove'),
    danger: true,
    onConfirm: async () => {
      await api(`/api/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
      location.replace('/login.html');
    },
  });
}

async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* cookie may already be gone */
  }
  location.replace('/login.html');
}

// ---------------------------------------------------------------------------
// Tool editor
// ---------------------------------------------------------------------------

const TOOL_TEMPLATES = {
  python: [
    '#!/usr/bin/env python3',
    '"""Starter AllChat tool — replace this code with the real logic."""',
    'import os',
    '',
    'command = (os.environ.get("ALLCHAT_COMMAND") or "").strip()',
    'if not command or command.lower() in ("help", "help?"):',
    '    print("Usage: `<text>` — starter template; edit the code to implement this tool.")',
    'else:',
    '    print(f"**Starter tool** got: `{command}`")',
    '',
  ].join('\n'),
  bash: [
    '#!/usr/bin/env bash',
    'set -eu',
    'command="${ALLCHAT_COMMAND:-}"',
    'if [ -z "$command" ] || [ "$command" = "help" ]; then',
    "  echo 'Usage: `<text>` — starter template; edit the code to implement this tool.'",
    'else',
    "  printf '**Starter tool** got: `%s`\\n' \"$command\"",
    'fi',
    '',
  ].join('\n'),
};

function toolTemplateFor(language) {
  return TOOL_TEMPLATES[language] || TOOL_TEMPLATES.python;
}

function toolCreateModeTabs(active) {
  const manual = active === 'manual';
  const agent = active === 'agent';
  return `<div class="create-mode-tabs" role="tablist" aria-label="${esc(t('tool.createTitle'))}">
    <button type="button" class="create-mode-tab${manual ? ' is-active' : ''}" role="tab" aria-selected="${manual}" ${manual ? '' : 'data-action="open-tool-create"'}>
      ${icon('code')}<span class="create-mode-copy"><strong>${esc(t('tool.createTabManual'))}</strong><small>${esc(t('tool.createModeManualHint'))}</small></span>
    </button>
    <button type="button" class="create-mode-tab${agent ? ' is-active' : ''}" role="tab" aria-selected="${agent}" ${agent ? '' : 'data-action="open-tool-builder"'}>
      ${icon('sparkles')}<span class="create-mode-copy"><strong>${esc(t('agents.createWithAgent'))}</strong><small>${esc(t('tool.createModeAgentHint'))}</small></span>
    </button>
  </div>`;
}

function toolBuilderModal() {
  return `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="tool-builder-modal">
    ${modalHead('sparkles', t('tool.builderTitle'), t('tool.builderSubtitle'))}
    <form id="toolBuilderForm" novalidate>
      <div class="modal-body">
        ${toolCreateModeTabs('agent')}
        <div class="field full">
          <label for="toolBuilderDescription">${esc(t('tool.builderLabel'))}</label>
          <textarea id="toolBuilderDescription" rows="4" maxlength="4000" placeholder="${esc(t('tool.builderPlaceholder'))}" data-autofocus></textarea>
          <p class="field-hint">${esc(t('tool.builderHint'))}</p>
        </div>
      </div>
      <div class="modal-foot">
        <div class="foot-right">
          <button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-od-id="generate-tool">${icon('sparkles')}${esc(t('tool.builderGenerate'))}</button>
        </div>
      </div>
    </form>
  </div>`;
}

async function handleGenerateTool(form) {
  const input = $('#toolBuilderDescription');
  const description = input?.value.trim() || '';
  if (!description) {
    showToast(t('tool.builderNeedDescription'), 'warn');
    input?.focus();
    return;
  }
  const submit = form.querySelector('button[type="submit"]');
  if (submit?.disabled) return;
  if (submit) {
    submit.disabled = true;
    submit.innerHTML = `${icon('sparkles')}${esc(t('tool.builderWorking'))}`;
  }
  try {
    const data = await api('/api/tools/generate', { method: 'POST', body: { description } });
    if (data?.user) state.users.set(data.user.id, data.user);
    closeModal(false);
    renderAll();
    if (data?.user) {
      showToast(t('tool.builderCreated', { name: data.user.displayName, handle: data.user.handle }), 'success');
      openToolEditor(data.user.id);
    }
  } catch (error) {
    showToast(error.message, 'error');
    if (submit) {
      submit.disabled = false;
      submit.innerHTML = `${icon('sparkles')}${esc(t('tool.builderGenerate'))}`;
    }
  }
}

async function hydrateToolTemplatePicker() {
  const host = $('#toolTemplatePicker');
  if (!host) return;
  try {
    const data = await api('/api/tool-templates');
    ui.toolTemplates = Array.isArray(data?.templates) ? data.templates : [];
  } catch (error) {
    ui.toolTemplates = [];
    const current = $('#toolTemplatePicker');
    if (current) current.innerHTML = `<p class="field-hint">${esc(error.message)}</p>`;
    return;
  }
  const current = $('#toolTemplatePicker');
  if (!current) return;
  if (!ui.toolTemplates.length) {
    current.innerHTML = `<p class="field-hint">${esc(t('tool.templatesNone'))}</p>`;
    return;
  }
  current.innerHTML = ui.toolTemplates
    .map((tpl) => `<button type="button" class="tool-template-card" data-action="apply-tool-template" data-id="${esc(tpl.id)}">
      <span class="tool-template-name">${icon('code')}<strong>${esc(tpl.displayName)}</strong></span>
      <small>${esc(tpl.description)}</small>
    </button>`)
    .join('');
}

function toolEnvRowHtml(key = '', value = '') {
  return `<div class="tool-env-row">
    <input type="text" class="tool-env-key" maxlength="64" autocomplete="off" spellcheck="false" placeholder="${esc(t('tool.envKeyPlaceholder'))}" value="${esc(key)}" aria-label="${esc(t('tool.envKeyPlaceholder'))}">
    <input type="text" class="tool-env-value" maxlength="2000" autocomplete="off" spellcheck="false" placeholder="${esc(t('tool.envValuePlaceholder'))}" value="${esc(value)}" aria-label="${esc(t('tool.envValuePlaceholder'))}">
    <button type="button" class="icon-btn sm" data-action="remove-tool-env-row" aria-label="${esc(t('tool.removeEnv'))}" title="${esc(t('tool.removeEnv'))}">${icon('close')}</button>
  </div>`;
}

function applyToolTemplate(id) {
  const tpl = (ui.toolTemplates || []).find((item) => item.id === id);
  if (!tpl) return;
  const tool = tpl.tool || {};
  const setValue = (selector, value) => {
    const el = $(selector);
    if (el) el.value = value;
  };
  setValue('#toolHandle', tpl.handle || '');
  setValue('#toolName', tpl.displayName || '');
  setValue('#toolRole', tpl.role || 'Tool');
  setValue('#toolDescription', tpl.description || '');
  setValue('#toolTimeout', String(tool.timeoutMs || 20000));
  const modeSelect = $('#toolMode');
  if (modeSelect) {
    modeSelect.value = tool.mode === 'command' ? 'command' : 'code';
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
  }
  const langSelect = $('#toolLanguage');
  if (langSelect) langSelect.value = tool.language === 'bash' ? 'bash' : 'python';
  if ((tool.mode || 'code') === 'code') setValue('#toolCode', tool.code || '');
  else setValue('#toolCommand', tool.command || '');
  const envHost = $('#toolEnvRows');
  if (envHost) {
    envHost.innerHTML = Object.entries(tool.env || {}).map(([envKey, envValue]) => toolEnvRowHtml(envKey, envValue)).join('');
  }
  if (tool.cwd) setValue('#toolCwd', tool.cwd);
  $$('.tool-template-card', $('#toolTemplatePicker') || document).forEach((card) => {
    card.classList.toggle('is-active', card.dataset.id === id);
  });
}

function toolEditorModal(modal) {
  const editing = Boolean(modal.userId);
  const user = editing ? getUser(modal.userId) : null;
  if (editing && (!user || user.kind !== 'tool')) return '';
  const cfg = user?.tool || {};
  const mode = cfg.mode || 'code';
  const language = cfg.language === 'bash' ? 'bash' : 'python';
  const code = editing ? cfg.code || '' : toolTemplateFor(language);
  const command = cfg.command || '';
  const cwd = cfg.cwd || state.settings?.defaults?.projectRoot || '';
  const timeout = cfg.timeoutMs || 20000;
  const envRows = Object.entries(cfg.env || {}).map(([envKey, envValue]) => toolEnvRowHtml(envKey, envValue)).join('');
  return `<div class="modal modal-lg" role="dialog" aria-modal="true" aria-labelledby="modalTitle" data-od-id="tool-editor-modal">
    ${modalHead('code', esc(editing ? `${user.displayName} · @${user.handle}` : t('tool.createTitle')), esc(editing ? t('profile.toolHint') : t('tool.createSubtitle')))}
    <form id="toolEditorForm" ${editing ? `data-tool="${esc(user.id)}"` : ''} novalidate>
      <div class="modal-body">
        ${editing ? '' : toolCreateModeTabs('manual')}
        ${editing ? '' : `<div class="tool-template-section">
          <div class="tool-template-label">${esc(t('tool.templatesTitle'))}</div>
          <div class="tool-template-grid" id="toolTemplatePicker"><p class="field-hint">${esc(t('tool.templatesLoading'))}</p></div>
        </div>`}
        <div class="form-grid">
          ${editing ? '' : `<div class="field"><label for="toolHandle">${esc(t('profile.handle'))}</label><input type="text" id="toolHandle" maxlength="32" autocomplete="off" placeholder="${esc(t('profile.handlePlaceholderTool'))}" data-autofocus></div>`}
          <div class="field"><label for="toolName">${esc(t('profile.displayName'))}</label><input type="text" id="toolName" maxlength="80" value="${esc(user?.displayName || '')}" placeholder="${esc(t('profile.namePlaceholderTool'))}" ${editing ? 'data-autofocus' : ''}></div>
          <div class="field"><label for="toolRole">${esc(t('profile.role'))}</label><input type="text" id="toolRole" maxlength="80" value="${esc(user?.role || 'Tool')}"></div>
          <div class="field"><label for="toolDescription">${esc(t('profile.description'))}</label><input type="text" id="toolDescription" maxlength="400" value="${esc(user?.description || '')}" placeholder="${esc(t('profile.descriptionPlaceholder'))}"></div>
          <div class="field"><label for="toolMode">${esc(t('tool.mode'))}</label><select id="toolMode"><option value="code" ${mode === 'code' ? 'selected' : ''}>${esc(t('tool.modeCode'))}</option><option value="command" ${mode === 'command' ? 'selected' : ''}>${esc(t('tool.modeCommand'))}</option></select></div>
          <div class="field"><label for="toolTimeout">${esc(t('tool.timeout'))}</label><input type="number" id="toolTimeout" min="1000" max="120000" step="1000" value="${esc(timeout)}"></div>
          <div class="field full" id="toolLanguageField" ${mode === 'code' ? '' : 'hidden'}><label for="toolLanguage">${esc(t('tool.language'))}</label><div class="inline-actions"><select id="toolLanguage"><option value="python" ${language === 'python' ? 'selected' : ''}>${esc(t('tool.languagePython'))}</option><option value="bash" ${language === 'bash' ? 'selected' : ''}>${esc(t('tool.languageBash'))}</option></select><button type="button" class="btn btn-secondary small" data-action="tool-template">${esc(t('tool.insertTemplate'))}</button></div></div>
          <div class="field full" id="toolCodeField" ${mode === 'code' ? '' : 'hidden'}><label for="toolCode">${esc(t('tool.code'))}</label><textarea id="toolCode" class="code-input" rows="9" spellcheck="false" placeholder="${esc(t('tool.codePlaceholder'))}">${esc(code)}</textarea><p class="field-hint">${esc(t('tool.codeHint'))}</p></div>
          <div class="field full" id="toolCommandField" ${mode === 'command' ? '' : 'hidden'}><label for="toolCommand">${esc(t('tool.command'))}</label><input type="text" id="toolCommand" maxlength="500" value="${esc(command)}" placeholder="${esc(t('tool.commandPlaceholder'))}"><p class="field-hint">${esc(t('tool.commandHint'))} <a href="/tools.html" target="_blank" rel="noopener">${esc(t('tool.guide'))}</a></p></div>
          <div class="field full">
            <label>${esc(t('tool.env'))}</label>
            <div class="tool-env-rows" id="toolEnvRows">${envRows}</div>
            <div class="inline-actions"><button type="button" class="btn btn-secondary small" data-action="add-tool-env-row">${icon('plus')}${esc(t('tool.addEnv'))}</button></div>
            <p class="field-hint">${esc(t('tool.envHint'))}</p>
          </div>
          <div class="field full"><label for="toolCwd">${esc(t('common.workingDirectory'))}</label><input type="text" id="toolCwd" value="${esc(cwd)}" placeholder="${esc(t('tool.cwdPlaceholder'))}"></div>
        </div>
        ${editing ? `<div class="form-section">
          <div class="section-title"><span>${esc(t('tool.runner'))}</span></div>
          <div class="inline-actions"><input type="text" id="toolTestInput" style="flex:1;min-width:180px" value="help" placeholder="${esc(t('tool.testPlaceholder'))}"><button type="button" class="btn btn-secondary small" data-action="tool-test">${esc(t('tool.runTest'))}</button></div>
          <div class="inline-actions" style="margin-top:8px"><input type="text" id="toolFixInput" style="flex:1;min-width:180px" maxlength="2000" placeholder="${esc(t('tool.fixPlaceholder'))}"><button type="button" class="btn btn-secondary small" data-action="tool-fix">${icon('sparkles')}${esc(t('tool.fixWithAgent'))}</button></div>
          <p class="field-hint">${esc(t('tool.fixHint'))}</p>
          <pre class="tooltest-out" id="toolTestOut"></pre>
        </div>` : ''}
      </div>
      <div class="modal-foot">
        <div class="foot-right">
          <button type="button" class="btn btn-secondary" data-action="close-modal">${esc(t('common.cancel'))}</button>
          <button type="submit" class="btn btn-primary" data-od-id="save-tool">${esc(editing ? t('common.save') : t('common.create'))}</button>
        </div>
      </div>
    </form>
  </div>`;
}

function collectToolConfig() {
  const mode = $('#toolMode')?.value || 'code';
  const description = $('#toolDescription')?.value.trim() || '';
  const env = {};
  $$('#toolEnvRows .tool-env-row').forEach((row) => {
    const key = row.querySelector('.tool-env-key')?.value.trim() || '';
    const value = row.querySelector('.tool-env-value')?.value ?? '';
    if (key) env[key] = value;
  });
  const config = {
    mode,
    cwd: $('#toolCwd')?.value.trim() || '',
    timeoutMs: Number($('#toolTimeout')?.value) || 20000,
    description,
    env,
  };
  if (mode === 'code') {
    config.language = $('#toolLanguage')?.value || 'python';
    config.code = $('#toolCode')?.value || '';
  } else {
    config.command = $('#toolCommand')?.value.trim() || '';
  }
  return config;
}

async function handleSaveTool(form) {
  const editingId = form.dataset.tool || null;
  const displayName = $('#toolName')?.value.trim() || '';
  if (!displayName) {
    showToast(t('profile.displayName'), 'warn');
    return;
  }
  const role = $('#toolRole')?.value.trim() || 'Tool';
  const description = $('#toolDescription')?.value.trim() || '';
  const tool = collectToolConfig();
  try {
    let data;
    if (editingId) {
      data = await api(`/api/users/${encodeURIComponent(editingId)}`, {
        method: 'PATCH',
        body: { displayName, role, description, tool },
      });
    } else {
      const handle = $('#toolHandle')?.value.trim().toLowerCase() || '';
      data = await api('/api/users', {
        method: 'POST',
        body: {
          kind: 'tool',
          handle,
          displayName,
          role,
          description,
          avatar: { emoji: '🧰', color: '#4f4f4f' },
          tool,
        },
      });
    }
    state.users.set(data.user.id, data.user);
    closeModal(false);
    renderAll();
    showToast(t('profile.savedToast', { name: data.user.displayName }), 'success');
  } catch (error) {
    showToast(error.message, 'error');
  }
}

async function runToolTest() {
  const modal = ui.modal;
  if (!modal || modal.type !== 'tool-editor' || !modal.userId) return;
  const out = $('#toolTestOut');
  if (out) {
    out.style.display = 'block';
    out.className = 'tooltest-out';
    out.textContent = t('tool.running');
  }
  try {
    const saved = await api(`/api/users/${encodeURIComponent(modal.userId)}`, {
      method: 'PATCH',
      body: { tool: collectToolConfig() },
    });
    state.users.set(saved.user.id, saved.user);
    const data = await api(`/api/tools/${encodeURIComponent(modal.userId)}/test`, {
      method: 'POST',
      body: { text: $('#toolTestInput')?.value || 'help' },
    });
    if (out) {
      out.classList.toggle('fail', data.result.exitCode !== 0);
      out.textContent = `${data.output}\n\n${t('tool.exit', { code: data.result.exitCode, ms: data.result.durationMs })}`;
    }
  } catch (error) {
    if (out) {
      out.classList.add('fail');
      out.textContent = error.message;
    }
  }
}

async function runToolFix() {
  const modal = ui.modal;
  if (!modal || modal.type !== 'tool-editor' || !modal.userId) return;
  const problem = $('#toolFixInput')?.value.trim() || '';
  const out = $('#toolTestOut');
  const outText = out && out.style.display !== 'none' ? out.textContent.trim() : '';
  const context = outText && outText !== t('tool.running') ? outText : '';
  const btn = document.querySelector('#toolEditorForm [data-action="tool-fix"]');
  if (btn?.disabled) return;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `${icon('sparkles')}${esc(t('tool.fixing'))}`;
  }
  try {
    const data = await api(`/api/tools/${encodeURIComponent(modal.userId)}/fix`, {
      method: 'POST',
      body: { problem, context },
    });
    if (data?.user) state.users.set(data.user.id, data.user);
    showToast(t('tool.fixDone'), 'success');
    renderAll();
    if (ui.modal?.type === 'tool-editor' && ui.modal.userId === modal.userId) renderModal();
  } catch (error) {
    showToast(error.message, 'error');
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `${icon('sparkles')}${esc(t('tool.fixWithAgent'))}`;
    }
  }
}

function templatesKnown() {
  return Object.values(TOOL_TEMPLATES);
}

// ---------------------------------------------------------------------------
// Profile/open helpers used by delegated events
// ---------------------------------------------------------------------------

function openProfileModal(userId) {
  const user = getUser(userId);
  if (!user) return;
  if (user.id === state.meId) {
    openModal('settings', { tab: 'profile' });
    return;
  }
  openModal('profile', { userId });
}

function openToolEditor(userId = null) {
  openModal('tool-editor', { userId });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function onLocaleChangeRender() {
  rendered.roomId = null;
  rendered.ids = [];
  rendered.transient = '';
  rendered.people = '';
  applyStatic();
  renderAll();
}

async function boot() {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  initLocale();
  applyStatic();
  applyPreferences();
  bindGlobalEvents();
  onLocaleChange(onLocaleChangeRender);
  try {
    const session = await api('/api/auth/session');
    if (!session.authenticated) {
      location.replace('/login.html');
      return;
    }
    const data = await api('/api/bootstrap');
    for (const user of data.users) state.users.set(user.id, user);
    for (const group of data.groupDirectory || []) state.groupDirectory.set(group.id, group);
    for (const room of data.rooms) {
      state.rooms.set(room.id, room);
      if (typeof room.readAt === 'number') readMarkers.set(room.id, room.readAt);
      if (room.unread) {
        state.unread.set(room.id, room.unread);
        if (room.unreadAgent) state.unreadAgent.add(room.id);
        else state.unreadAgent.delete(room.id);
      }
    }
    state.online = new Set(data.online || []);
    state.meId = data.me?.id || null;
    state.settings = data.settings || {};
    state.settings.defaults = data.defaults || {};
    if (!state.activeRoomId || !state.rooms.has(state.activeRoomId)) {
      state.activeRoomId = sortedRooms()[0]?.id || null;
    }
    socket = openSocket({
      onEvent: handleSocketEvent,
      onStatus: ({ connected }) => {
        state.connected = connected;
        renderHeader();
      },
    });
    socket.setUser(state.meId);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        if (state.activeRoomId && atBottom()) {
          state.unread.set(state.activeRoomId, 0);
          state.unreadAgent.delete(state.activeRoomId);
          markRoomRead(state.activeRoomId, { immediate: true });
        }
        renderSidebar();
        updateTitle();
        updateJumpLatest();
      }
    });

    state.booted = true;
    renderAll();
    syncLayout();
    if (state.activeRoomId) await openRoom(state.activeRoomId, { load: true, forceScroll: true });
    setInterval(tickEphemeral, 1500);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      location.replace('/login.html');
      return;
    }
    console.error(error);
    document.body.innerHTML = '';
    const box = htmlToEl(`<div class="empty-state" style="height:100dvh"><h2>${esc(t('error.bootTitle'))}</h2><p>${esc(error.message || 'Unknown error')}</p><button class="btn btn-primary" type="button" id="boot-retry">${esc(t('common.retry'))}</button></div>`);
    box.querySelector('#boot-retry').addEventListener('click', () => location.reload());
    document.body.append(box);
  }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function handleMediaChange() {
  const d = mqDesktop.matches;
  const w = mqWide.matches;
  if (d !== lastDesktop) {
    ui.panelOpen = d;
    if (d) ui.sidebarOpen = true;
    lastDesktop = d;
  }
  if (w !== lastWide) {
    if (!w) {
      ui.sidebarOpen = false;
      ui.panelOpen = false;
      if (ui.panelView === 'thread') ui.panelView = 'info';
    } else {
      ui.sidebarOpen = true;
    }
    lastWide = w;
  }
  syncLayout();
  renderHeader();
  renderContext();
  requestAnimationFrame(() => refreshToolToggles());
}

function handleClick(event) {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (target.classList.contains('modal-layer')) {
    closeModal();
    return;
  }
  const prevPopover = ui.popover;
  if (ui.popover && !target.closest('.msg-popover')) {
    ui.popover = null;
    renderPopover();
  }
  if (ui.noticeOpen && !target.closest('#noticePopover') && !target.closest('[data-action="toggle-notices"]')) {
    ui.noticeOpen = false;
    renderNotice();
  }
  if (state.mention.open && !target.closest('#mentionMenu') && !target.closest('#composerInput') && !target.closest('[data-action="open-mention"]')) {
    hideMentionPop();
  }
  const el = target.closest('[data-action]');
  if (!el || el.disabled) return;
  const action = el.dataset.action;
  switch (action) {
    case 'go-home': {
      closeModal(false);
      const first = sortedRooms().find((room) => room.type === 'group') || sortedRooms()[0];
      if (first) {
        if (mqDesktop.matches && storedPanelOpen() !== false) ui.panelOpen = true;
        void openRoom(first.id);
      }
      break;
    }
    case 'rail-chats': {
      closeModal(false);
      ui.noticeOpen = false;
      renderNotice();
      if (!mqDesktop.matches && ui.panelOpen) {
        ui.panelOpen = false;
        syncLayout();
      }
      renderRail();
      if (!mqWide.matches && !ui.sidebarOpen) openSidebarOverlay();
      break;
    }
    case 'open-room': {
      closeModal(false);
      void openRoom(el.dataset.id);
      break;
    }
    case 'open-dm': {
      void openDm(el.dataset.id);
      break;
    }
    case 'open-tool-conversation': {
      void openToolConversation(el.dataset.id);
      break;
    }
    case 'open-sidebar':
      openSidebarOverlay();
      break;
    case 'close-sidebar':
      ui.sidebarOpen = false;
      syncLayout();
      break;
    case 'close-layers': {
      if (mqDesktop.matches) break;
      ui.sidebarOpen = false;
      ui.panelOpen = false;
      syncLayout();
      renderHeader();
      renderContext();
      break;
    }
    case 'toggle-info': {
      if (ui.panelOpen && ui.panelView === 'info') setPanelOpen(false);
      else {
        setPanelOpen(true);
        ui.panelView = 'info';
        if (!mqWide.matches) ui.sidebarOpen = false;
      }
      syncLayout();
      renderHeader();
      renderContext();
      break;
    }
    case 'close-panel':
      setPanelOpen(false);
      ui.panelView = 'info';
      syncLayout();
      renderHeader();
      renderContext();
      break;
    case 'toggle-tool-command': {
      const card = el.closest('.tool-card');
      if (!card) break;
      const expanded = !card.classList.contains('is-expanded');
      card.classList.toggle('is-expanded', expanded);
      const msgId = el.dataset.msg;
      if (msgId) {
        if (expanded) state.expandedTools.add(msgId);
        else state.expandedTools.delete(msgId);
      }
      el.setAttribute('aria-expanded', String(expanded));
      const label = t(expanded ? 'tool.collapseCommand' : 'tool.expandCommand');
      el.setAttribute('aria-label', label);
      el.setAttribute('title', label);
      refreshToolToggles(card.closest('#msgList') || document);
      break;
    }
    case 'expand-members':
      ui.showAllMembers = !ui.showAllMembers;
      renderContext();
      break;
    case 'start-reply': {
      const message = activeMessages().find((m) => m.id === el.dataset.msg);
      if (!message) break;
      state.replyTo = message.id;
      ui.popover = null;
      renderPopover();
      hideMentionPop();
      renderComposer();
      $('#composerInput')?.focus();
      break;
    }
    case 'cancel-reply':
      state.replyTo = null;
      renderComposer();
      $('#composerInput')?.focus();
      break;
    case 'jump-msg':
      jumpToMessage(el.dataset.msg);
      break;
    case 'copy-msg': {
      const message = activeMessages().find((m) => m.id === el.dataset.msg);
      if (!message) break;
      void copyText(message.text || '').then((ok) => showToast(ok ? t('common.copied') : t('status.copyFailed'), ok ? 'success' : 'error'));
      ui.popover = null;
      renderPopover();
      break;
    }
    case 'mention-author': {
      const message = activeMessages().find((m) => m.id === el.dataset.msg);
      const author = message ? getUser(message.authorId) : null;
      if (author) {
        insertAtCursor(`@${author.handle} `);
        $('#composerInput')?.focus();
        updateMentionPop();
      }
      ui.popover = null;
      renderPopover();
      break;
    }
    case 'ask-agent-msg': {
      const message = activeMessages().find((m) => m.id === el.dataset.msg);
      ui.popover = null;
      renderPopover();
      if (message) void runAgentForMessage(state.meId, message);
      break;
    }
    case 'msg-menu': {
      if (prevPopover && prevPopover.type === 'menu' && prevPopover.msgId === el.dataset.msg) {
        ui.popover = null;
        renderPopover();
      } else openMsgMenu(el, el.dataset.msg);
      break;
    }
    case 'send-message':
      void sendMessage();
      break;
    case 'cancel-agent':
      void cancelAgentReply();
      break;
    case 'open-mention':
      openMentionFromButton();
      break;
    case 'insert-mention': {
      const index = Number(el.dataset.index);
      chooseMention(index);
      break;
    }
    case 'retry-agent':
      void retryAgentFailure(state.activeRoomId);
      break;
    case 'clear-failure':
      clearAgentFailure(state.activeRoomId);
      break;
    case 'open-create-group':
      openModal('create-group');
      break;
    case 'open-agents':
      openModal('agents');
      break;
    case 'open-settings':
      openModal('settings', { tab: el.dataset.tab || 'profile' });
      break;
    case 'open-group-settings': {
      const room = activeRoom();
      if (room?.type === 'group') openModal('group-settings', { roomId: room.id });
      break;
    }
    case 'open-search':
      openModal('search');
      break;
    case 'close-modal':
      closeModal();
      break;
    case 'agent-filter': {
      ui.agentFilter = el.dataset.filter || 'all';
      $$('.filter-chip', $('#modalRoot')).forEach((chip) => {
        const on = chip.dataset.filter === ui.agentFilter;
        chip.classList.toggle('is-active', on);
        chip.setAttribute('aria-pressed', String(on));
      });
      renderAgentResults();
      break;
    }
    case 'reset-agent-filter': {
      ui.agentQuery = '';
      ui.agentFilter = 'all';
      const input = $('#agentSearch');
      if (input) {
        input.value = '';
        input.focus();
      }
      $$('.filter-chip', $('#modalRoot')).forEach((chip) => {
        const on = chip.dataset.filter === 'all';
        chip.classList.toggle('is-active', on);
        chip.setAttribute('aria-pressed', String(on));
      });
      renderAgentResults();
      break;
    }
    case 'add-to-group':
      void addParticipantToActiveGroup(el.dataset.user);
      break;
    case 'open-profile':
      openProfileModal(el.dataset.user);
      break;
    case 'edit-user':
      openToolEditor(el.dataset.user);
      break;
    case 'open-tool-create':
      openToolEditor(null);
      break;
    case 'open-tool-builder':
      openModal('tool-builder');
      break;
    case 'apply-tool-template':
      applyToolTemplate(el.dataset.id);
      break;
    case 'search-pick': {
      const item = ui.searchItems[Number(el.dataset.index)];
      if (item) pickSearchItem(item);
      break;
    }
    case 'toggle-notices':
      ui.noticeOpen = !ui.noticeOpen;
      if (ui.noticeOpen) {
        ui.popover = null;
        renderPopover();
      }
      renderNotice();
      break;
    case 'mark-all-read':
      markAllNoticesRead();
      break;
    case 'notice-pick':
      pickNotice(el.dataset.id);
      break;
    case 'settings-tab': {
      ui.settingsTab = el.dataset.tab || 'profile';
      $$('.settings-tab', $('#modalRoot')).forEach((tab) => tab.classList.toggle('is-active', tab.dataset.tab === ui.settingsTab));
      $$('.settings-pane', $('#modalRoot')).forEach((pane) => {
        pane.hidden = pane.dataset.settingsPane !== ui.settingsTab;
      });
      break;
    }
    case 'pick-avatar':
      $('#settingsAvatarFile')?.click();
      break;
    case 'remove-avatar': {
      if (ui.previewBlob) {
        URL.revokeObjectURL(ui.previewBlob);
        ui.previewBlob = null;
      }
      ui.pendingAvatar = null;
      const url = $('#settingsAvatarUrl');
      const file = $('#settingsAvatarFile');
      if (url) url.value = '';
      if (file) file.value = '';
      updateSettingsAvatarPreview();
      break;
    }
    case 'delete-account':
      void deleteAccount();
      break;
    case 'sign-out':
      void signOut();
      break;
    case 'toggle-notify':
      void toggleNotify();
      break;
    case 'test-notify':
      testNotify();
      break;
    case 'detect-opencode':
      void detectOpencode();
      break;
    case 'test-opencode':
      void testOpencode();
      break;
    case 'tool-template': {
      const language = $('#toolLanguage')?.value || 'python';
      const codeInput = $('#toolCode');
      if (codeInput) codeInput.value = toolTemplateFor(language);
      break;
    }
    case 'add-tool-env-row': {
      const host = $('#toolEnvRows');
      if (host) {
        host.insertAdjacentHTML('beforeend', toolEnvRowHtml());
        const rows = [...host.querySelectorAll('.tool-env-row')];
        rows[rows.length - 1]?.querySelector('.tool-env-key')?.focus();
      }
      break;
    }
    case 'remove-tool-env-row':
      el.closest('.tool-env-row')?.remove();
      break;
    case 'tool-test':
      void runToolTest();
      break;
    case 'tool-fix':
      void runToolFix();
      break;
    case 'clear-history': {
      const room = ui.modal?.type === 'group-settings' ? getRoom(ui.modal.roomId) : activeRoom();
      if (room) void clearRoomHistory(room);
      break;
    }
    case 'delete-group': {
      const room = ui.modal?.type === 'group-settings' ? getRoom(ui.modal.roomId) : activeRoom();
      if (room) void deleteGroup(room);
      break;
    }
    case 'confirm-modal': {
      const modal = ui.modal;
      if (!modal || modal.type !== 'confirm' || typeof modal.onConfirm !== 'function') break;
      const fn = modal.onConfirm;
      closeModal(false);
      Promise.resolve(fn()).catch((error) => showToast(error.message || String(error), 'error'));
      break;
    }
    default:
      break;
  }
}

function handleInput(event) {
  const target = event.target;
  if (!target) return;
  if (target.id === 'composerInput') {
    autoGrow(target);
    updateSendButton();
    updateMentionPop();
    notifyTyping();
    saveDraft();
  } else if (target.id === 'agentSearch') {
    ui.agentQuery = target.value;
    renderAgentResults();
  } else if (target.id === 'globalSearch') {
    ui.searchQuery = target.value;
    ui.searchIndex = 0;
    renderSearchResults();
  } else if (target.id === 'settingsAvatarUrl' || target.id === 'settingsEmoji') {
    if (target.id === 'settingsAvatarUrl' && target.value.trim()) {
      ui.pendingAvatar = null;
      if (ui.previewBlob) {
        URL.revokeObjectURL(ui.previewBlob);
        ui.previewBlob = null;
      }
    }
    updateSettingsAvatarPreview();
  }
}

function handleChange(event) {
  const target = event.target;
  if (!target || !target.matches) return;
  if (target.matches('input[name="kind"]')) {
    const form = $('#createGroupForm');
    if (!form) return;
    const kind = target.value;
    ui.createKind = kind;
    $$('[data-kind-section]', form).forEach((section) => {
      section.hidden = section.dataset.kindSection !== kind;
    });
    const hint = form.querySelector('.field-hint');
    const kindHint = kind === 'people' ? t('room.creatorHint') : kind === 'tools' ? t('room.toolsOnlyHint') : t('room.groupsOnlyHint');
    if (hint && hint.closest('fieldset')) hint.textContent = kindHint;
    updateCreateGroupCounts();
  } else if (target.matches('#createGroupForm input[name="memberIds"]')) {
    updateCreateGroupCounts();
  } else if (target.matches('#groupSettingsForm input[name="memberIds"]')) {
    updateGroupSettingsCounts();
  } else if (target.id === 'settingsAvatarFile') {
    const file = target.files?.[0];
    if (!file) return;
    if (!validateAvatarFile(file)) {
      target.value = '';
      return;
    }
    if (ui.previewBlob) URL.revokeObjectURL(ui.previewBlob);
    ui.pendingAvatar = file;
    ui.previewBlob = URL.createObjectURL(file);
    const url = $('#settingsAvatarUrl');
    if (url) url.value = '';
    updateSettingsAvatarPreview();
  } else if (target.id === 'toolMode') {
    const codeMode = target.value === 'code';
    const langField = $('#toolLanguageField');
    const codeField = $('#toolCodeField');
    const commandField = $('#toolCommandField');
    if (langField) langField.hidden = !codeMode;
    if (codeField) codeField.hidden = !codeMode;
    if (commandField) commandField.hidden = codeMode;
    if (codeMode) {
      const code = $('#toolCode');
      if (code && !code.value.trim()) code.value = toolTemplateFor($('#toolLanguage')?.value || 'python');
    }
  } else if (target.id === 'toolLanguage') {
    const code = $('#toolCode');
    if (code && (!code.value.trim() || templatesKnown().includes(code.value))) code.value = toolTemplateFor(target.value);
  } else if (target.id === 'settingsLanguage') {
    setLocale(target.value);
    ui.settingsTab = 'preferences';
    closeModal(false);
    openModal('settings', { tab: 'preferences' });
  } else if (target.id === 'settingsReduceMotion') {
    ui.reduceMotion = target.checked;
    localStorage.setItem(LS_REDUCE_MOTION, ui.reduceMotion ? '1' : '0');
    applyPreferences();
  } else if (target.name === 'density') {
    ui.density = target.value === 'compact' ? 'compact' : 'comfortable';
    localStorage.setItem(LS_DENSITY, ui.density);
    applyPreferences();
  } else if (target.id === 'settingsTheme') {
    ui.theme = target.checked ? 'dark' : 'light';
    localStorage.setItem(LS_THEME, ui.theme);
    applyPreferences();
  }
}

function handleSubmit(event) {
  const form = event.target;
  if (!form || !form.id) return;
  if (form.id === 'createGroupForm') {
    event.preventDefault();
    void handleCreateGroup(form);
  } else if (form.id === 'groupSettingsForm') {
    event.preventDefault();
    void handleSaveGroupSettings(form);
  } else if (form.id === 'settingsForm') {
    event.preventDefault();
    void handleSaveSettings(form);
  } else if (form.id === 'toolEditorForm') {
    event.preventDefault();
    void handleSaveTool(form);
  } else if (form.id === 'toolBuilderForm') {
    event.preventDefault();
    void handleGenerateTool(form);
  }
}

function handleKeydown(event) {
  const target = event.target;
  const composing = event.isComposing || event.keyCode === 229 || imeComposing;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'k') {
    if (composing) return;
    event.preventDefault();
    if (!ui.modal) openModal('search');
    else if (ui.modal.type === 'search') closeModal();
    return;
  }
  if (event.key === 'Escape') {
    if (ui.modal) {
      event.preventDefault();
      closeModal();
      return;
    }
    if (ui.popover) {
      ui.popover = null;
      renderPopover();
      return;
    }
    if (ui.noticeOpen) {
      ui.noticeOpen = false;
      renderNotice();
      return;
    }
    if (state.mention.open) {
      event.preventDefault();
      hideMentionPop();
      return;
    }
    if (!mqWide.matches && ui.sidebarOpen) {
      ui.sidebarOpen = false;
      syncLayout();
      return;
    }
    if (!mqDesktop.matches && ui.panelOpen) {
      ui.panelOpen = false;
      syncLayout();
      renderHeader();
      renderContext();
      return;
    }
    return;
  }
  if (event.key === 'Tab' && ui.modal) {
    const root = $('#modalRoot');
    const focusables = root
      ? $$('button:not([disabled]), a[href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])', root).filter((n) => !n.hidden && n.offsetParent !== null)
      : [];
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (!root.contains(active)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
    return;
  }
  if (!target || !target.id) return;
  if (target.id === 'composerInput') {
    if (composing) return;
    if (event.key === 'Enter' && performance.now() - compositionEndedAt < 80) return;
    if (state.mention.open) {
      const items = state.mention.items || [];
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveMention(1);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveMention(-1);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        if (items.length) chooseMention(clamp(state.mention.index, 0, items.length - 1));
        else hideMentionPop();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  } else if (target.id === 'globalSearch') {
    handleSearchKey(event);
  }
}

function handleCompositionStart() {
  imeComposing = true;
  hideMentionPop();
}

function handleCompositionEnd() {
  imeComposing = false;
  compositionEndedAt = performance.now();
}

function bindGlobalEvents() {
  document.addEventListener('click', handleClick);
  document.addEventListener('input', handleInput);
  document.addEventListener('change', handleChange);
  document.addEventListener('submit', handleSubmit);
  document.addEventListener('keydown', handleKeydown);
  document.addEventListener('compositionstart', handleCompositionStart, true);
  document.addEventListener('compositionend', handleCompositionEnd, true);
  if (mqDesktop.addEventListener) mqDesktop.addEventListener('change', handleMediaChange);
  if (mqWide.addEventListener) mqWide.addEventListener('change', handleMediaChange);
  window.addEventListener('resize', handleMediaChange);
  const scrollerEl = $('#msgScroll');
  if (scrollerEl) {
    scrollerEl.addEventListener('scroll', () => {
      if (ui.popover) {
        ui.popover = null;
        renderPopover();
      }
      const room = activeRoom();
      if (room) {
        scrollMemory.set(room.id, { top: scrollerEl.scrollTop });
        syncReadProgress(room, atBottom());
      }
      if (scrollerEl.scrollTop < 40) void loadOlder();
    }, { passive: true });
  }
  $('#jump-latest')?.addEventListener('click', jumpToLatest);
  $('#agent-stop-btn')?.addEventListener('click', () => void cancelAgentReply());
  $('#composerInput')?.addEventListener('blur', () => {
    setTimeout(() => {
      const menu = $('#mentionMenu');
      if (menu && !document.activeElement?.closest?.('#mentionMenu')) hideMentionPop();
    }, 150);
  });
  $('#mentionMenu')?.addEventListener('mousedown', (event) => event.preventDefault());
}

boot();

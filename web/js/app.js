import { api, ApiError, openSocket } from './api.js';
import { AgentRuntime } from './agent.js';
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
import {
  avatarEl,
  confirmDialog,
  copyText,
  debounce,
  el,
  fmtDay,
  fmtRelative,
  fmtTime,
  icon,
  iconBtn,
  openModal,
  previewText,
  startOfDay,
  toast,
} from './ui.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const LS_ROOM = 'allchat.room';

const state = {
  meId: null,
  activeRoomId: localStorage.getItem(LS_ROOM) || null,
  sidebarTab: localStorage.getItem('allchat.sidebarTab') === 'contacts' ? 'contacts' : 'chats',
  users: new Map(),
  rooms: new Map(),
  groupDirectory: new Map(), // minimal summaries for groups shown inside my rooms
  messages: new Map(),
  hasMore: new Map(),
  unread: new Map(),
  unreadAgent: new Set(), // rooms whose unread backlog contains an agent reply
  online: new Set(),
  typing: new Map(), // roomId -> Map(userId -> { kind, at })
  // Group triage: agents that are deciding whether an unaddressed group
  // message deserves an answer. Shown in a tray above the composer, never as
  // message rows. roomId -> { messageId, users: Map(userId -> { at, thinking }) }
  triage: new Map(),
  deltas: new Map(), // `${userId}:${roomId}` -> { userId, roomId, messageId, text, at }
  agentFailure: new Map(), // roomId -> { messageId, text, at }
  pendingAsk: new Map(), // `${roomId}:${userId}` -> { userId, question }
  settings: {},
  replyTo: null,
  drawerRoomId: null,
  connected: false,
  booted: false,
  mention: { open: false, items: [], index: 0, start: 0, end: 0 },
  toolsExpanded: false,
  contactProfile: null, // { kind: 'user'|'tool'|'group', id } shown in the right pane
};

const dom = {};
let socket = null;
let runtime = null;
let renderQueued = false;
let pendingForceScroll = false;
// True while the log should stay glued to the newest message (WeChat behaviour).
// Where each room was left: { top, atBottom }. Entering a room restores it, so
// new messages wait below until the reader scrolls down (Slack/WeChat behaviour).
// Per-room read marker (ms); messages after it are unread.
const readMarkers = new Map();
// Exact scroll offset per room, so re-entering shows the same place (new messages
// extend the content below it instead of pulling the view down).
const scrollMemory = new Map();
let typingStopTimer = null;
let lastTypingSent = 0;
let observedRoomId = null;
// IME state: confirming a Chinese/Japanese candidate with Enter fires a
// keydown that must not send the message.
let imeComposing = false;
let compositionEndedAt = 0;


// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function getUser(id) {
  return state.users.get(id) || null;
}

function getRoom(id) {
  return state.rooms.get(id) || null;
}

function me() {
  return getUser(state.meId);
}

function isOnline(user) {
  if (!user) return false;
  // Presence is live: only users with a WebSocket right now are online. The
  // stored `status` field is profile data and was set to "online" for everyone
  // at registration, which made offline people look green forever.
  return state.online.has(user.id);
}

function roomMembers(room) {
  if (!room) return [];
  return room.memberIds.map(getUser).filter(Boolean);
}

/** Effective membership: direct member, creator, or inside a child group. */
function roomAllowsUser(room, userId = state.meId, seen = new Set()) {
  if (!room || !userId) return false;
  if ((room.memberIds || []).includes(userId)) return true;
  if (room.createdBy === userId) return true;
  if (room.type !== 'group') return false;
  if (seen.has(room.id)) return false;
  seen.add(room.id);
  for (const memberId of room.memberIds || []) {
    const member = state.rooms.get(memberId) || state.groupDirectory.get(memberId);
    if (member && member.type === 'group' && roomAllowsUser(member, userId, seen)) {
      return true;
    }
  }
  return false;
}

function roomHumans(room) {
  return roomMembers(room).filter((u) => u.kind === 'human');
}

/** Groups that are members of this room (nested group bridge). */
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

function resolveGroup(id) {
  const live = state.rooms.get(id);
  if (live && live.type === 'group') return live;
  const summary = state.groupDirectory.get(id);
  return summary && summary.type === 'group' ? summary : null;
}

function groupParticipant(group) {
  return { ...group, kind: 'group', displayName: group.name, handle: group.handle || '' };
}

/** Groups I belong to (only those can be added as a member of another group). */
function myGroupParticipants() {
  return [...state.rooms.values()]
    .filter((room) => room.type === 'group' && roomAllowsUser(room))
    .map(groupParticipant);
}

function lastMessage(room) {
  return room?.lastMessage || state.messages.get(room?.id)?.at(-1) || null;
}

function roomDisplayName(room) {
  if (!room) return '';
  if (room.type === 'dm') {
    const members = room.memberIds || [];
    if (members.length === 1) {
      // A self-chat is simply your own conversation; use your name, not "You".
      const owner = getUser(members[0]) || me();
      return owner?.displayName || room.name;
    }
    const other = members.map(getUser).find((user) => user && user.id !== state.meId);
    if (other) return other.displayName;
  }
  return room.name;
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

function roleChip(text) {
  return el('span', { class: 'role-chip', text });
}

function roomAvatar(room, size = 42) {
  if (room.type === 'dm') {
    const other = room.memberIds.map(getUser).find((u) => u && u.id !== state.meId) || getUser(room.memberIds[0]);
    return avatarEl(other || { displayName: room.name }, {
      size,
      showStatus: Boolean(other),
      online: isOnline(other),
    });
  }
  return avatarEl({ kind: 'human', displayName: room.name }, { size });
}

function typingLabel(user, kind) {
  if (!user) return t('common.someone');
  if (kind === 'tool') return t('typing.tool', { name: user.displayName });
  if (kind === 'agent') return t('typing.agent', { name: user.displayName });
  return t('typing.human', { name: user.displayName });
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function bindDom() {
  dom.sidebar = document.getElementById('sidebar');
  dom.sidebarScrim = document.getElementById('sidebar-scrim');
  dom.roomList = document.getElementById('room-list');
  dom.railAvatar = document.getElementById('rail-avatar');
  dom.railChats = document.getElementById('rail-chats');
  dom.railContacts = document.getElementById('rail-contacts');
  dom.railSettings = document.getElementById('rail-settings');
  dom.contactsPane = document.getElementById('contacts-pane');
  dom.contactList = document.getElementById('contact-list');
  dom.addPersonBtn = document.getElementById('add-person-btn');
  dom.addToolBtn = document.getElementById('add-tool-btn');
  dom.profilePane = document.getElementById('profile-pane');
  dom.chatHeader = document.getElementById('chat-header');
  dom.chat = document.getElementById('chat');
  dom.jumpLatest = document.getElementById('jump-latest');
  dom.messageScroll = document.getElementById('message-scroll');
  dom.messageList = document.getElementById('message-list');
  dom.composer = document.getElementById('composer');
  dom.composerBox = document.getElementById('composer-box');
  dom.replyBar = document.getElementById('reply-bar');
  dom.triageBar = document.getElementById('triage-bar');
  dom.mentionPop = document.getElementById('mention-pop');
  dom.agentModeChip = document.getElementById('agent-mode-chip');
  dom.agentStopBtn = document.getElementById('agent-stop-btn');
  dom.newRoomBtn = document.getElementById('new-room-btn');
  dom.drawer = document.getElementById('drawer');
  dom.live = document.getElementById('live-region');

  onLocaleChange(() => {
    // Message rows cache their DOM; invalidate them so labels such as
    // "via agent" / "You" are rebuilt in the new locale.
    rendered.roomId = null;
    rendered.ids = [];
    rendered.transient = '';
    applyStatic();
    renderAll();
    updateTitle();
    hideNotifyBanner();
    maybeShowNotifyBanner();
  });

  dom.newRoomBtn.addEventListener('click', openNewRoom);
  dom.railChats.addEventListener('click', () => setSidebarTab('chats'));
  dom.railContacts.addEventListener('click', () => setSidebarTab('contacts'));
  dom.railSettings.addEventListener('click', openAccountMenu);
  dom.railAvatar.addEventListener('click', () => openProfile(state.meId));
  dom.addPersonBtn?.addEventListener('click', () =>
    openCreateParticipant('human', { onCreated: () => { setSidebarTab('contacts'); renderContacts(); } }),
  );
  dom.addToolBtn?.addEventListener('click', () =>
    openCreateParticipant('tool', {
      onCreated: () => {
        state.toolsExpanded = true;
        setSidebarTab('contacts');
        renderContacts();
      },
    }),
  );
  dom.agentModeChip.addEventListener('click', openAgentMode);
  dom.agentStopBtn?.addEventListener('click', () => void cancelAgentReply());
  dom.jumpLatest?.addEventListener('click', jumpToLatest);
  dom.composer.addEventListener('input', onComposerInput);
  dom.composer.addEventListener('keydown', onComposerKeyDown);
  dom.composer.addEventListener('compositionstart', () => {
    imeComposing = true;
  });
  dom.composer.addEventListener('compositionend', () => {
    imeComposing = false;
    compositionEndedAt = performance.now();
  });
  dom.composer.addEventListener('click', () => updateMentionPop());
  dom.composer.addEventListener('blur', () => {
    setTimeout(() => hideMentionPop(), 120);
  });

  dom.sidebarScrim.addEventListener('click', closeSidebar);

  document.addEventListener('click', (event) => {
    if (!state.drawerRoomId) return;
    if (dom.drawer.contains(event.target)) return;
    if (event.target.closest('#chat-header') || event.target.closest('.drawer')) return;
    closeDrawer();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      hideMentionPop();
      if (state.drawerRoomId) closeDrawer();
    }
  });

  window.addEventListener('resize', () => {
    autoGrowComposer();
    sizeReplyQuotes();
    if (state.mention.open) updateMentionPop();
  });
}

async function boot() {
  if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
  initLocale();
  applyStatic();
  bindDom();
  try {
    const session = await api('/api/auth/session');
    if (!session.authenticated) {
      location.replace('/login.html');
      return;
    }
    const data = await api('/api/bootstrap');
    for (const user of data.users) state.users.set(user.id, user);
    for (const group of data.groupDirectory || []) {
      state.groupDirectory.set(group.id, group);
    }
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

    if (!state.activeRoomId || !state.rooms.has(state.activeRoomId)) {
      state.activeRoomId = sortedRooms()[0]?.id || null;
    }

    runtime = new AgentRuntime({
      getMe: me,
      onResult: (payload) => void postAgentResult(payload),
      onError: (error, job) => {
        if (job) clearAgentPreview(job.userId, job.roomId);
        // Group triage is speculative: a failure (offline URL, timeout) must not
        // leave an inline failure card in the room.
        if (job?.reason === 'triage') return;
        if (job?.roomId && job.userId === state.meId) {
          recordAgentFailure(job.roomId, job.messageId, error);
        } else {
          toast(t('agents.failedShort'), 'error', 6000);
        }
        console.error('Agent error', error);
      },
      onStateChange: () => {
        renderHeader();
        renderRoomList();
        renderComposer();
      },
    });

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
        renderRoomList();
        updateTitle();
        updateJumpLatest();
      }
    });

    state.booted = true;
    renderAll();
    maybeShowNotifyBanner();
    setSidebarTab(state.sidebarTab);
    if (state.activeRoomId) {
      await openRoom(state.activeRoomId, { load: true, forceScroll: true });
    }
    autoGrowComposer();
    setInterval(tickEphemeral, 1500);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      location.replace('/login.html');
      return;
    }
    console.error(error);
    document.body.innerHTML = '';
    const box = el('div', { class: 'chat-empty', style: { height: '100dvh' } }, [
      el('div', { class: 'big', text: '🛠️' }),
      el('h3', { text: t('error.bootTitle') }),
      el('p', { text: error.message || 'Unknown error' }),
      el('button', { class: 'btn primary', text: t('common.retry'), onclick: () => location.reload() }),
    ]);
    document.body.append(box);
  }
}

// ---------------------------------------------------------------------------
// Socket events
// ---------------------------------------------------------------------------

const NOTIFY_BANNER_KEY = 'allchat.notifyBannerDismissed';

function hideNotifyBanner() {
  document.getElementById('notify-banner')?.remove();
}

function maybeShowNotifyBanner() {
  if (document.getElementById('notify-banner')) return;
  if (!notify.usable() || !notify.enabled()) return;
  if (notify.permission() !== 'default') return;
  if (localStorage.getItem(NOTIFY_BANNER_KEY) === '1') return;
  if (!dom.chat) return;

  const banner = el('div', { class: 'notify-banner', id: 'notify-banner' }, [
    el('span', { class: 'notify-banner-text', text: t('notify.banner') }),
    el('button', {
      class: 'btn small primary',
      text: t('notify.enable'),
      onclick: async () => {
        const result = await notify.requestPermission();
        hideNotifyBanner();
        if (result === 'granted') {
          notify.setEnabled(true);
          toast(t('notify.enabledToast'), 'success', 3000);
        } else {
          toast(t('notify.blocked'), 'warn', 4000);
        }
      },
    }),
    el('button', {
      class: 'icon-btn',
      title: t('common.close'),
      onclick: () => {
        localStorage.setItem(NOTIFY_BANNER_KEY, '1');
        hideNotifyBanner();
      },
    }, [icon('close', 16)]),
  ]);
  dom.chat.insertBefore(banner, dom.messageScroll);
}

const readTimers = new Map();

/** Persist "I have read this room up to <at>" so a refresh keeps the badge right. */
function markRoomRead(roomId, { immediate = false, at = null } = {}) {
  if (!roomId) return;
  const stamp = at ?? Date.now();
  const send = () => {
    readTimers.delete(roomId);
    api(`/api/rooms/${encodeURIComponent(roomId)}/read`, {
      method: 'POST',
      body: { at: stamp },
    }).catch(() => {});
  };
  if (immediate) {
    const pending = readTimers.get(roomId);
    if (pending) clearTimeout(pending);
    send();
    return;
  }
  if (readTimers.has(roomId)) return;
  readTimers.set(roomId, setTimeout(send, 500));
}

/**
 * Offset that leaves the last read message just above the fold, so unread
 * messages stay out of view. Returns null when there is no read history.
 */
function readBoundaryOffset(roomId) {
  const marker = readMarkers.get(roomId) || 0;
  const messages = state.messages.get(roomId) || [];
  const lastRead = [...messages].reverse().find((message) => message.createdAt <= marker);
  if (!lastRead) return null;
  const row = messageRowById(lastRead.id);
  const scrollEl = dom.messageScroll;
  if (!row || !scrollEl) return null;
  scrollEl.scrollTop = 0;
  const box = scrollEl.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  return Math.max(0, rect.bottom - box.top - scrollEl.clientHeight + 8);
}

/** Show "new messages" above the first unread bubble, like every chat app. */
function placeUnreadDivider(room) {
  document.getElementById('unread-divider')?.remove();
  if (!room || !dom.messageList) return;
  const marker = readMarkers.get(room.id) || 0;
  const first = (state.messages.get(room.id) || []).find(
    (message) => message.createdAt > marker && message.authorId !== state.meId,
  );
  if (!first) return;
  const row = messageRowById(first.id);
  if (!row) return;
  row.before(
    el('div', { class: 'unread-divider', id: 'unread-divider', text: t('chat.unreadDivider') }),
  );
}

function scroller() {
  return dom.messageScroll;
}

/** Distance from the bottom, in pixels. */
function distanceToBottom() {
  const node = scroller();
  if (!node) return 0;
  return node.scrollHeight - node.scrollTop - node.clientHeight;
}

function atBottom(threshold = 80) {
  return distanceToBottom() <= threshold;
}

/** Jump to the newest message; repeated after late layout settles. */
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

function messageRowById(id) {
  if (!dom.messageList) return null;
  return dom.messageList.querySelector(`.msg-row[data-id="${CSS.escape(id)}"]`);
}

/**
 * Advance the read marker one message at a time as the reader scrolls down, so
 * the unread count drops by one per message actually passed.
 */
function syncReadProgress(room, atBottom) {
  if (performance.now() < ignoreReadSyncUntil) return;
  const messages = state.messages.get(room.id) || [];
  const marker = readMarkers.get(room.id) || 0;

  if (atBottom) {
    const stamp = Date.now();
    readMarkers.set(room.id, stamp);
    markRoomRead(room.id, { at: stamp });
    if ((state.unread.get(room.id) || 0) !== 0) {
      state.unread.set(room.id, 0);
      state.unreadAgent.delete(room.id);
      renderRoomList();
      updateTitle();
    }
    placeUnreadDivider(room);
    updateJumpLatest();
    return;
  }

  const box = dom.messageScroll.getBoundingClientRect();
  let highest = marker;
  const remaining = [];
  for (const message of messages) {
    if (message.authorId === state.meId || message.createdAt <= marker) continue;
    const row = messageRowById(message.id);
    // Seen as soon as any part of the bubble is inside the viewport.
    const seen = row
      ? row.getBoundingClientRect().bottom > box.top &&
        row.getBoundingClientRect().top < box.bottom - 4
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
    if (remaining.some((message) => message.kind === 'agent')) {
      state.unreadAgent.add(room.id);
    } else {
      state.unreadAgent.delete(room.id);
    }
    renderRoomList();
    updateTitle();
  }
  updateJumpLatest();
}

/** Floating "N new messages" button shown while the reader is scrolled up. */
function updateJumpLatest() {
  if (!dom.jumpLatest) return;
  const room = activeRoom();
  const count = room ? state.unread.get(room.id) || 0 : 0;
  const show = Boolean(room) && !atBottom() && count > 0;
  dom.jumpLatest.hidden = !show;
  if (!show) return;
  dom.jumpLatest.textContent = t(count === 1 ? 'chat.newMessage' : 'chat.newMessages', { count });
  dom.jumpLatest.setAttribute('aria-label', t('chat.jumpToLatest'));
}

function jumpToLatest() {
  const room = activeRoom();
  if (!room) return;
  state.unread.set(room.id, 0);
  state.unreadAgent.delete(room.id);
  readMarkers.set(room.id, Date.now());
  markRoomRead(room.id, { immediate: true });
  renderMessageList({});
  scrollToBottom();
  renderRoomList();
  renderHeader();
  updateTitle();
  updateJumpLatest();
}

function announceIncoming(message) {
  const room = state.rooms.get(message.roomId);
  if (!room) return;
  if (
    !notify.shouldNotify({
      message,
      meId: state.meId,
      roomId: message.roomId,
      activeRoomId: state.activeRoomId,
      hidden: document.hidden,
    })
  ) {
    return;
  }
  notify.notifyMessage({
    room,
    author: state.users.get(message.authorId),
    message,
    onClick: (roomId) => {
      void openRoom(roomId, { load: true, forceScroll: true });
    },
  });
}

function handleSocketEvent(event) {
  switch (event.type) {
    case 'hello':
      state.online = new Set(event.online || []);
      renderAll();
      break;
    case 'presence':
      state.online = new Set(event.users || []);
      renderRoomList();
      renderHeader();
      renderDrawer();
      renderContacts();
      renderContactProfile();
      break;
    case 'triage:start': {
      const room = getRoom(event.roomId);
      if (!room || !roomAllowsUser(room)) break;
      const sameBatch =
        state.triage.get(event.roomId)?.messageId === event.messageId;
      const batch = sameBatch
        ? state.triage.get(event.roomId)
        : { messageId: event.messageId, users: new Map() };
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
      for (const group of event.groups || []) {
        state.groupDirectory.set(group.id, group);
      }
      state.rooms.set(room.id, room);
      renderRoomList();
      renderContacts();
      renderContactProfile();
      if (room.id === state.activeRoomId) {
        renderHeader();
        renderDrawer();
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
            }
      renderAll();
      break;
    case 'user:removed':
      state.users.delete(event.userId);
      for (const room of state.rooms.values()) {
        room.memberIds = room.memberIds.filter((id) => id !== event.userId);
      }
      renderAll();
      break;
    case 'agent:job':
      runtime?.handleJob(event);
      break;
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
        if (event.roomId !== state.activeRoomId) renderRoomList();
      }
      break;
    }
    case 'agent:cancelled': {
      clearAgentPreview(event.userId, event.roomId);
      if (event.userId === state.meId) {
        state.pendingAsk.delete(`${event.roomId}:${state.meId}`);
      }
      setTyping(event.roomId, event.userId, 'agent', false);
      renderComposer();
      if (event.roomId === state.activeRoomId) scheduleRender({ messages: true });
      break;
    }
    case 'agent:typing':
    case 'typing': {
      const room = getRoom(event.roomId);
      if (!room || !roomAllowsUser(room)) break;
      if (
        event.userId === state.meId &&
        event.kind === 'agent' &&
        event.state === 'start' &&
        !event.triage &&
        event.roomId === state.activeRoomId
      ) {
        // The owner asked their own agent (hover action or mention): follow the
        // answer from the moment the turn starts, even if they had scrolled up.
        pendingForceScroll = true;
      }
      if (event.triage) {
        // Triage never creates a typing row: mark the waiting-zone chip as
        // "considering" instead.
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
      toast(event.code ? t(event.code, event.params || {}) : event.message, event.level || 'info');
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
    if (kind !== 'human') {
      // keep the live preview visible until the final message replaces it
    }
  } else {
    map.delete(userId);
    if (kind === 'agent') {
      const key = `${userId}:${roomId}`;
      const delta = state.deltas.get(key);
      if (delta && !activeMessages().some((m) => m.kind === 'agent' && m.parentId === delta.messageId && m.authorId === userId)) {
        // A manual/failed run may stop without a message; let the preview linger briefly.
        delta.at = Date.now();
      }
    }
  }
  if (roomId === state.activeRoomId) scheduleRender({ messages: true });
  renderRoomList();
  renderHeader();
}

function tickEphemeral() {
  let changed = false;
  const nowTs = Date.now();
  for (const [roomId, map] of state.typing) {
    for (const [userId, entry] of map) {
      if (nowTs - entry.at > (entry.kind === 'human' ? 4500 : 60_000)) {
        map.delete(userId);
        changed = true;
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
  // An agent whose runtime never picked up the job (tab open, agent off)
  // would otherwise leave a chip forever. Nothing is announced when it expires.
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
    renderRoomList();
    renderHeader();
    if (state.activeRoomId) renderMessageList();
  }
}

function onIncomingMessage(message) {
  const room = getRoom(message.roomId);
  // Live events and POST responses can only touch rooms this user belongs to.
  if (!room || !roomAllowsUser(room)) return;
  const list = state.messages.get(message.roomId);
  const exists = (list || []).some(
    (m) =>
      m.id === message.id ||
      (m.meta?.clientId &&
        message.meta?.clientId &&
        m.meta.clientId === message.meta.clientId &&
        m.authorId === message.authorId),
  );
  if (!exists) {
    if (!state.messages.has(message.roomId)) state.messages.set(message.roomId, []);
    const target = state.messages.get(message.roomId);
    target.push(message);
    target.sort((a, b) => a.createdAt - b.createdAt);
  }
  if (room) {
    room.lastMessage = message;
    room.updatedAt = message.createdAt;
    state.rooms.set(room.id, room);
  }

  if (message.kind === 'agent') {
    for (const [key, delta] of state.deltas) {
      if (delta.userId === message.authorId && delta.roomId === message.roomId) {
        state.deltas.delete(key);
      }
    }
  }

  const active = message.roomId === state.activeRoomId;
  const visible = active && !document.hidden;
  // Decide from the position *before* the append: if the reader was at the
  // bottom they want to see it, otherwise their place is untouched.
  const wasAtBottom = visible && atBottom();
  const follow = wasAtBottom;

  if (!exists && message.authorId !== state.meId && !follow) {
    const count = (state.unread.get(message.roomId) || 0) + 1;
    state.unread.set(message.roomId, count);
    if (message.kind === 'agent') state.unreadAgent.add(message.roomId);
  }

  if (active) {
    renderMessageList();
    renderComposer();
    if (follow) scrollToBottom();
    if (visible) syncReadProgress(room, follow || atBottom());
  }
  renderRoomList();
  renderHeader();
  updateTitle();
  if (active) updateJumpLatest();
  announce(message);
}

function announce(message) {
  if (!dom.live) return;
  const author = getUser(message.authorId) || resolveGroup(message.authorId);
  const text = previewText(message.text, 120);
  dom.live.textContent = `${author ? author.displayName || author.name : t('common.someone')}: ${text}`;
}

function agentReplyBody(job, user, result) {
  return {
    text: result.text,
    parentId: job.messageId || undefined,
    clientId: `agent_${job.jobId || newClientId()}`,
    meta: {
      viaAgent: true,
      agentName: `${user.displayName}’s agent`,
      model: result.model || null,
      question: job.question || undefined,
    },
  };
}

function postAgentMessage(roomId, body) {
  return api(`/api/rooms/${encodeURIComponent(roomId)}/messages`, { method: 'POST', body });
}

/** A network glitch or relay 5xx is worth one silent retry; a 4xx is not. */
function isTransientPostError(error) {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500;
}

function restoreAskedQuestion(job) {
  if (job.question && job.roomId === state.activeRoomId && !dom.composer.value.trim()) {
    dom.composer.value = job.question;
    autoGrowComposer();
    renderComposer();
  }
}

async function postAgentResult({ job, result }) {
  const user = getUser(job.userId);
  if (!user || !getRoom(job.roomId)) return;

  if (result?.cancelled) {
    clearAgentPreview(job.userId, job.roomId);
    state.pendingAsk.delete(`${job.roomId}:${job.userId}`);
    if (job.roomId === state.activeRoomId) scheduleRender({ messages: true });
    return;
  }
  // Triage can decide the message needs no answer; an empty (or malformed)
  // result is also nothing to post. Never send a blank body: the relay would
  // reject it and the streamed preview would vanish without a trace.
  const text = typeof result?.text === 'string' ? result.text : '';
  if (result?.suppressed || !text.trim()) {
    clearAgentPreview(job.userId, job.roomId);
    state.pendingAsk.delete(`${job.roomId}:${job.userId}`);
    restoreAskedQuestion(job);
    if (job.roomId === state.activeRoomId) scheduleRender({ messages: true });
    return;
  }

  const body = agentReplyBody(job, user, result);
  let data = null;
  let failure = null;
  // The clientId makes the retry idempotent: if the first POST landed but its
  // response was lost, the relay returns the stored message instead of a copy.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      data = await postAgentMessage(job.roomId, body);
      failure = null;
      break;
    } catch (error) {
      failure = error;
      if (!isTransientPostError(error) || attempt === 1) break;
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }

  state.pendingAsk.delete(`${job.roomId}:${job.userId}`);
  if (failure) {
    // Keep the generated answer instead of dropping it: the inline card can
    // re-post exactly this body, so a failed post never loses the reply.
    clearAgentPreview(job.userId, job.roomId);
    restoreAskedQuestion(job);
    recordAgentFailure(job.roomId, job.messageId, failure, {
      pending: body,
      replyText: body.text,
      postError: t('agents.postFailed', { error: failure.message }),
    });
    return;
  }

  state.agentFailure.delete(job.roomId);
  onIncomingMessage(data.message);
  if (job.roomId === state.activeRoomId) {
    scheduleRender({ messages: true });
  }
  if (result.partial) toast(t('agents.timeout'), 'warn');
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderAll() {
  if (!state.booted) return;
  renderRoomList();
  renderHeader();
  renderComposer();
  renderDrawer();
  renderContacts();
  renderContactProfile();
  renderMessageList();
  syncSidebarView();
  updateTitle();
}

function scheduleRender({ messages = false, forceScroll = false } = {}) {
  if (forceScroll) pendingForceScroll = true;
  if (messages) {
    if (forceScroll) pendingForceScroll = true;
  }
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const force = pendingForceScroll;
    pendingForceScroll = false;
    renderRoomList();
    renderHeader();
    renderComposer();
    if (messages) renderMessageList({ forceScroll: force });
  });
}

function renderRoomList() {
  if (!dom.roomList) return;
  const rooms = sortedRooms();
  const fragment = document.createDocumentFragment();
  if (!rooms.length) {
    fragment.append(el('div', { class: 'empty-state', text: 'No conversations yet.' }));
  }
  for (const room of rooms) {
    const active = room.id === state.activeRoomId;
    const last = lastMessage(room);
    const unread = state.unread.get(room.id) || 0;
    const item = el('div', {
      class: `room-item${active ? ' active' : ''}`,
      role: 'button',
      tabindex: '0',
      dataset: { roomId: room.id },
      title: room.type === 'dm' ? roomDisplayName(room) : room.topic || room.name,
      onclick: () => openRoom(room.id),
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openRoom(room.id);
        }
      },
    });

    item.append(roomAvatar(room, 38));

    const badges = el('div', { class: 'room-badges' });
    if (hasWorking(room.id)) badges.append(el('span', { class: 'working-dot', title: t('agents.working') }));
    if (unread > 0) {
      const fromAgent = state.unreadAgent.has(room.id);
      // One neutral badge; agent replies are marked with a small sparkle glyph
      // rather than a different colour.
      badges.append(
        el(
          'span',
          {
            class: `unread-pill${fromAgent ? ' has-agent' : ''}`,
            title: fromAgent ? t('unread.agent', { count: unread }) : t('unread.human', { count: unread }),
          },
          [
            fromAgent ? icon('sparkles', 9) : null,
            el('span', { text: unread > 99 ? '99+' : String(unread) }),
          ],
        ),
      );
    }

    let who = '';
    if (last) {
      const author = getUser(last.authorId);
      const group = last.kind === 'group' ? resolveGroup(last.authorId) : null;
      if (group) who = group.name;
      else if (author) {
        if (last.kind === 'tool') who = author.displayName;
        else if (last.kind === 'agent') who = `${author.displayName}’s agent`;
        else if (author.id === state.meId) who = t('chat.selfLabel');
        else who = author.displayName;
      }
    }

    const preview = el('div', { class: 'room-preview' }, [
      who ? el('span', { class: `preview-who${last?.kind === 'agent' ? ' preview-agent' : ''}`, text: `${who}:` }) : null,
      el('span', { class: 'preview-text', style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' }, text: last ? previewText(last.text, 70) : 'No messages yet' }),
      badges,
    ]);

    const top = el('div', { class: 'room-top' }, [
      el('span', { class: 'room-name', text: roomDisplayName(room) }),
      el('span', { class: 'room-time', text: fmtRelative(last?.createdAt || room.updatedAt || room.createdAt) }),
    ]);

    item.append(el('div', { class: 'room-main' }, [top, preview]));
    fragment.append(item);
  }
  dom.roomList.replaceChildren(fragment);
  renderRail();
}

function renderRail() {
  const user = me();
  if (dom.railAvatar) {
    dom.railAvatar.replaceChildren(
      user ? avatarEl(user, { size: 34, showStatus: true, online: isOnline(user) }) : icon('users', 18),
    );
    const label = user ? `${user.displayName} · @${user.handle}` : t('profile.title');
    dom.railAvatar.title = label;
    dom.railAvatar.setAttribute('aria-label', label);
  }
  const unread = [...state.unread.values()].reduce((sum, n) => sum + n, 0);
  const paint = (node, iconName, active, badge) => {
    if (!node) return;
    const children = [icon(iconName, 20)];
    if (badge) {
      children.push(el('span', { class: 'rail-badge', text: badge > 99 ? '99+' : String(badge) }));
    }
    node.replaceChildren(...children);
    node.classList.toggle('active', active);
    node.setAttribute('aria-selected', active ? 'true' : 'false');
  };
  paint(dom.railChats, 'message', state.sidebarTab === 'chats', unread);
  paint(dom.railContacts, 'users', state.sidebarTab === 'contacts', 0);
  if (dom.railSettings) dom.railSettings.replaceChildren(icon('settings', 19));
  if (dom.newRoomBtn) dom.newRoomBtn.replaceChildren(icon('plus', 19));
}

function setSidebarTab(tab) {
  const next = tab === 'contacts' ? 'contacts' : 'chats';
  state.sidebarTab = next;
  localStorage.setItem('allchat.sidebarTab', state.sidebarTab);
  syncSidebarView();
}

function syncSidebarView() {
  const contacts = state.sidebarTab === 'contacts';
  if (dom.roomList) dom.roomList.hidden = contacts;
  if (dom.contactsPane) dom.contactsPane.hidden = !contacts;
  renderRail();
  if (contacts) renderContacts();
}

function showContacts() {
  setSidebarTab('contacts');
  if (window.innerWidth <= 900) openSidebar();
}

function renderContacts() {
  if (!dom.contactList) return;
  const all = [...state.users.values()];
  const humans = all.filter((u) => u.kind === 'human');
  // Tools are private to their creator: only show my own tools, nested under me.
  const myTools = all.filter(
    (u) => u.kind === 'tool' && (u.ownerId === state.meId || !u.ownerId),
  );
  const groups = [...state.rooms.values()]
    .filter((room) => room.type === 'group')
    .sort((a, b) => roomDisplayName(a).localeCompare(roomDisplayName(b)));

  const children = [];
  if (humans.length) {
    children.push(
      el('div', {
        class: 'contact-section-title',
        text: t('sidebar.peopleCount', { count: humans.length }),
      }),
    );
    for (const user of humans) {
      children.push(contactRow(user));
      if (user.id === state.meId && state.toolsExpanded) {
        if (myTools.length) {
          for (const tool of myTools) children.push(contactRow(tool, { nested: true }));
        } else {
          children.push(
            el('div', { class: 'contact-nested-empty', text: t('sidebar.noToolsYet') }),
          );
        }
      }
    }
  }
  if (groups.length) {
    children.push(
      el('div', { class: 'contact-section-title', text: `${t('sidebar.groups')} · ${groups.length}` }),
    );
    for (const room of groups) children.push(groupRow(room));
  }

  if (!children.length) {
    children.push(
      el('div', { class: 'empty-state', text: t('sidebar.noParticipantsYet') }),
    );
  }
  dom.contactList.replaceChildren(...children);
}

function contactRow(user, { nested = false } = {}) {
  const isTool = user.kind === 'tool';
  const isSelf = !nested && user.id === state.meId;
  const expanded = isSelf && state.toolsExpanded;
  const profileKind = isTool ? 'tool' : 'user';
  const activeProfile =
    state.contactProfile?.kind === profileKind && state.contactProfile?.id === user.id;
  const avatar = avatarEl(user, { size: nested ? 30 : 36, showStatus: !nested, online: isOnline(user) });
  avatar.style.cursor = 'pointer';
  avatar.title = t('profile.view');
  avatar.addEventListener('click', (event) => {
    event.stopPropagation();
    if (window.innerWidth <= 900) closeSidebar();
    showContactProfile(profileKind, user.id);
  });
  const row = el(
    'div',
    {
      class: `contact-item${nested ? ' contact-nested' : ''}${isSelf ? ' contact-self' : ''}${activeProfile ? ' active' : ''}`,
      role: 'button',
      tabindex: '0',
      title: `${user.displayName} · @${user.handle}`,
      onclick: () => {
        if (isSelf) {
          // Keep the prior behaviour: clicking yourself unfolds your tools.
          state.toolsExpanded = !state.toolsExpanded;
          showContactProfile('user', user.id);
          return;
        }
        if (window.innerWidth <= 900) closeSidebar();
        showContactProfile(profileKind, user.id);
      },
      oncontextmenu: (event) => event.preventDefault(),
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          row.click();
        }
      },
    },
    [
      avatar,
      el('div', { class: 'contact-main' }, [
        el('div', { class: 'contact-name' }, [
          el('span', { text: user.displayName }),
          isTool
            ? el('span', { class: 'badge tool', text: t('common.tool') })
            : user.agent?.enabled
              ? el('span', { class: 'badge agent', text: t('common.agent') })
              : null,
        ]),
        el('div', {
          class: 'contact-sub',
          text: isTool
            ? `${user.role || 'Tool'} · @${user.handle}`
            : `${user.role || 'Member'} · @${user.handle}`,
        }),
      ]),
      isSelf
        ? el('span', { class: `contact-caret${expanded ? ' open' : ''}` }, [icon('chevron', 14)])
        : null,
    ],
  );

  return row;
}

// ---------------------------------------------------------------------------
// Contact profile (right pane)
// ---------------------------------------------------------------------------

function contactProfileTarget(profile) {
  if (!profile) return null;
  if (profile.kind === 'group') {
    const room = getRoom(profile.id) || resolveGroup(profile.id);
    return room ? { kind: 'group', entity: room } : null;
  }
  const user = getUser(profile.id);
  if (!user) return null;
  return { kind: user.kind === 'tool' ? 'tool' : 'user', entity: user };
}

function showContactProfile(kind, id) {
  state.contactProfile = { kind, id };
  renderContactProfile();
  renderContacts();
}

function clearContactProfile() {
  if (!state.contactProfile) {
    if (dom.profilePane) dom.profilePane.hidden = true;
    if (dom.chat) dom.chat.classList.remove('profile-open');
    return;
  }
  state.contactProfile = null;
  renderContactProfile();
}

function profileInfoRow(label, value) {
  return el('div', { class: 'profile-info-row' }, [
    el('span', { class: 'profile-info-label', text: label }),
    el('span', { class: 'profile-info-value', text: value === undefined || value === null || value === '' ? '—' : String(value) }),
  ]);
}

function profileInfoSection(title, rows) {
  return el('div', { class: 'profile-card-section' }, [
    el('div', { class: 'profile-card-label', text: title }),
    el('div', { class: 'profile-info' }, rows),
  ]);
}

function renderContactProfile() {
  if (!dom.profilePane) return;
  const target = contactProfileTarget(state.contactProfile);
  if (!target) {
    state.contactProfile = null;
    dom.profilePane.hidden = true;
    dom.profilePane.replaceChildren();
    dom.chat?.classList.remove('profile-open');
    return;
  }

  const { kind, entity } = target;
  const headChildren = [];
  if (kind === 'group') {
    headChildren.push(roomAvatar(entity, 72));
  } else {
    headChildren.push(
      avatarEl(entity, {
        size: 72,
        showStatus: kind === 'user',
        online: kind === 'user' && isOnline(entity),
      }),
    );
  }
  const nameRow = [
    el('span', { text: kind === 'group' ? entity.name : entity.displayName }),
    kind === 'group'
      ? el('span', { class: 'badge', text: t('common.group') })
      : kind === 'tool'
        ? el('span', { class: 'badge tool', text: t('common.tool') })
        : entity.id === state.meId
          ? el('span', { class: 'badge me', text: t('common.you') })
          : null,
  ];
  headChildren.push(el('div', { class: 'profile-card-name' }, nameRow));
  if (entity.handle) {
    headChildren.push(el('div', { class: 'profile-card-handle', text: `@${entity.handle}` }));
  }
  if (kind === 'user') {
    headChildren.push(
      el('div', {
        class: 'profile-card-role',
        text: entity.role || t('common.memberFallback'),
      }),
    );
  } else if (kind === 'tool') {
    headChildren.push(
      el('div', {
        class: 'profile-card-role',
        text: entity.role || t('common.tool'),
      }),
    );
  }

  const sections = [];
  if (kind === 'group') {
    const fullRoom = getRoom(entity.id);
    const members = fullRoom ? roomMembers(entity) : [];
    const groups = fullRoom ? roomGroups(entity) : [];
    const kindKey = groups.length
      ? 'contact.groupKindGroups'
      : members.some((member) => member.kind === 'tool')
        ? 'contact.groupKindTools'
        : 'contact.groupKindPeople';
    const creator = getUser(entity.createdBy);
    sections.push(
      profileInfoSection(t('contact.details'), [
        profileInfoRow(t('contact.kind'), t(kindKey)),
        profileInfoRow(t('room.topic'), entity.topic || t('contact.noTopic')),
        profileInfoRow(
          t('contact.creator'),
          creator ? `${creator.displayName} (@${creator.handle})` : entity.createdBy,
        ),
        profileInfoRow(t('contact.memberList'), members.length + groups.length),
        profileInfoRow(t('contact.created'), entity.createdAt ? fmtDay(entity.createdAt) : ''),
        profileInfoRow(t('contact.id'), entity.id),
      ]),
    );
    if (members.length || groups.length) {
      sections.push(
        el('div', { class: 'profile-card-section' }, [
          el('div', {
            class: 'profile-card-label',
            text: `${t('contact.memberList')} · ${members.length + groups.length}`,
          }),
          el(
            'div',
            { class: 'profile-members' },
            [
              ...members.map((member) => ({ member, isGroup: false })),
              ...groups.map((group) => ({ member: group, isGroup: true })),
            ].map(({ member, isGroup }) =>
              el('div', { class: 'profile-member' }, [
                isGroup ? roomAvatar(member, 24) : avatarEl(member, { size: 24 }),
                el('span', { class: 'profile-member-name', text: isGroup ? member.name : member.displayName }),
                el('span', { class: 'profile-member-handle', text: `@${member.handle}` }),
                isGroup
                  ? el('span', { class: 'badge', text: t('common.group') })
                  : member.kind === 'tool'
                    ? el('span', { class: 'badge tool', text: t('common.tool') })
                    : null,
              ]),
            ),
          ),
        ]),
      );
    }
  } else if (kind === 'tool') {
    const toolConfig = entity.tool || {};
    const owner = getUser(entity.ownerId);
    const rows = [
      profileInfoRow(t('profile.role'), entity.role || t('common.tool')),
      profileInfoRow(
        t('contact.owner'),
        owner ? `${owner.displayName} (@${owner.handle})` : entity.ownerId,
      ),
      profileInfoRow(t('contact.status'), t(isOnline(entity) ? 'common.online' : 'status.offline')),
      profileInfoRow(t('profile.description'), entity.description || t('contact.noDescription')),
      profileInfoRow(
        t('tool.mode'),
        toolConfig.mode === 'code' ? t('tool.modeCode') : t('tool.modeCommand'),
      ),
    ];
    if (toolConfig.language) {
      rows.push(
        profileInfoRow(
          t('tool.language'),
          t(toolConfig.language === 'bash' ? 'tool.languageBash' : 'tool.languagePython'),
        ),
      );
    }
    rows.push(profileInfoRow(t('tool.cwd'), toolConfig.cwd || ''));
    rows.push(profileInfoRow(t('tool.timeout'), `${toolConfig.timeoutMs ?? 20000} ms`));
    if (toolConfig.scriptPath) {
      rows.push(profileInfoRow(t('contact.scriptPath'), toolConfig.scriptPath));
    }
    rows.push(profileInfoRow(t('contact.created'), entity.createdAt ? fmtDay(entity.createdAt) : ''));
    rows.push(profileInfoRow(t('contact.id'), entity.id));
    sections.push(profileInfoSection(t('contact.details'), rows));
    sections.push(
      el('div', { class: 'profile-card-section' }, [
        el('div', { class: 'profile-card-label', text: t('tool.command') }),
        el('div', {
          class: 'profile-command',
          text: toolConfig.command || t('room.noCommand'),
        }),
      ]),
    );
    if (typeof toolConfig.code === 'string' && toolConfig.code.trim()) {
      sections.push(
        el('div', { class: 'profile-card-section' }, [
          el('div', { class: 'profile-card-label', text: t('tool.code') }),
          el('pre', { class: 'profile-code', text: toolConfig.code }),
        ]),
      );
    }
    sections.push(el('div', { class: 'profile-card-note', text: t('contact.toolPrivate') }));
  } else {
    const agent = entity.agent;
    sections.push(
      profileInfoSection(t('contact.details'), [
        profileInfoRow(t('profile.handle'), `@${entity.handle}`),
        profileInfoRow(t('profile.role'), entity.role || t('common.memberFallback')),
        profileInfoRow(t('contact.status'), t(isOnline(entity) ? 'common.online' : 'status.offline')),
        profileInfoRow(t('profile.description'), entity.description || t('contact.noDescription')),
        profileInfoRow(t('contact.created'), entity.createdAt ? fmtDay(entity.createdAt) : ''),
        profileInfoRow(t('contact.id'), entity.id),
      ]),
    );
    if (agent) {
      const isSelfUser = entity.id === state.meId;
      const agentRows = [
        profileInfoRow(t('agent.enable'), agent.enabled ? t('common.yes') : t('common.no')),
        profileInfoRow(
          t('agent.trigger'),
          t(agent.trigger === 'off' ? 'agent.triggerOffShort' : 'agent.triggerMentionShort'),
        ),
        profileInfoRow(
          t('agent.model'),
          agent.model ? `${agent.model.providerID}/${agent.model.modelID}` : t('agent.modelDefault'),
        ),
        profileInfoRow(t('contact.agentId'), agent.agentID || t('agent.agentDefault')),
      ];
      // Other people's profiles only expose the high-level attachment summary;
      // connection credentials/paths/session stats stay on your own profile.
      if (isSelfUser) {
        agentRows.push(
          profileInfoRow(t('agent.url'), agent.url || ''),
          profileInfoRow(t('agent.username'), agent.username || ''),
          profileInfoRow(
            t('agent.password'),
            agent.hasPassword ? t('contact.passwordSet') : t('contact.notSet'),
          ),
          profileInfoRow(t('common.workingDirectory'), agent.directory || ''),
          profileInfoRow(t('contact.sessions'), agent.sessionCount ?? 0),
        );
      }
      sections.push(profileInfoSection(t('agent.section'), agentRows));
    }
  }

  const startBtn = el('button', {
    class: 'btn primary profile-start-btn',
    type: 'button',
    text: t('contact.startConversation'),
    onclick: () => {
      if (kind === 'group') {
        void openRoom(entity.id);
      } else if (kind === 'tool') {
        void openToolConversation(entity.id);
      } else {
        void openDm(entity.id);
      }
    },
  });
  const canEdit = (kind === 'user' && entity.id === state.meId) || kind === 'tool';
  const editBtn = canEdit
    ? el('button', {
        class: 'btn profile-edit-btn',
        type: 'button',
        text: t('contact.edit'),
        onclick: () => {
          openUserEditor(entity.id, {
            onSaved: () => {
              renderContactProfile();
              renderContacts();
            },
          });
        },
      })
    : null;

  dom.chat.dataset.profileKind = kind;
  dom.chat.classList.add('profile-open');
  dom.profilePane.hidden = false;
  dom.profilePane.replaceChildren(
    el('div', { class: 'profile-card' }, [
      el('div', { class: 'profile-card-eyebrow', text: t('contact.profileTitle') }),
      el('div', { class: 'profile-card-head' }, headChildren),
      ...sections,
      el('div', { class: 'profile-card-actions' }, [startBtn, editBtn]),
    ]),
  );
}

/** Start (or reopen) a private conversation containing only this one tool. */
async function openToolConversation(toolId) {
  const tool = getUser(toolId);
  if (!tool || tool.kind !== 'tool') return;
  if (window.innerWidth <= 900) closeSidebar();
  const existing = sortedRooms().find((room) => {
    if (room.type !== 'group') return false;
    if (room.createdBy !== state.meId) return false;
    const ids = room.memberIds || [];
    return ids.length === 1 && ids[0] === toolId;
  });
  if (existing) {
    await openRoom(existing.id);
    return;
  }
  try {
    const data = await api('/api/rooms', {
      method: 'POST',
      body: {
        type: 'group',
        name: tool.displayName,
        topic: tool.description || '',
        memberIds: [toolId],
      },
    });
    state.rooms.set(data.room.id, data.room);
    await openRoom(data.room.id, { load: true, forceScroll: true });
  } catch (error) {
    toast(error.message, 'error');
  }
}

function groupRow(room) {
  const members = roomMembers(room);
  const totalMembers = members.length + roomGroups(room).length;
  const activeProfile =
    state.contactProfile?.kind === 'group' && state.contactProfile?.id === room.id;
  const row = el(
    'div',
    {
      class: `contact-item${activeProfile ? ' active' : ''}`,
      role: 'button',
      tabindex: '0',
      title: `${roomDisplayName(room)} · ${totalMembers} ${t('common.members')}`,
      onclick: () => {
        if (window.innerWidth <= 900) closeSidebar();
        showContactProfile('group', room.id);
      },
      oncontextmenu: (event) => event.preventDefault(),
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          row.click();
        }
      },
    },
    [
      roomAvatar(room, 36),
      el('div', { class: 'contact-main' }, [
        el('div', { class: 'contact-name' }, [
          el('span', { text: roomDisplayName(room) }),
          el('span', { class: 'badge', text: t('common.group') }),
        ]),
        el('div', {
          class: 'contact-sub',
          text: `${members.length} ${t('common.members')} · ${room.topic || t('common.groupChat')}`,
        }),
      ]),
    ],
  );
  return row;
}

function openEditGroup(roomId) {
  const room = getRoom(roomId);
  if (!room || room.type !== 'group') return;
  const isCreator = room.createdBy === state.meId;
  const members = roomMembers(room);
  const groupsOnly = roomGroups(room).length > 0;
  const toolsOnly = !groupsOnly && members.some((u) => u.kind === 'tool');
  // The creator cannot remove themselves; other members cannot remove anyone
  // (the relay enforces this too). Everyone can add new members and edit the
  // group's name and topic. Tool-only and groups-only rooms do not list their
  // creator in memberIds; they reach the room as creator.
  const lockedIds =
    groupsOnly || toolsOnly
      ? new Set(isCreator ? [] : room.memberIds)
      : new Set(isCreator ? [room.createdBy] : room.memberIds);
  const candidates = new Map();
  if (groupsOnly) {
    // Groups-only room: candidates are groups I belong to (only those may be
    // added) plus groups already here even if I am not a member of them.
    for (const group of myGroupParticipants()) {
      if (group.id !== roomId) candidates.set(group.id, group);
    }
    for (const memberId of room.memberIds || []) {
      if (candidates.has(memberId)) continue;
      const group = state.groupDirectory.get(memberId) || state.rooms.get(memberId);
      if (group && group.type === 'group') candidates.set(memberId, groupParticipant(group));
    }
  } else if (toolsOnly) {
    // Tool rooms hold only my own tools.
    for (const user of state.users.values()) {
      if (user.kind === 'tool' && (user.ownerId === state.meId || !user.ownerId)) {
        candidates.set(user.id, user);
      }
    }
    for (const memberId of room.memberIds || []) {
      if (candidates.has(memberId)) continue;
      const tool = getUser(memberId);
      if (tool && tool.kind === 'tool') candidates.set(memberId, tool);
    }
  } else {
    for (const user of state.users.values()) {
      if (user.kind === 'human') candidates.set(user.id, user);
    }
  }
  const checklist = memberChecklist([...candidates.values()], room.memberIds, { lockedIds });
  const nameInput = el('input', {
    type: 'text',
    value: room.name,
    maxlength: '60',
    placeholder: t('room.namePlaceholder'),
  });
  const topicInput = el('input', {
    type: 'text',
    value: room.topic || '',
    maxlength: '200',
    placeholder: t('room.topicPlaceholder'),
  });
  const memberCount = el('span', { class: 'member-count' });
  const refreshCount = () => {
    memberCount.textContent = t('room.membersSelected', { count: checklist.values().length });
  };
  checklist.node.addEventListener('change', refreshCount);
  refreshCount();
  const footer = el('div', { style: { display: 'flex', gap: '8px' } }, [
    el('button', { class: 'btn', text: t('common.cancel'), onclick: () => modal.close() }),
    el('button', {
      class: 'btn primary',
      text: t('common.save'),
      onclick: async () => {
        const memberIds = checklist.values();
        if (groupsOnly) {
          if (!memberIds.length) return toast(t('room.pickOneGroup'), 'warn');
        } else if (toolsOnly) {
          if (!memberIds.length) return toast(t('room.pickOneTool'), 'warn');
        } else if (memberIds.length < 2) {
          return toast(t('room.pickTwo'), 'warn');
        }
        try {
          const data = await api(`/api/rooms/${encodeURIComponent(roomId)}`, {
            method: 'PATCH',
            body: {
              name: nameInput.value.trim() || room.name,
              topic: topicInput.value.trim(),
              memberIds,
            },
          });
          state.rooms.set(data.room.id, data.room);
          modal.close();
          renderDrawer();
          renderHeader();
          renderRoomList();
          toast(t('room.updated'), 'success');
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }),
  ]);
  const modal = openModal({
    title: t('room.edit'),
    subtitle: `#${room.name}`,
    body: el('div', { class: 'form-grid' }, [
      el('div', { class: 'field full' }, [el('label', { text: t('room.name') }), nameInput]),
      el('div', { class: 'field full' }, [el('label', { text: t('room.topic') }), topicInput]),
      el('div', { class: 'field full' }, [
        el('div', { class: 'members-head' }, [
          el('label', { text: t('common.members') }),
          memberCount,
        ]),
        checklist.node,
        !isCreator ? el('div', { class: 'hint', text: t('room.editHint') }) : null,
      ]),
    ]),
    footer,
  });
  modal.dialog.classList.add('group-edit-modal');
}

async function deleteGroup(room) {
  const ok = await confirmDialog(t('room.deleteConfirm', { name: roomDisplayName(room) }), {
    title: t('room.delete'),
    confirmLabel: t('room.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/rooms/${encodeURIComponent(room.id)}`, { method: 'DELETE' });
    removeRoomLocally(room.id);
  } catch (error) {
    toast(error.message, 'error');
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
  for (const key of [...state.pendingAsk.keys()]) {
    if (key.startsWith(`${roomId}:`)) state.pendingAsk.delete(key);
  }
  for (const [key, delta] of [...state.deltas]) {
    if (delta.roomId === roomId) state.deltas.delete(key);
  }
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
    renderMessageList();
    renderHeader();
    renderComposer();
    updateTitle();
    updateJumpLatest();
  }
  renderRoomList();
  if (state.drawerRoomId === roomId) renderDrawer();
}

async function clearRoomHistory(room) {
  const ok = await confirmDialog(t('room.clearHistoryConfirm', { name: roomDisplayName(room) }), {
    title: t('room.clearHistory'),
    confirmLabel: t('room.clearHistory'),
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/rooms/${encodeURIComponent(room.id)}/messages`, { method: 'DELETE' });
    clearRoomHistoryLocally(room.id);
    toast(t('room.cleared'), 'success');
  } catch (error) {
    toast(error.message, 'error');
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
  state.agentFailure.delete(roomId);
  readMarkers.delete(roomId);
  for (const key of [...state.pendingAsk.keys()]) {
    if (key.startsWith(`${roomId}:`)) state.pendingAsk.delete(key);
  }
  for (const [key, delta] of [...state.deltas]) {
    if (delta.roomId === roomId) state.deltas.delete(key);
  }
  if (state.drawerRoomId === roomId) closeDrawer();
  if (wasActive) {
    state.activeRoomId = sortedRooms()[0]?.id || null;
    if (state.activeRoomId) void openRoom(state.activeRoomId, { load: true, forceScroll: true });
    else renderAll();
  } else {
    renderAll();
  }
}

function renderHeader() {
  if (!dom.chatHeader) return;
  const room = activeRoom();
  if (!room) {
    dom.chatHeader.replaceChildren(
      el('div', { class: 'chat-title-wrap' }, [
        el('button', { class: 'icon-btn mobile-menu', title: t('common.menu'), onclick: openSidebar }, [icon('menu', 20)]),
        el('div', { class: 'chat-title', text: 'AllChat' }),
      ]),
    );
    return;
  }

  const members = roomMembers(room);
  const humans = members.filter((u) => u.kind === 'human');
  const tools = members.filter((u) => u.kind === 'tool');
  const groups = roomGroups(room);
  const isSelfChat = room.type === 'dm' && (room.memberIds || []).length === 1;
  const typing = roomTyping(room.id);
  let liveLabel = '';
  let liveKind = '';
  for (const [userId, entry] of typing) {
    const user = getUser(userId);
    if (!user) continue;
    liveLabel = typingLabel(user, entry.kind);
    liveKind = entry.kind;
    break;
  }
  if (!liveLabel && runtime) {
    const busyUserId = humans.find((u) => runtime.isBusy(u.id))?.id;
    if (busyUserId) {
      liveLabel = typingLabel(getUser(busyUserId), 'agent');
      liveKind = 'agent';
    }
  }

  const sub = el('div', { class: 'chat-sub' }, [
    liveLabel
      ? el('span', { class: 'typing-live' }, [
          el('span', { text: liveLabel }),
          liveKind !== 'human'
            ? el('span', { class: 'dots' }, [el('span'), el('span'), el('span')])
            : null,
        ])
      : el('span', {
          text: isSelfChat
            ? t('room.selfTopic')
            : `${room.topic || t(room.type === 'dm' ? 'common.directMessage' : 'common.groupChat')} · ${
                groups.length
                  ? !humans.length && !tools.length
                    ? t('sidebar.summaryGroupsOnly', { groups: groups.length })
                    : t('sidebar.summaryGroups', {
                        humans: humans.length,
                        tools: tools.length,
                        groups: groups.length,
                      })
                  : tools.length && !humans.length
                    ? t('sidebar.summaryToolsOnly', { tools: tools.length })
                    : t('sidebar.summary', { humans: humans.length, tools: tools.length })
              }`,
        }),
    // Presence already shows on the avatars; only surface a dropped socket.
    state.connected
      ? null
      : el('span', { class: 'conn-pill warn', text: t('status.reconnectingShort') }),
  ]);

  dom.chatHeader.replaceChildren(
    el('button', { class: 'icon-btn mobile-menu', title: t('common.menu'), onclick: openSidebar }, [icon('menu', 20)]),
    roomAvatar(room, 38),
    el('div', { class: 'chat-title-wrap' }, [
      el('div', { style: { minWidth: '0' } }, [
        el('div', { class: 'chat-title', text: roomDisplayName(room) }),
        sub,
      ]),
    ]),
    iconBtn('more', {
      title: t('room.info'),
      onClick: () => openDrawer(room.id),
      size: 18,
      className: 'chat-config',
    }),
  );
}

function renderComposer() {
  if (!dom.composer) return;
  const room = activeRoom();
  const text = dom.composer.value;

  if (dom.replyBar) {
    const target = state.replyTo ? activeMessages().find((m) => m.id === state.replyTo) : null;
    if (target) {
      const author = getUser(target.authorId);
      dom.replyBar.hidden = false;
      dom.replyBar.replaceChildren(
        el('span', { text: t('chat.replyingTo') }),
        el('b', { text: author?.displayName || 'message' }),
        el('span', { class: 'reply-text', text: previewText(target.text, 80) }),
        iconBtn('close', {
          title: t('chat.cancelReply'),
          size: 14,
          onClick: () => {
            state.replyTo = null;
            renderComposer();
          },
        }),
      );
    } else {
      dom.replyBar.hidden = true;
      dom.replyBar.replaceChildren();
    }
  }

  if (dom.agentModeChip && runtime) {
    dom.agentModeChip.textContent = t(`agents.${runtime.mode}`);
    dom.agentModeChip.classList.toggle('off', runtime.mode === 'off');
    dom.agentModeChip.title = t('sidebar.agentMode');
  }

  if (dom.agentStopBtn) {
    dom.agentStopBtn.hidden = !ownAgentReplying(room);
  }

  renderTriage();
}

function ownAgentReplying(room) {
  if (!room || !state.meId) return false;
  const job = runtime?.currentJob?.(state.meId);
  if (job?.roomId === room.id) return true;
  if (state.pendingAsk.has(`${room.id}:${state.meId}`)) return true;
  return roomTyping(room.id).get(state.meId)?.kind === 'agent';
}

async function cancelAgentReply() {
  const room = activeRoom();
  if (!room) return;
  const btn = dom.agentStopBtn;
  if (btn) btn.disabled = true;
  try {
    const data = await api('/api/agent/cancel', {
      method: 'POST',
      body: { roomId: room.id },
    });
    if (data?.cancelled) {
      clearAgentPreview(state.meId, room.id);
      state.pendingAsk.delete(`${room.id}:${state.meId}`);
      setTyping(room.id, state.meId, 'agent', false);
      renderComposer();
      toast(t('agents.stopped'), 'info', 1800);
    }
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
    renderComposer();
  }
}

/**
 * The waiting zone: agents that are deciding whether an unaddressed group
 * message needs an answer. It is deliberately not part of the message history —
 * nothing is stored, and an agent that stays silent leaves no trace.
 */
function renderTriage() {
  if (!dom.triageBar) return;
  const room = activeRoom();
  const batch = room ? state.triage.get(room.id) : null;
  const chips = [];
  if (batch) {
    for (const [userId, entry] of batch.users) {
      const user = getUser(userId);
      if (!user) continue;
      chips.push(
        el(
          'span',
          {
            class: `triage-chip${entry.thinking ? ' thinking' : ''}`,
            title: t('triage.chipTitle', { name: user.displayName }),
          },
          [
            el('span', { class: 'triage-name', text: user.displayName }),
            el('span', { class: 'triage-state' }, [
              el('span', {
                text: t(entry.thinking ? 'triage.analyzing' : 'triage.waiting'),
              }),
              entry.thinking
                ? el('span', { class: 'triage-dots', 'aria-hidden': 'true' }, [
                    el('i'),
                    el('i'),
                    el('i'),
                  ])
                : el('span', { class: 'triage-pending', 'aria-hidden': 'true' }),
            ]),
          ],
        ),
      );
    }
  }
  if (!chips.length) {
    dom.triageBar.hidden = true;
    dom.triageBar.replaceChildren();
    return;
  }
  dom.triageBar.hidden = false;
  dom.triageBar.replaceChildren(
    el('span', { class: 'triage-label' }, [
      icon('sparkles', 13),
      el('span', { text: t('triage.title') }),
    ]),
    el('span', { class: 'triage-chips' }, chips),
  );
}

function renderDrawer() {
  if (!dom.drawer) return;
  if (!state.drawerRoomId) {
    dom.drawer.hidden = true;
    return;
  }
  const room = getRoom(state.drawerRoomId);
  if (!room) {
    state.drawerRoomId = null;
    dom.drawer.hidden = true;
    return;
  }
  const members = roomMembers(room);
  const humans = members.filter((u) => u.kind === 'human');
  const tools = members.filter((u) => u.kind === 'tool');
  const groups = roomGroups(room);

  const groupNode = (group) => {
    const canOpen = state.rooms.has(group.id);
    const open = () => {
      if (!canOpen) return;
      closeDrawer();
      void openRoom(group.id);
    };
    return el('div', { class: 'member-row' }, [
      roomAvatar(group, 34),
      el(
        'div',
        { class: `member-copy${canOpen ? ' member-copy-click' : ''}`, onclick: canOpen ? open : undefined },
        [
          el('div', { class: 'member-name' }, [
            el('span', { text: group.name }),
            el('span', { class: 'badge group', text: t('common.group') }),
          ]),
          el('div', {
            class: 'member-role',
            text: group.topic || t('room.groupConversation'),
          }),
        ],
      ),
    ]);
  };

  const memberNode = (user) => {
    const agentLine =
      user.kind === 'human' && user.agent?.enabled
        ? el('div', { class: 'member-agent' }, [
            el('span', { class: 'dot agent' }),
            el('span', {
              text:
                user.agent.trigger === 'off'
                  ? 'agent · manual only'
                  : 'agent · answers @mentions + triage',
            }),
          ])
        : null;
    const memberAvatar = avatarEl(user, { size: 34, showStatus: true, online: isOnline(user) });
    memberAvatar.style.cursor = 'pointer';
    memberAvatar.title = t('profile.view');
    memberAvatar.addEventListener('click', () => openProfile(user.id));
    return el('div', { class: 'member-row' }, [
      memberAvatar,
      el('div', { class: 'member-copy member-copy-click', onclick: () => openProfile(user.id) }, [
        el('div', { class: 'member-name' }, [
          el('span', { text: user.displayName }),
          user.kind === 'tool' ? el('span', { class: 'badge tool', text: t('common.tool') }) : null,
          user.id === state.meId ? el('span', { class: 'badge me', style: { background: '#e8e8e8', color: '#777' }, text: t('common.you') }) : null,
        ]),
        el('div', { class: 'member-role', text: user.role || user.description || '' }),
        agentLine,
      ]),
      user.kind === 'human' && user.id !== state.meId
        ? iconBtn('message', { title: `Direct message ${user.displayName}`, size: 15, onClick: () => openDm(user.id) })
        : null,
    ]);
  };

  dom.drawer.hidden = false;
  dom.drawer.replaceChildren(
    el('div', { class: 'drawer-head' }, [
      el('div', { class: 'drawer-title', text: t('room.info') }),
      iconBtn('close', { title: t('common.close'), onClick: closeDrawer }),
    ]),
    el('div', { class: 'drawer-body' }, [
      el('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', marginBottom: '12px' } }, [
        roomAvatar(room, 46),
        el('div', { style: { minWidth: '0' } }, [
          el('div', { style: { fontWeight: '650', fontSize: '15px' }, text: roomDisplayName(room) }),
          el('div', { style: { fontSize: '11.5px', color: '#999' }, text: room.type === 'dm' ? 'Direct message' : 'Group conversation' }),
        ]),
      ]),
      el('div', { class: 'drawer-label', text: t('room.topic') }),
      el('div', { class: 'topic-box', text: room.topic || 'No topic set.' }),
      el('div', { class: 'drawer-label', text: `Participants · ${members.length + groups.length}` }),
      ...humans.map(memberNode),
      ...tools.map(memberNode),
      ...groups.map(groupNode),
      room.type === 'group'
        ? el('button', {
            class: 'btn',
            style: { marginTop: '16px' },
            text: t('room.edit'),
            onclick: () => openEditGroup(room.id),
          })
        : null,
      el('button', {
        class: 'btn',
        style: { marginTop: room.type === 'group' ? '8px' : '16px' },
        text: t('room.clearHistory'),
        onclick: () => void clearRoomHistory(room),
      }),
      room.type === 'group' && room.createdBy === state.meId
        ? el('button', {
            class: 'btn danger',
            style: { marginTop: '8px' },
            text: t('room.delete'),
            onclick: () => void deleteGroup(room),
          })
        : null,
    ]),
  );
}

function recordAgentFailure(roomId, messageId, error, extra = {}) {
  state.agentFailure.set(roomId, {
    messageId,
    text: extra.postError || (error && error.message) || t('common.unknown'),
    at: Date.now(),
    ...extra,
  });
  renderMessageList();
  renderHeader();
  if (roomId !== state.activeRoomId) toast(t('agents.failedShort'), 'error', 6000);
}

function clearAgentFailure(roomId) {
  state.agentFailure.delete(roomId);
  renderMessageList();
  renderHeader();
}

async function retryAgentFailure(roomId) {
  const failure = state.agentFailure.get(roomId);
  if (!failure) return;
  state.agentFailure.delete(roomId);
  renderMessageList();
  renderHeader();
  try {
    await runtime.runManual({ userId: state.meId, roomId, messageId: failure.messageId });
  } catch (error) {
    state.agentFailure.set(roomId, { ...failure, text: error.message || failure.text, at: Date.now() });
    renderMessageList();
  }
}

/** Re-post an agent answer whose first delivery failed, without re-running it. */
async function postPendingReply(roomId) {
  const failure = state.agentFailure.get(roomId);
  if (!failure?.pending) return;
  try {
    const data = await postAgentMessage(roomId, failure.pending);
    state.agentFailure.delete(roomId);
    onIncomingMessage(data.message);
    renderMessageList();
    renderHeader();
  } catch (error) {
    failure.text = t('agents.postFailed', { error: error.message });
    failure.at = Date.now();
    renderMessageList();
  }
}

function buildAgentFailureRow(room, failure) {
  const pending = failure.pending;
  return el('div', { class: 'agent-failure' }, [
    el('div', { class: 'agent-failure-icon', text: '!' }),
    el('div', { class: 'agent-failure-body' }, [
      el('div', {
        class: 'agent-failure-title',
        text: pending ? t('agents.notPostedTitle') : t('agents.failureTitle'),
      }),
      el('div', { class: 'agent-failure-text', text: failure.text }),
      pending ? el('div', { class: 'agent-failure-reply', text: pending.text }) : null,
    ]),
    el('div', { class: 'agent-failure-actions' }, [
      pending
        ? el('button', {
            class: 'btn small primary',
            text: t('agents.postReply'),
            onclick: () => void postPendingReply(room.id),
          })
        : el('button', {
            class: 'btn small primary',
            text: t('agents.retry'),
            onclick: () => void retryAgentFailure(room.id),
          }),
      el('button', {
        class: 'icon-btn',
        title: t('common.close'),
        onclick: () => clearAgentFailure(room.id),
      }, [icon('close', 16)]),
    ]),
  ]);
}

const rendered = { roomId: null, ids: [], lastDay: null, transient: '', people: '' };
// Opening a room scrolls programmatically; ignore those scroll events so the
// unread marker is not advanced just by arriving.
let ignoreReadSyncUntil = 0;

/** Append message rows from `start`, inserting day dividers as needed. */
function appendMessageRows(fragment, messages, start, currentDay) {
  let day = currentDay;
  for (let i = start; i < messages.length; i += 1) {
    const message = messages[i];
    const messageDay = startOfDay(message.createdAt);
    if (messageDay !== day) {
      day = messageDay;
      fragment.append(el('div', { class: 'day-divider', text: fmtDay(message.createdAt) }));
    }
    if (message.kind === 'system') {
      fragment.append(el('div', { class: 'system-row' }, [el('span', { text: message.text })]));
    } else {
      fragment.append(buildMessageRow(message));
    }
  }
  return day;
}

/** Typing rows, the agent failure card and the empty state always sit at the end. */
function appendTransientRows(fragment, room, typing) {
  const isSelfChat = room.type === 'dm' && (room.memberIds || []).length === 1;
  const pendingUsers = new Set(
    [...state.pendingAsk.entries()]
      .filter(([key]) => key.startsWith(`${room.id}:`))
      .map(([, pending]) => pending.userId),
  );
  for (const [userId, entry] of typing) {
    const user = getUser(userId);
    if (!user) continue;
    if (entry.kind === 'human' && userId === state.meId) continue;
    // The pending ask card already shows the question and a thinking state.
    if (pendingUsers.has(userId)) continue;
    const delta = state.deltas.get(`${userId}:${room.id}`);
    fragment.append(buildLiveRow(user, entry, delta, { selfChat: isSelfChat }));
  }


  for (const [key, pending] of state.pendingAsk) {
    if (!key.startsWith(`${room.id}:`)) continue;
    const user = getUser(pending.userId);
    if (user) {
      const delta = state.deltas.get(`${pending.userId}:${room.id}`)?.text || '';
      fragment.append(buildPendingAskRow(user, pending.question, delta, { selfChat: isSelfChat }));
    }
  }

  const failure = state.agentFailure.get(room.id);
  if (failure) fragment.append(buildAgentFailureRow(room, failure));

  const messages = state.messages.get(room.id) || [];
  if (!messages.length && !typing.size) {
    fragment.append(
      el('div', { class: 'empty-room' }, [
        el('div', { class: 'big', text: '👋' }),
        el('h3', {
          text: isSelfChat
            ? t('room.welcomeSelf')
            : t('room.welcome', { name: room.type === 'dm' ? roomDisplayName(room) : `#${room.name}` }),
        }),
        el('p', { text: t(isSelfChat ? 'room.emptySelf' : room.type === 'dm' ? 'room.emptyDm' : 'room.emptyGroup') }),
      ]),
    );
  }
}

function renderMessageList({ forceScroll = false } = {}) {
  if (!dom.messageList) return;
  const room = activeRoom();
  if (!room) {
    rendered.roomId = null;
    dom.messageList.replaceChildren(
      el('div', { class: 'chat-empty', style: { minHeight: '55vh' } }, [
        el('div', { class: 'big', text: '💬' }),
        el('h3', { text: t('chat.pickConversation') }),
        el('p', { text: t('chat.pickHint') }),
      ]),
    );
    return;
  }

  const messages = state.messages.get(room.id);
  if (!messages) {
    rendered.roomId = null;
    dom.messageList.replaceChildren(
      el('div', { class: 'empty-room' }, [
        el('div', { class: 'typing-dots' }, [el('i'), el('i'), el('i')]),
        el('p', { text: t('chat.loading') }),
      ]),
    );
    return;
  }

  const typing = roomTyping(room.id);
  const pendingForRoom = [...state.pendingAsk.entries()]
    .filter(([key]) => key.startsWith(`${room.id}:`))
    .map(([key, pending]) => [key, pending.question]);
  const deltasForRoom = [...state.deltas.values()]
    .filter((delta) => delta.roomId === room.id)
    .map((delta) => [delta.userId, delta.text]);
  // Avatars and names live inside cached rows; rebuild them when a profile
  // changes (for example after uploading a photo) instead of waiting for a
  // room switch or a page reload.
  const peopleSignature = [...state.users.values()]
    .map((user) => `${user.id}:${user.displayName}:${user.avatar?.emoji || ''}:${user.avatar?.imageUrl || ''}`)
    .join('|');
  const transient = JSON.stringify([
    [...typing.entries()].map(([userId, entry]) => [userId, entry.kind]),
    state.agentFailure.get(room.id)?.text || '',
    pendingForRoom,
    deltasForRoom,
  ]);

  // Same room and messages only appended: insert the new rows instead of
  // rebuilding the list (rebuilding flashes and loses the scroll position).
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
    for (const node of dom.messageList.querySelectorAll('.typing-row, .agent-failure, .empty-room, .msg-row.pending')) {
      node.remove();
    }
    const fragment = document.createDocumentFragment();
    rendered.lastDay = appendMessageRows(fragment, messages, rendered.ids.length, rendered.lastDay);
    appendTransientRows(fragment, room, typing);
    if (fragment.childNodes.length) dom.messageList.append(fragment);
    rendered.ids = messages.map((message) => message.id);
    rendered.transient = transient;
    rendered.people = peopleSignature;
  } else {
    const fragment = document.createDocumentFragment();
    const lastDay = appendMessageRows(fragment, messages, 0, null);
    appendTransientRows(fragment, room, typing);
    dom.messageList.replaceChildren(fragment);
    rendered.roomId = room.id;
    rendered.ids = messages.map((message) => message.id);
    rendered.lastDay = lastDay;
    rendered.transient = transient;
    rendered.people = peopleSignature;
  }

  sizeReplyQuotes();
  placeUnreadDivider(room);
  updateJumpLatest();
  if (forceScroll) scrollToBottom();

  if (!observedRoomId || observedRoomId !== room.id) {
    observedRoomId = room.id;
  }
}

/** WeChat-style quoted original shown inside a human reply bubble. */
function buildReplyQuote(parent) {
  const author = getUser(parent.authorId);
  const group = parent.kind === 'group' ? resolveGroup(parent.authorId) : null;
  let who;
  if (group) who = group.name;
  else if (parent.kind === 'agent') who = author ? t('common.agentOf', { name: author.displayName }) : t('common.agent');
  else if (parent.kind === 'tool') who = author?.displayName || t('common.tool');
  else if (parent.authorId === state.meId) who = me()?.displayName || t('chat.selfLabel');
  else who = author?.displayName || t('common.someone');
  return el(
    'div',
    {
      class: 'reply-quote',
      role: 'button',
      tabindex: '0',
      title: t('chat.quoteJump'),
      onclick: () => jumpToMessage(parent.id),
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          jumpToMessage(parent.id);
        }
      },
    },
    [
      el('span', { class: 'reply-quote-who', text: `${who}:` }),
      el('span', { class: 'reply-quote-text', text: previewText(parent.text || '', 140) }),
    ],
  );
}

/**
 * Cap every quote to 70% of the maximum message-bubble width — not to the
 * current reply bubble. A short reply therefore does not force a tiny quote;
 * a long one still never makes the quote span the full message width.
 */
function sizeReplyQuotes() {
  if (!dom.messageList) return;
  const row = dom.messageList.querySelector('.msg-row');
  if (!row) return;
  const pane = row.clientWidth;
  if (pane <= 0) return;
  // Mirrors .msg-main: bubbles may use the full row width minus the avatar/gap.
  const maxBubble = Math.max(120, pane - 46);
  const width = Math.max(120, Math.floor(maxBubble * 0.7));
  for (const quote of dom.messageList.querySelectorAll('.reply-quote')) {
    quote.style.maxWidth = `${width}px`;
  }
}

function jumpToMessage(messageId) {
  const row = messageRowById(messageId);
  if (!row) {
    toast(t('chat.quoteMissing'), 'info');
    return;
  }
  row.scrollIntoView({ block: 'center', behavior: 'smooth' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1200);
}

function buildMessageRow(message) {
  const groupAuthor = message.kind === 'group' ? resolveGroup(message.authorId) : null;
  const author = groupAuthor
    ? groupParticipant(groupAuthor)
    : getUser(message.authorId) || {
        id: message.authorId,
        handle: 'unknown',
        displayName: 'Unknown',
        kind: 'human',
      };
  const room = getRoom(message.roomId);
  const selfChat = room?.type === 'dm' && (room.memberIds || []).length === 1;
  // In your own chat the agent is the other voice: show it on the left.
  const self = message.authorId === state.meId && !(selfChat && message.kind === 'agent');
  const isAgent = message.kind === 'agent';
  const isTool = message.kind === 'tool';
  const isGroup = message.kind === 'group';

  const row = el('div', {
    // In a self-chat the agent is "the other side", so it keeps the incoming
    // white bubble instead of the lavender agent tint used elsewhere.
    class: `msg-row${self ? ' self' : ''}${isAgent ? ' dev' : ''}${selfChat && isAgent ? ' selfchat-agent' : ''}`,
    dataset: { id: message.id },
  });

  const avatar = groupAuthor
    ? roomAvatar(groupAuthor, 36)
    : avatarEl(author, { size: 36, showStatus: false });
  if (groupAuthor) {
    // Same rule as the drawer: open the group room only when I belong to it.
    if (state.rooms.has(groupAuthor.id)) {
      avatar.style.cursor = 'pointer';
      avatar.addEventListener('click', () => openRoom(groupAuthor.id));
    }
    avatar.title = t('common.group');
  } else {
    avatar.style.cursor = 'pointer';
    avatar.title = `${author.displayName}${author.role ? ` · ${author.role}` : ''}`;
    avatar.addEventListener('click', () => openProfile(author.id));
  }
  row.append(el('div', { class: 'msg-avatar' }, [avatar]));

  const forwardedFrom = message.meta?.forwardedFrom;
  const forwardSource = forwardedFrom
    ? state.rooms.get(forwardedFrom.roomId) || state.groupDirectory.get(forwardedFrom.roomId)
    : null;
  // Only the final answer copy delivered to the parent shows the tag; copies
  // travelling downstream inside subgroups stay plain.
  const forwardedBadge = message.meta?.forwardedAnswer
    ? el('span', {
        class: 'badge forward',
        title: t('chat.forwardedFrom', { room: forwardSource?.name || t('common.group') }),
        text: t('chat.forwarded'),
      })
    : null;
  const meta = el('div', { class: 'msg-meta' }, [
    self ? null : el('span', { class: 'who', text: author.displayName }),
    !self && !isGroup && author.role ? roleChip(author.role) : null,
    isAgent ? el('span', { class: 'badge agent', title: message.meta?.agentName || t('chat.replyByAgent'), text: t('chat.viaAgent') }) : null,
    isTool ? el('span', { class: 'badge tool', text: t('common.tool') }) : null,
    isGroup ? el('span', { class: 'badge group', text: t('common.group') }) : null,
    forwardedBadge,
    el('span', { class: 'time', text: fmtTime(message.createdAt) }),
  ]);

  const question = isAgent && typeof message.meta?.question === 'string' ? message.meta.question.trim() : '';
  const answer = renderMarkdown(message.text, { users: [...state.users.values()], meId: state.meId });
  const quoted =
    (message.kind === 'human' || message.kind === 'agent' || message.kind === 'group') && message.parentId
      ? (state.messages.get(message.roomId) || []).find((item) => item.id === message.parentId)
      : null;
  const bubble = isTool
    ? buildToolBubble(message)
    : question
      ? buildAgentExchangeBubble(question, answer)
      : el('div', { class: 'bubble' }, [answer]);

  const actions = buildMessageActions(message, author);

  const body = el('div', { class: 'msg-body' }, [bubble, actions]);
  // The quoted original is attached *below* the reply box, like WeChat.
  const main = el('div', { class: 'msg-main' }, [
    meta,
    body,
    quoted ? buildReplyQuote(quoted) : null,
  ]);
  row.append(main);
  return row;
}

function buildAgentExchangeBubble(question, content) {
  return el('div', { class: 'bubble agent-exchange' }, [
    el('div', { class: 'agent-question' }, [
      el('div', { class: 'agent-question-text', text: question }),
    ]),
    el('div', { class: 'agent-answer' }, [content]),
  ]);
}

/** The card shown while `/agent` waits; it streams the partial answer. */
function buildPendingAskRow(user, question, deltaText = '', { selfChat = false } = {}) {
  const self = !selfChat;
  const row = el('div', {
    class: `msg-row${self ? ' self' : ''} dev pending${selfChat ? ' selfchat-agent' : ''}`,
  });
  row.append(el('div', { class: 'msg-avatar' }, [avatarEl(user, { size: 36 })]));
  const meta = el('div', { class: 'msg-meta' }, [
    self ? null : el('span', { class: 'who', text: user.displayName }),
    !self && user.role ? roleChip(user.role) : null,
    el('span', { class: 'badge agent', text: t('chat.viaAgent') }),
    el('span', { class: 'time', text: t('status.now') }),
  ]);
  const answer = deltaText
    ? el('div', { class: 'agent-answer-streaming' }, [
        renderMarkdown(deltaText, { users: [...state.users.values()], meId: state.meId }),
        el('span', { class: 'delta-cursor' }),
      ])
    : el('div', { class: 'agent-answer-pending' }, [
        el('span', { class: 'typing-dots' }, [el('i'), el('i'), el('i')]),
        el('span', { class: 'agent-thinking', text: t('chat.agentThinking') }),
      ]);
  const bubble = buildAgentExchangeBubble(question, answer);
  row.append(el('div', { class: 'msg-main' }, [meta, el('div', { class: 'msg-body' }, [bubble])]));
  return row;
}

function buildToolBubble(message) {
  const tool = message.meta?.tool || {};
  const failed = Number(tool.exitCode) !== 0;
  const head = el('div', { class: 'tool-head' }, [
    el('span', { class: 'prompt-sign', text: '$' }),
    el('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' }, text: tool.command || '(no command)' }),
    el('span', { class: `exit${failed ? ' fail' : ''}` }, [
      el('span', { text: `exit ${tool.exitCode ?? 0}` }),
      tool.durationMs !== undefined ? el('span', { text: `${tool.durationMs} ms` }) : null,
      tool.timedOut ? el('span', { text: t('tool.timeoutBadge') }) : null,
    ]),
  ]);
  const body = el('div', { class: 'tool-body' }, [
    renderMarkdown(message.text, { users: [...state.users.values()], meId: state.meId }),
  ]);
  return el('div', { class: 'bubble tool-bubble' }, [head, body]);
}

function buildMessageActions(message, author) {
  const actions = el('div', { class: 'msg-actions' });
  actions.append(
    iconBtn('reply', {
      title: t('chat.reply'),
      size: 15,
      className: 'reply-action',
      onClick: () => {
        state.replyTo = message.id;
        renderComposer();
        dom.composer.focus();
      },
    }),
  );
  actions.append(
    iconBtn('copy', {
      title: t('chat.copyText'),
      size: 15,
      onClick: async () => {
        const ok = await copyText(message.text);
        toast(ok ? t('common.copied') : t('status.copyFailed'), ok ? 'success' : 'error', 1500);
      },
    }),
  );
  // Ask *your* agent to answer a teammate's message. The relay runs the agent of
  // the signed-in user, so the action belongs on other people's messages; your
  // own messages already trigger your agent through the normal mention policy.
  const meUser = me();
  if (
    author.id !== state.meId &&
    author.kind === 'human' &&
    meUser?.kind === 'human' &&
    meUser.agent?.enabled
  ) {
    actions.append(
      iconBtn('sparkles', {
        title: t('chat.runMyAgent'),
        size: 15,
        onClick: () => runAgentForMessage(state.meId, message),
      }),
    );
  }
  actions.append(
    iconBtn('at', {
      title: `Mention @${author.handle}`,
      size: 14,
      onClick: () => {
        insertAtCursor(`@${author.handle} `);
        dom.composer.focus();
        updateMentionPop();
      },
    }),
  );
  return actions;
}

function buildLiveRow(user, entry, delta, { selfChat = false } = {}) {
  // Keep the streaming preview on the same side as the final reply: in your own
  // chat the agent is the incoming voice, so its typing row must be left too.
  const self = user.id === state.meId && !(selfChat && entry.kind !== 'human');
  const row = el('div', { class: `msg-row typing-row${self ? ' self' : ''}${entry.kind === 'agent' ? ' dev' : ''}` });
  const avatar = avatarEl(user, { size: 36 });
  row.append(el('div', { class: 'msg-avatar' }, [avatar]));

  const label = entry.kind === 'agent' ? t('common.agentOf', { name: user.displayName }) : user.displayName;

  const meta = el('div', { class: 'msg-meta' }, [
    el('span', { class: 'who', text: label }),
    entry.kind === 'agent' ? el('span', { class: 'badge agent', text: t('status.working') }) : null,
    entry.kind === 'tool' ? el('span', { class: 'badge tool', text: t('status.runningShort') }) : null,
    el('span', { class: 'time', text: t('status.now') }),
  ]);

  let bubble;
  if (delta?.text) {
    bubble = el('div', { class: 'bubble' }, [
      renderMarkdown(delta.text, { users: [...state.users.values()], meId: state.meId }),
      el('span', { class: 'delta-cursor' }),
    ]);
  } else {
    bubble = el('div', { class: 'bubble' }, [
      el('span', { class: 'typing-dots' }, [el('i'), el('i'), el('i')]),
      el('span', {
        style: { marginLeft: '7px', fontSize: '12px' },
        text: entry.kind === 'agent' ? 'thinking…' : entry.kind === 'tool' ? 'running command…' : 'typing…',
      }),
    ]);
  }
  row.append(el('div', { class: 'msg-main' }, [meta, el('div', { class: 'msg-body' }, [bubble])]));
  return row;
}

function updateTitle() {
  const total = [...state.unread.values()].reduce((sum, n) => sum + n, 0);
  document.title = `${total > 0 ? `(${total}) ` : ''}${t('app.title')}`;
}

// ---------------------------------------------------------------------------
// Rooms and messages
// ---------------------------------------------------------------------------

async function openRoom(roomId, { load = true, forceScroll = false } = {}) {
  const room = getRoom(roomId);
  if (!room) return;
  clearContactProfile();

  const previousRoomId = state.activeRoomId;
  if (previousRoomId && previousRoomId !== roomId && dom.messageScroll) {
    scrollMemory.set(previousRoomId, { top: dom.messageScroll.scrollTop });
  }
  const saved = scrollMemory.get(roomId);

  state.activeRoomId = roomId;
  ignoreReadSyncUntil = performance.now() + 500;
  // After the opening scroll settles, count only what is actually on screen.
  setTimeout(() => {
    if (state.activeRoomId !== roomId) return;
    ignoreReadSyncUntil = 0;
    syncReadProgress(room, atBottom());
  }, 550);
  observedRoomId = null;
  localStorage.setItem(LS_ROOM, roomId);
  state.replyTo = null;
  closeSidebar();
  renderRoomList();
  renderHeader();
  renderComposer();

  if (load && !state.messages.has(roomId)) {
    try {
      const data = await api(`/api/rooms/${encodeURIComponent(roomId)}/messages?limit=80`);
      state.messages.set(roomId, data.messages || []);
      state.hasMore.set(roomId, Boolean(data.hasMore));
    } catch (error) {
      toast(t('status.couldNotLoad', { error: error.message }), 'error');
      state.messages.set(roomId, []);
    }
  }

  const marker = readMarkers.get(roomId) || 0;
  const hasUnread = (state.messages.get(roomId) || []).some(
    (message) => message.createdAt > marker && message.authorId !== state.meId,
  );
  if (!forceScroll && hasUnread) {
    // Land on the "new messages" divider, the way Slack/Telegram/Discord do.
    renderMessageList();
    requestAnimationFrame(() => {
      const scrollEl = dom.messageScroll;
      const divider = document.getElementById('unread-divider');
      if (!scrollEl || !divider) return;
      const box = scrollEl.getBoundingClientRect();
      const rect = divider.getBoundingClientRect();
      scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + (rect.top - box.top) - 16);
      updateJumpLatest();
    });
  } else if (!forceScroll && saved) {
    // No unread: restore the exact offset the reader left.
    renderMessageList();
    requestAnimationFrame(() => {
      const scrollEl = dom.messageScroll;
      if (!scrollEl) return;
      scrollEl.scrollTop = Math.max(
        0,
        Math.min(saved.top, scrollEl.scrollHeight - scrollEl.clientHeight),
      );
      updateJumpLatest();
    });
  } else {
    state.unread.set(roomId, 0);
    state.unreadAgent.delete(roomId);
    readMarkers.set(roomId, Date.now());
    markRoomRead(roomId, { immediate: true });
    renderMessageList({});
    scrollToBottom();
  }

  updateJumpLatest();
  updateTitle();
  if (window.innerWidth <= 900) closeSidebar();
  if (!load) dom.composer.focus();
}

async function loadOlder() {
  const room = activeRoom();
  if (!room) return;
  if (!state.hasMore.get(room.id)) return;
  const messages = state.messages.get(room.id) || [];
  if (!messages.length) return;
  const before = messages[0].createdAt;
  try {
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}/messages?limit=60&before=${before}`);
    const merged = [...(data.messages || []), ...messages];
    state.messages.set(room.id, merged);
    state.hasMore.set(room.id, Boolean(data.hasMore));
    const scrollEl = dom.messageScroll;
    const heightBefore = scrollEl.scrollHeight;
    renderMessageList();
    requestAnimationFrame(() => {
      scrollEl.scrollTop = scrollEl.scrollHeight - heightBefore + 40;
    });
  } catch (error) {
    toast(t('status.couldNotLoadOlder', { error: error.message }), 'error');
  }
}

// `/agent <question>` posts the question and immediately runs your own agent on it.
function parseAgentCommand(text) {
  const match = /^\/agent(?:\s+([\s\S]*))?$/i.exec(text);
  return match ? { question: (match[1] || '').trim() } : null;
}

async function sendMessage() {
  const room = activeRoom();
  const user = me();
  const raw = dom.composer.value.trim();
  if (!room || !user || !raw) return;

  const command = parseAgentCommand(raw);
  if (command) {
    await askAgent(room, user, raw, command.question);
    return;
  }
  const text = raw;

  // Sending is a user gesture: a good moment to offer desktop notifications once.
  if (notify.usable() && notify.permission() === 'default') {
    void notify.maybeAskOnGesture();
  }

  try {
    const data = await api(`/api/rooms/${encodeURIComponent(room.id)}/messages`, {
      method: 'POST',
      body: {
        authorId: user.id,
        text,
        clientId: newClientId(),
        parentId: state.replyTo || undefined,
      },
    });
    onIncomingMessage(data.message);
    scrollToBottom();
    dom.composer.value = '';
    state.replyTo = null;
    autoGrowComposer();
    renderComposer();
    pendingForceScroll = true;
    scheduleRender({ messages: true, forceScroll: true });
    notifyTypingStop();
  } catch (error) {
    toast(t('status.messageFailed', { error: error.message }), 'error');
  }
}

/**
 * `/agent <question>`: speak the question straight to the owner's agent without
 * posting a chat message first. Nothing is dispatched, so other agents never see
 * (or answer) it; the answer arrives as one card holding the question and reply.
 */
async function askAgent(room, user, raw, question) {
  if (!question) {
    toast(t('chat.agentCommandEmpty'), 'warn');
    return;
  }
  if (!user.agent?.enabled) {
    toast(t('chat.agentCommandDisabled'), 'warn');
    return;
  }
  if (!runtime || runtime.isBusy(user.id)) {
    toast(t('agents.alreadyWorking'), 'warn');
    return;
  }

  const key = `${room.id}:${user.id}`;
  state.pendingAsk.set(key, { userId: user.id, question });
  dom.composer.value = '';
  state.replyTo = null;
  autoGrowComposer();
  renderComposer();
  pendingForceScroll = true;
  scheduleRender({ messages: true, forceScroll: true });

  try {
    await runtime.ask({ userId: user.id, roomId: room.id, text: question });
  } catch (error) {
    state.pendingAsk.delete(key);
    if (room.id === state.activeRoomId && !dom.composer.value.trim()) {
      dom.composer.value = raw;
      autoGrowComposer();
      renderComposer();
    }
    toast(t('agents.failed', { name: user.displayName, error: error.message }), 'error', 6000);
    if (room.id === state.activeRoomId) scheduleRender({ messages: true });
  }
}

// ---------------------------------------------------------------------------
// Composer / mentions
// ---------------------------------------------------------------------------

function autoGrowComposer() {
  if (!dom.composer) return;
  dom.composer.style.height = 'auto';
  dom.composer.style.height = `${Math.min(dom.composer.scrollHeight, 170)}px`;
}

function insertAtCursor(text) {
  const ta = dom.composer;
  const start = ta.selectionStart ?? ta.value.length;
  const end = ta.selectionEnd ?? ta.value.length;
  ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
  ta.selectionStart = ta.selectionEnd = start + text.length;
  autoGrowComposer();
  renderComposer();
}

function draftMentions() {
  const room = activeRoom();
  if (!room) return [];
  const text = dom.composer.value;
  const members = roomMembers(room);
  const byHandle = new Map(members.map((u) => [u.handle.toLowerCase(), u]));
  const found = [];
  const re = /(^|[\s([{,;:])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g;
  let match;
  while ((match = re.exec(text))) {
    const user = byHandle.get(match[2].toLowerCase());
    if (user && !found.includes(user)) found.push(user);
  }
  return found;
}

function onComposerInput() {
  autoGrowComposer();
  renderComposer();
  updateMentionPop();
  notifyTyping();
}

function onComposerKeyDown(event) {
  // While an IME is composing, Enter confirms the candidate (and arrows/Escape
  // navigate it); never send or pick a mention from that keydown.
  if (imeComposing || event.isComposing || event.keyCode === 229) return;
  // Safari can fire the confirming Enter just after compositionend.
  if (event.key === 'Enter' && performance.now() - compositionEndedAt < 80) return;
  if (state.mention.open) {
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
      chooseMention(state.mention.index);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      hideMentionPop();
      return;
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    void sendMessage();
  }
}

function mentionContext() {
  const ta = dom.composer;
  const before = ta.value.slice(0, ta.selectionStart ?? 0);
  const match = before.match(/(?:^|[\s([{,;:])@([a-zA-Z0-9_-]*)$/);
  if (!match) return null;
  const start = before.length - match[1].length - 1;
  return { start, end: ta.selectionStart, query: match[1] };
}

function updateMentionPop(forceOpen = false) {
  const room = activeRoom();
  if (!room || !dom.mentionPop) return hideMentionPop();
  const ctx = mentionContext();
  if (!ctx) return hideMentionPop();

  const query = ctx.query.toLowerCase();
  const candidates = [
    ...roomMembers(room).filter((u) => u.id !== state.meId),
    ...roomGroups(room).map(groupParticipant).filter((g) => g.handle),
  ];
  const rank = { human: 0, agent: 0, tool: 1, group: 2 };
  const items = candidates
    .filter((u) => {
      if (!query) return true;
      const handle = (u.handle || '').toLowerCase();
      const name = (u.displayName || '').toLowerCase();
      return handle.includes(query) || name.includes(query);
    })
    .sort((a, b) => {
      const ra = rank[a.kind] ?? 1;
      const rb = rank[b.kind] ?? 1;
      if (ra !== rb) return ra - rb;
      return (a.handle || '').localeCompare(b.handle || '');
    })
    .slice(0, 8);

  if (!items.length) {
    state.mention = { open: false, items: [], index: 0, start: ctx.start, end: ctx.end };
    dom.mentionPop.hidden = true;
    return;
  }

  const previousId = state.mention.items[state.mention.index]?.id;
  const keepIndex = items.findIndex((u) => u.id === previousId);
  state.mention = {
    open: true,
    items,
    index: forceOpen || keepIndex === -1 ? 0 : keepIndex,
    start: ctx.start,
    end: ctx.end,
  };

  dom.mentionPop.hidden = false;
  dom.mentionPop.replaceChildren(
    ...items.map((user, index) =>
      el(
        'div',
        {
          class: `mention-item${index === state.mention.index ? ' active' : ''}`,
          role: 'option',
          onmousedown: (event) => {
            event.preventDefault();
            chooseMention(index);
          },
        },
        [
          user.kind === 'group' ? roomAvatar(user, 26) : avatarEl(user, { size: 26 }),
          el('span', { class: 'mi-name', text: user.displayName }),
          el('span', { class: 'mi-handle', text: `@${user.handle}` }),
          el('span', {
            class: 'mi-role',
            text:
              user.role ||
              (user.kind === 'tool'
                ? t('common.tool')
                : user.kind === 'group'
                  ? t('common.group')
                  : ''),
          }),
        ],
      ),
    ),
  );
}

function moveMention(delta) {
  if (!state.mention.items.length) return;
  const count = state.mention.items.length;
  state.mention.index = (state.mention.index + delta + count) % count;
  for (const [index, node] of [...dom.mentionPop.children].entries()) {
    node.classList.toggle('active', index === state.mention.index);
  }
}

function chooseMention(index) {
  const user = state.mention.items[index];
  if (!user) return;
  const ta = dom.composer;
  const { start, end } = state.mention;
  const value = ta.value;
  ta.value = `${value.slice(0, start)}@${user.handle} ${value.slice(end)}`;
  const cursor = start + user.handle.length + 2;
  ta.selectionStart = ta.selectionEnd = cursor;
  hideMentionPop();
  autoGrowComposer();
  renderComposer();
  ta.focus();
}

function hideMentionPop() {
  state.mention.open = false;
  state.mention.items = [];
  if (dom.mentionPop) dom.mentionPop.hidden = true;
}

function notifyTyping() {
  if (!socket || !state.meId || !state.activeRoomId) return;
  const nowTs = Date.now();
  if (nowTs - lastTypingSent > 2200 && dom.composer.value.trim()) {
    socket.send({ type: 'typing', roomId: state.activeRoomId, userId: state.meId, state: 'start' });
    lastTypingSent = nowTs;
  }
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(() => {
    if (socket && state.activeRoomId) {
      socket.send({ type: 'typing', roomId: state.activeRoomId, userId: state.meId, state: 'stop' });
    }
  }, 2600);
}

function notifyTypingStop() {
  clearTimeout(typingStopTimer);
  if (socket && state.activeRoomId) {
    socket.send({ type: 'typing', roomId: state.activeRoomId, userId: state.meId, state: 'stop' });
  }
}

// ---------------------------------------------------------------------------
// Agent mode / identity
// ---------------------------------------------------------------------------

function openAgentMode() {
  const options = [
    { id: 'mine', title: t('agents.modeMine'), desc: t('agents.mineDesc') },
    { id: 'off', title: t('agents.modeOff'), desc: t('agents.offHint') },
  ];
  const list = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
  let selected = runtime.mode;
  const render = () => {
    list.replaceChildren(
      ...options.map((option) =>
        el(
          'div',
          {
            class: 'check-row',
            style: {
              border: selected === option.id ? '1px solid #9bd9b5' : '1px solid #eee',
              background: selected === option.id ? '#f4fdf7' : '#fff',
              alignItems: 'flex-start',
              padding: '10px 11px',
            },
            onclick: () => {
              selected = option.id;
              render();
            },
          },
          [
            el('input', { type: 'radio', checked: selected === option.id, name: 'agent-mode' }),
            el('div', { class: 'cr-main' }, [
              el('div', { class: 'cr-name', text: option.title }),
              el('div', { class: 'cr-role', style: { marginTop: '3px', lineHeight: '1.45' }, text: option.desc }),
            ]),
          ],
        ),
      ),
    );
  };
  render();
  const modal = openModal({
    title: t('sidebar.agentMode'),
    subtitle: t('agents.driven'),
    body: list,
    footer: el('div', { style: { display: 'flex', gap: '8px' } }, [
      el('button', {
        class: 'btn primary',
        text: t('common.apply'),
        onclick: () => {
          runtime.setMode(selected);
          renderComposer();
          renderHeader();
          toast(t('agents.modeChanged', { mode: t(`agents.${selected}`) }), 'success', 1800);
          modal.close();
        },
      }),
    ]),
  });
}

function openAccountMenu() {
  const me = getUser(state.meId);
  if (!me) return;
  const appMark = el('div', {
    class: 'app-mark',
    'aria-hidden': 'true',
    html: '<svg viewBox="0 0 32 32" width="20" height="20"><path d="M5 6h22a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H15l-7 5v-5H5a4 4 0 0 1-4-4V10a4 4 0 0 1 4-4z" fill="currentColor"/><circle cx="11" cy="15" r="2" fill="#fff"/><circle cx="19" cy="15" r="2" fill="#fff"/><circle cx="27" cy="15" r="2" fill="#fff"/></svg>',
  });
  const modal = openModal({
    title: t('settings.title'),
    subtitle: t('account.subtitle'),
    icon: appMark,
    body: el('div', {}, [
      el('div', { class: 'account-row' }, [
        el('div', { class: 'account-row-title', text: t('settings.language') }),
        (() => {
          const select = el(
            'select',
            {
              class: 'account-select',
              'aria-label': t('settings.language'),
              onchange: () => {
                setLocale(select.value);
                modal.close();
                openAccountMenu();
              },
            },
            LOCALES.map((item) => el('option', { value: item.code, text: item.label })),
          );
          select.value = localeInfo().code;
          return select;
        })(),
      ]),
      el('div', { class: 'account-row' }, [
        el('div', {}, [
          el('div', { class: 'account-row-title', text: t('notify.title') }),
          el('div', { class: 'account-row-state', text: notify.stateLabel() }),
          el('div', { class: 'account-row-diag', text: (() => {
            const d = notify.diagnostics();
            const bits = [
              `${t('notify.diagPermission')}: ${d.permission}`,
              `${t('notify.diagSecure')}: ${d.secure ? t('common.yes') : t('common.no')}`,
            ];
            if (d.lastShownAt) bits.push(`${t('notify.diagLast')}: ${fmtTime(d.lastShownAt)}`);
            else if (d.lastSkip) bits.push(`${t('notify.diagSkip')}: ${d.lastSkip}`);
            return bits.join(' · ');
          })() }),
        ]),
        el('div', { class: 'account-row-actions' }, [
          notify.usable()
            ? el('button', {
                class: 'btn small',
                text: notify.active() ? t('notify.disable') : t('notify.enable'),
                onclick: async (event) => {
                  event.stopPropagation();
                  if (notify.active()) {
                    notify.setEnabled(false);
                  } else {
                    const result = await notify.requestPermission();
                    notify.setEnabled(result === 'granted');
                  }
                  modal.close();
                  openAccountMenu();
                },
              })
            : el('span', { class: 'account-row-hint', text: t('notify.needHttps') }),
          // Isolates "app did not fire" from "the OS did not show it".
          notify.active()
            ? el('button', {
                class: 'btn small',
                text: t('notify.test'),
                onclick: (event) => {
                  event.stopPropagation();
                  const level = notify.test();
                  toast(level === 'shown' ? t('notify.testSent') : t('notify.testFailed'), level === 'shown' ? 'success' : 'error', 3000);
                },
              })
            : null,
        ]),
      ]),
      el('div', { class: 'inline-actions', style: { marginTop: '14px' } }, [
        el('button', {
          class: 'btn',
          text: t('account.signOut'),
          onclick: () => void signOut(),
        }),
      ]),
      el('div', { class: 'app-info' }, [
        el('span', { class: 'app-info-name', text: 'AllChat' }),
        el('span', { class: 'app-info-sub', text: t('brand.subtitle') }),
        el('span', { class: 'app-info-meta', text: `v${state.settings?.version || '—'}` }),
      ]),
    ]),
    footer: null,
  });
}

async function signOut() {
  try {
    await api('/api/auth/logout', { method: 'POST' });
  } catch {
    /* the cookie may already be gone */
  }
  location.replace('/login.html');
}

// ---------------------------------------------------------------------------
// Agent actions
// ---------------------------------------------------------------------------

async function runAgentForMessage(userId, message) {
  const user = getUser(userId);
  if (!user?.agent?.enabled) return;
  if (runtime.isBusy(userId)) {
    toast(t('agents.alreadyWorking'), 'warn');
    return;
  }
  if (message.roomId === state.activeRoomId) {
    pendingForceScroll = true;
    scrollToBottom();
  }
  try {
    await runtime.runManual({ userId, roomId: message.roomId, messageId: message.id });
  } catch (error) {
    clearAgentPreview(userId, message.roomId);
    if (error instanceof ApiError && error.status === 409) {
      toast(t('agents.alreadyWorking'), 'warn');
    } else {
      recordAgentFailure(message.roomId, message.id, error);
    }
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
  if (changed && roomId === state.activeRoomId) renderMessageList();
}

// ---------------------------------------------------------------------------
// Drawer
// ---------------------------------------------------------------------------

function openDrawer(roomId) {
  state.drawerRoomId = roomId;
  renderDrawer();
}

function closeDrawer() {
  state.drawerRoomId = null;
  if (dom.drawer) dom.drawer.hidden = true;
}

function openSidebar() {
  document.getElementById('app').classList.add('sidebar-open');
  dom.sidebarScrim.hidden = false;
}

function closeSidebar() {
  document.getElementById('app').classList.remove('sidebar-open');
  dom.sidebarScrim.hidden = true;
}

// ---------------------------------------------------------------------------
// Modals: new room, add members, team, user/tool editor
// ---------------------------------------------------------------------------

function memberChecklist(users, selectedIds, { include, lockedIds } = {}) {
  const box = el('div', { class: 'member-checks' });
  const locked = lockedIds instanceof Set ? lockedIds : new Set(lockedIds || []);
  const candidates = users.filter((u) => (include ? include(u) : true));
  if (!candidates.length) box.append(el('div', { class: 'empty-state', text: t('room.nobodyLeft') }));
  for (const user of candidates) {
    const isLocked = locked.has(user.id);
    const checkbox = el('input', {
      type: 'checkbox',
      value: user.id,
      checked: selectedIds.includes(user.id),
      disabled: isLocked,
    });
    const isGroup = user.kind === 'group';
    const roleText = isGroup
      ? user.topic || t('room.groupConversation')
      : user.role && user.role !== 'Tool'
        ? user.role
        : user.description || '';
    box.append(
      el(
        'label',
        {
          class: `check-row${isLocked ? ' locked' : ''}`,
          title: isLocked ? t('room.memberLocked') : undefined,
        },
        [
          checkbox,
          isGroup ? roomAvatar(user, 30) : avatarEl(user, { size: 30 }),
          el('div', { class: 'cr-main' }, [
            el('div', { class: 'cr-name', text: user.displayName || user.name }),
            el('div', {
              class: 'cr-role',
              text: isGroup
                ? roleText
                : [roleText, `@${user.handle}`].filter(Boolean).join(' · '),
            }),
          ]),
          isGroup
            ? el('span', { class: 'badge group', text: t('common.group') })
            : user.kind === 'tool'
              ? el('span', { class: 'badge tool', text: t('common.tool') })
              : null,
        ],
      ),
    );
  }
  return {
    node: box,
    values: () => [...box.querySelectorAll('input[type="checkbox"]:checked')].map((i) => i.value),
  };
}

function openNewRoom() {
  const nameInput = el('input', { type: 'text', placeholder: t('room.namePlaceholder'), maxlength: '60' });
  const topicInput = el('input', { type: 'text', placeholder: t('room.topicPlaceholder'), maxlength: '200' });
  const kindSelect = el('select', {}, [
    el('option', { value: 'people', text: t('room.kindPeople') }),
    el('option', { value: 'tools', text: t('room.kindTools') }),
    el('option', { value: 'groups', text: t('room.kindGroups') }),
  ]);
  const checklistHost = el('div', {});
  const hint = el('div', { class: 'hint' });
  let checklist = null;
  const buildChecklist = () => {
    const mode = kindSelect.value;
    const all = [...state.users.values()];
    const candidates =
      mode === 'groups'
        ? myGroupParticipants()
        : mode === 'tools'
          ? all.filter((u) => u.kind === 'tool' && (u.ownerId === state.meId || !u.ownerId))
          : all.filter((u) => u.kind === 'human');
    const selected = mode === 'people' && state.meId ? [state.meId] : [];
    checklist = memberChecklist(candidates, selected);
    checklistHost.replaceChildren(checklist.node);
    hint.textContent =
      mode === 'groups'
        ? t('room.groupsOnlyHint')
        : mode === 'tools'
          ? t('room.toolsOnlyHint')
          : t('room.creatorHint');
  };
  kindSelect.addEventListener('change', buildChecklist);
  buildChecklist();

  const footer = el('div', { style: { display: 'flex', gap: '8px' } }, [
    el('button', { class: 'btn', text: t('common.cancel'), onclick: () => modal.close() }),
    el('button', {
      class: 'btn primary',
      text: t('room.create'),
      onclick: async () => {
        const memberIds = checklist.values();
        if (kindSelect.value === 'groups') {
          if (!memberIds.length) return toast(t('room.pickOneGroup'), 'warn');
        } else if (kindSelect.value === 'tools') {
          if (!memberIds.length) return toast(t('room.pickOneTool'), 'warn');
        } else if (memberIds.length < 2) {
          return toast(t('room.pickTwo'), 'warn');
        }
        try {
          const data = await api('/api/rooms', {
            method: 'POST',
            body: {
              type: 'group',
              name: nameInput.value.trim() || 'new-room',
              topic: topicInput.value.trim(),
              memberIds,
              createdBy: state.meId,
            },
          });
          state.rooms.set(data.room.id, data.room);
          modal.close();
          await openRoom(data.room.id, { load: true, forceScroll: true });
          toast(t('room.created', { name: roomDisplayName(data.room) }), 'success');
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }),
  ]);

  const modal = openModal({
    title: t('sidebar.newConversation'),
    subtitle: t('room.newSubtitle'),
    body: el('div', { class: 'form-grid' }, [
      el('div', { class: 'field full' }, [el('label', { text: t('room.name') }), nameInput]),
      el('div', { class: 'field full' }, [el('label', { text: t('room.topic') }), topicInput]),
      el('div', { class: 'field full' }, [
        el('label', { text: t('room.kind') }),
        kindSelect,
        el('div', { class: 'hint', text: t('room.kindHint') }),
      ]),
      el('div', { class: 'field full' }, [
        el('label', { text: t('common.members') }),
        checklistHost,
        hint,
      ]),
    ]),
    footer,
  });
}

async function openDm(userId) {
  if (!me()) return;
  const self = userId === state.meId;
  const existing = [...state.rooms.values()].find((room) => {
    if (room.type !== 'dm') return false;
    if (self) return room.memberIds.length === 1 && room.memberIds[0] === state.meId;
    return room.memberIds.includes(state.meId) && room.memberIds.includes(userId);
  });
  if (existing) {
    closeDrawer();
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
    closeDrawer();
    await openRoom(data.room.id, { load: true, forceScroll: true });
  } catch (error) {
    toast(error.message, 'error');
  }
}

const TOOL_TEMPLATES = {
  python: [
    '#!/usr/bin/env python3',
    '"""My AllChat tool."""',
    'import os',
    '',
    'command = (os.environ.get("ALLCHAT_COMMAND") or "").strip()',
    'if not command or command.lower() in ("help", "help?"):',
    '    print("Usage: `@my_tool <text>` — describe what this tool does.")',
    'else:',
    '    print(f"**My tool** got: `{command}`")',
    '',
  ].join('\n'),
  bash: [
    '#!/usr/bin/env bash',
    'set -eu',
    'command="${ALLCHAT_COMMAND:-}"',
    'if [ -z "$command" ] || [ "$command" = "help" ]; then',
    "  echo 'Usage: `@my_tool <text>` — describe what this tool does.'",
    'else',
    "  printf '**My tool** got: `%s`\\n' \"$command\"",
    'fi',
    '',
  ].join('\n'),
};

function toolTemplateFor(language) {
  return TOOL_TEMPLATES[language] || TOOL_TEMPLATES.python;
}

function openCreateParticipant(kind, { parentModal = null, onCreated = null } = {}) {
  const isTool = kind === 'tool';
  const handleInput = el('input', { type: 'text', placeholder: isTool ? 'redis' : 'alice', maxlength: '32' });
  const nameInput = el('input', { type: 'text', placeholder: isTool ? 'Redis' : 'Alice Chen', maxlength: '80' });
  const roleInput = el('input', { type: 'text', value: isTool ? 'Tool' : 'Team member', maxlength: '80' });
  const descInput = el('input', { type: 'text', placeholder: t('profile.descriptionPlaceholder'), maxlength: '400' });
  const emojiInput = el('input', { class: 'emoji-input', type: 'text', value: isTool ? '🧰' : '🙂', maxlength: '4' });
  const commandInput = el('input', { type: 'text', placeholder: t('tool.commandPlaceholder'), maxlength: '500' });
  const cwdInput = el('input', { type: 'text', placeholder: t('tool.cwdPlaceholder') });
  const timeoutInput = el('input', {
    type: 'number',
    min: '1000',
    max: '120000',
    step: '1000',
    value: '20000',
  });
  const languageSelect = el('select', {}, [
    el('option', { value: 'python', text: t('tool.languagePython') }),
    el('option', { value: 'bash', text: t('tool.languageBash') }),
  ]);
  const codeInput = el('textarea', {
    class: 'code-input',
    rows: '9',
    spellcheck: 'false',
    placeholder: t('tool.codePlaceholder'),
  });
  const templateBtn = el('button', {
    class: 'btn small',
    type: 'button',
    text: t('tool.insertTemplate'),
  });
  const modeSelect = el('select', {}, [
    el('option', { value: 'code', text: t('tool.modeCode') }),
    el('option', { value: 'command', text: t('tool.modeCommand') }),
  ]);
  const modeField = isTool
    ? el('div', { class: 'field' }, [el('label', { text: t('tool.mode') }), modeSelect])
    : null;
  const timeoutField = isTool
    ? el('div', { class: 'field' }, [el('label', { text: t('tool.timeout') }), timeoutInput])
    : null;
  const codeLanguageField = isTool
    ? el('div', { class: 'field full' }, [
        el('label', { text: t('tool.language') }),
        el('div', { class: 'inline-actions' }, [languageSelect, templateBtn]),
      ])
    : null;
  const codeField = isTool
    ? el('div', { class: 'field full' }, [
        el('label', { text: t('tool.code') }),
        codeInput,
        el('div', { class: 'hint', text: t('tool.codeHint') }),
      ])
    : null;
  const commandField = isTool
    ? el('div', { class: 'field full' }, [
        el('label', { text: t('tool.command') }),
        commandInput,
        el('div', { class: 'hint' }, [
          el('span', { text: t('tool.commandHint') }),
          ' ',
          el('a', {
            href: '/tools.html',
            target: '_blank',
            rel: 'noopener',
            text: t('tool.guide'),
          }),
        ]),
      ])
    : null;
  const cwdField = isTool
    ? el('div', { class: 'field full' }, [
        el('label', { text: t('common.workingDirectory') }),
        cwdInput,
      ])
    : null;
  const syncCreateMode = () => {
    if (!isTool) return;
    const codeMode = modeSelect.value === 'code';
    codeLanguageField.hidden = !codeMode;
    codeField.hidden = !codeMode;
    commandField.hidden = codeMode;
  };
  if (isTool) {
    codeInput.value = toolTemplateFor('python');
    templateBtn.addEventListener('click', () => {
      codeInput.value = toolTemplateFor(languageSelect.value);
    });
    languageSelect.addEventListener('change', () => {
      const known = Object.values(TOOL_TEMPLATES);
      if (!codeInput.value.trim() || known.includes(codeInput.value)) {
        codeInput.value = toolTemplateFor(languageSelect.value);
      }
    });
    modeSelect.addEventListener('change', () => {
      if (modeSelect.value === 'code' && !codeInput.value.trim()) {
        codeInput.value = toolTemplateFor(languageSelect.value);
      }
      syncCreateMode();
    });
    syncCreateMode();
  }
  const modal = openModal({
    title: isTool ? t('tool.createTitle') : 'Add a person',
    subtitle: isTool ? t('tool.createSubtitle') : 'People can attach an OpenCode agent after creation.',
    body: el('div', { class: 'form-grid' }, [
      el('div', { class: 'field' }, [el('label', { text: t('profile.handle') }), handleInput]),
      el('div', { class: 'field' }, [el('label', { text: t('profile.displayName') }), nameInput]),
      el('div', { class: 'field' }, [el('label', { text: t('profile.role') }), roleInput]),
      el('div', { class: 'field' }, [el('label', { text: t('profile.avatar') }), el('div', { class: 'avatar-editor' }, [emojiInput])]),
      el('div', { class: 'field full' }, [el('label', { text: t('profile.description') }), descInput]),
      modeField,
      timeoutField,
      codeLanguageField,
      codeField,
      commandField,
      cwdField,
    ]),
    footer: el('div', { style: { display: 'flex', gap: '8px' } }, [
      el('button', { class: 'btn', text: t('common.cancel'), onclick: () => modal.close() }),
      el('button', {
        class: 'btn primary',
        text: t('common.create'),
        onclick: async () => {
          try {
            const body = {
              kind,
              handle: handleInput.value.trim(),
              displayName: nameInput.value.trim(),
              role: roleInput.value.trim(),
              description: descInput.value.trim(),
              avatar: { emoji: emojiInput.value || (isTool ? '🧰' : '🙂'), color: isTool ? '#4f4f4f' : '#7c5cff' },
            };
            if (isTool) {
              const toolBody = {
                mode: modeSelect.value,
                cwd: cwdInput.value.trim(),
                timeoutMs: Number(timeoutInput.value) || 20000,
                description: descInput.value.trim(),
              };
              if (modeSelect.value === 'code') {
                toolBody.language = languageSelect.value;
                toolBody.code = codeInput.value;
              } else {
                toolBody.command = commandInput.value.trim();
              }
              body.tool = toolBody;
            }
            const data = await api('/api/users', { method: 'POST', body });
            state.users.set(data.user.id, data.user);
            modal.close();
            parentModal?.close();
            if (onCreated) onCreated();
            else {
              setSidebarTab('contacts');
              renderContacts();
            }
            toast(t('profile.savedToast', { name: data.user.displayName }), 'success');
          } catch (error) {
            toast(error.message, 'error');
          }
        },
      }),
    ]),
  });
}

const AVATAR_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

function isAllowedAvatarUrl(value) {
  const text = String(value || '').trim();
  if (!text) return true;
  if (text.startsWith('/api/avatars/')) return true;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Upload raw image bytes (the relay validates magic bytes and the 2 MB cap). */
async function uploadAvatarImage(file) {
  let response;
  try {
    response = await fetch('/api/avatars', {
      method: 'POST',
      headers: { 'Content-Type': file.type },
      body: file,
    });
  } catch (error) {
    throw new ApiError(`Network error: ${error.message}`, 0);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(
      data?.error?.message || `Upload failed (${response.status})`,
      response.status,
      data,
    );
  }
  return data;
}

/**
 * Editable participant card. Handles both humans (with agent config) and tools
 * (with command + test runner).
 */
function openProfile(userId) {
  const user = getUser(userId);
  if (!user) return;
  if (user.id === state.meId || user.kind === 'tool') {
    openUserEditor(user.id);
    return;
  }
  const modal = openModal({
    title: `${user.displayName} · @${user.handle}`,
    subtitle: user.role || t('common.memberFallback'),
    body: el('div', { class: 'profile-view' }, [
      el('div', { class: 'profile-view-head' }, [
        avatarEl(user, { size: 56 }),
        el('div', {}, [
          el('div', { class: 'profile-view-name', text: user.displayName }),
          user.role ? el('div', { class: 'profile-view-role', text: user.role }) : null,
        ]),
      ]),
      user.description ? el('p', { class: 'profile-view-desc', text: user.description }) : null,
    ]),
    footer: el('button', { class: 'btn', text: t('common.close'), onclick: () => modal.close() }),
  });
}

function openUserEditor(userId, { onSaved } = {}) {
  const user = getUser(userId);
  if (!user) return;
  const isTool = user.kind === 'tool';
  const isSelf = user.id === state.meId;
  const form = el('div', { class: 'form-grid' });

  const nameInput = el('input', { type: 'text', value: user.displayName, maxlength: '80' });
  const roleInput = el('input', { type: 'text', value: user.role || '', maxlength: '80' });
  const descInput = el('input', { type: 'text', value: user.description || '', maxlength: '400' });
  const fallbackEmoji = isTool ? '🧰' : '🙂';
  const emojiInput = el('input', {
    class: 'emoji-input',
    type: 'text',
    value: user.avatar?.emoji || fallbackEmoji,
    maxlength: '4',
    'aria-label': t('profile.avatarEmoji'),
    title: t('profile.avatarEmoji'),
  });
  const avatarPreview = el('div', { class: 'profile-avatar-preview' });
  const avatarUrlInput = el('input', {
    type: 'url',
    placeholder: t('profile.avatarUrlPlaceholder'),
    value: typeof user.avatar?.imageUrl === 'string' ? user.avatar.imageUrl : '',
    maxlength: '1200',
  });
  const avatarFileInput = el('input', {
    type: 'file',
    accept: 'image/png,image/jpeg,image/webp,image/gif',
    hidden: true,
  });
  const uploadAvatarBtn = el('button', {
    class: 'btn small',
    type: 'button',
    text: t('profile.avatarUpload'),
    onclick: () => avatarFileInput.click(),
  });
  const removeAvatarBtn = el('button', {
    class: 'btn small',
    type: 'button',
    text: t('profile.avatarRemove'),
  });

  let avatarImage = typeof user.avatar?.imageUrl === 'string' ? user.avatar.imageUrl : '';
  let pendingAvatar = null;
  let previewBlob = null;

  const renderAvatarPreview = () => {
    avatarPreview.replaceChildren(
      avatarEl(
        {
          kind: user.kind,
          displayName: user.displayName,
          handle: user.handle,
          avatar: {
            ...(user.avatar || {}),
            emoji: emojiInput.value || fallbackEmoji,
            imageUrl: previewBlob || avatarImage,
          },
        },
        { size: 64 },
      ),
    );
    emojiInput.classList.toggle('is-empty', !emojiInput.value.trim());
    removeAvatarBtn.hidden = !(previewBlob || avatarImage);
  };

  avatarFileInput.addEventListener('change', () => {
    const file = avatarFileInput.files?.[0];
    if (!file) return;
    if (!AVATAR_IMAGE_TYPES.has(file.type)) {
      toast(t('profile.avatarType'), 'error');
      avatarFileInput.value = '';
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      toast(t('profile.avatarTooLarge'), 'error');
      avatarFileInput.value = '';
      return;
    }
    if (previewBlob) URL.revokeObjectURL(previewBlob);
    pendingAvatar = file;
    previewBlob = URL.createObjectURL(file);
    avatarImage = '';
    avatarUrlInput.value = '';
    renderAvatarPreview();
  });

  avatarUrlInput.addEventListener('input', () => {
    const value = avatarUrlInput.value.trim();
    if (value) {
      pendingAvatar = null;
      avatarFileInput.value = '';
      if (previewBlob) {
        URL.revokeObjectURL(previewBlob);
        previewBlob = null;
      }
    }
    avatarImage = value;
    renderAvatarPreview();
  });

  removeAvatarBtn.addEventListener('click', () => {
    pendingAvatar = null;
    avatarFileInput.value = '';
    avatarUrlInput.value = '';
    if (previewBlob) {
      URL.revokeObjectURL(previewBlob);
      previewBlob = null;
    }
    avatarImage = '';
    renderAvatarPreview();
  });

  emojiInput.addEventListener('input', renderAvatarPreview);
  renderAvatarPreview();

  const avatarField = el('div', { class: 'field full avatar-field' }, [
    el('label', { text: t('profile.avatar') }),
    el('div', { class: 'avatar-picker-main' }, [
      el('div', { class: 'inline-actions' }, [
        uploadAvatarBtn,
        removeAvatarBtn,
        avatarFileInput,
      ]),
      avatarUrlInput,
      el('div', { class: 'hint', text: t('profile.avatarHint') }),
      el('div', { class: 'avatar-fallback' }, [
        el('span', { class: 'avatar-fallback-label', text: t('profile.avatarEmoji') }),
        emojiInput,
      ]),
    ]),
  ]);

  form.append(
    avatarField,
    el('div', { class: 'field' }, [el('label', { text: t('profile.displayName') }), nameInput]),
    el('div', { class: 'field' }, [el('label', { text: t('profile.role') }), roleInput]),
    el('div', { class: 'field full' }, [el('label', { text: t('profile.description') }), descInput]),
  );

  let passwordInput = null;
  if (isSelf && !isTool) {
    passwordInput = el('input', { type: 'password', autocomplete: 'new-password', minlength: '8' });
    form.append(
      el('div', { class: 'field full' }, [
        el('label', { text: t('profile.passwordLabel') }),
        passwordInput,
        el('div', { class: 'hint', text: t('profile.passwordHint') }),
      ]),
    );
  }

  let agentControls = null;
  let toolControls = null;
  let testRunner = null;

  if (!isTool) {
    const enabled = el('input', { type: 'checkbox', checked: Boolean(user.agent?.enabled) });
    const trigger = el('select', {}, [
      el('option', { value: 'mention', text: t('agent.triggerMention') }),
      el('option', { value: 'off', text: t('agent.triggerOff') }),
    ]);
    // `all` was removed; older profiles fall back to mention + triage.
    trigger.value = user.agent?.trigger === 'off' ? 'off' : 'mention';
    const url = el('input', { type: 'url', placeholder: 'http://127.0.0.1:49374', value: user.agent?.url || '' });
    const username = el('input', { type: 'text', placeholder: 'opencode', value: user.agent?.username || 'opencode' });
    const password = el('input', {
      type: 'password',
      placeholder: user.agent?.hasPassword ? t('agent.passwordUnchanged') : t('agent.passwordOptional'),
    });
    const directory = el('input', { type: 'text', placeholder: t('agent.directoryPlaceholder'), value: user.agent?.directory || '' });
    const model = el('select', {}, [el('option', { value: '', text: t('agent.modelDefault') })]);
    const agentID = el('select', {}, [el('option', { value: '', text: t('agent.agentDefault') })]);
    const connStatus = el('div', { class: 'status-line' });

    if (user.agent?.model) {
      const modelValue = `${user.agent.model.providerID}/${user.agent.model.modelID}`;
      model.append(el('option', { value: modelValue, text: modelValue }));
      model.value = modelValue;
    }
    if (user.agent?.agentID) {
      agentID.append(el('option', { value: user.agent.agentID, text: user.agent.agentID }));
      agentID.value = user.agent.agentID;
    }

    const detectBtn = el('button', {
      class: 'btn small',
      text: t('agent.detect'),
      onclick: async () => {
        connStatus.className = 'status-line';
        connStatus.textContent = t('agent.detecting');
        try {
          const data = await api('/api/opencode/detect', { method: 'POST', body: {} });
          if (!data.url) {
            connStatus.className = 'status-line err';
            connStatus.textContent = t('agent.detectNone');
            return;
          }
          url.value = data.url;
          username.value = data.username || 'opencode';
          if (data.password) password.value = data.password;
          connStatus.className = `status-line ${data.reachable ? 'ok' : 'err'}`;
          connStatus.textContent = data.reachable
            ? `Found ${data.url} · OpenCode ${data.info?.version || ''} (${data.source})`
            : `Found ${data.url} but could not authenticate.`;
        } catch (error) {
          connStatus.className = 'status-line err';
          connStatus.textContent = error.message;
        }
      },
    });

    const testBtn = el('button', {
      class: 'btn small',
      text: t('agent.test'),
      onclick: async () => {
        connStatus.className = 'status-line';
        connStatus.textContent = t('agent.connecting');
        try {
          const data = await api(`/api/opencode/capabilities?userId=${encodeURIComponent(user.id)}`);
          connStatus.className = 'status-line ok';
          connStatus.textContent = t('agent.connected', { models: data.models.length, agents: data.agents.length, version: data.info?.version || '?' });
          populateModels(model, data.models);
          populateAgents(agentID, data.agents);
        } catch (error) {
          connStatus.className = 'status-line err';
          connStatus.textContent = error.message;
        }
      },
    });

    agentControls = el('div', {}, [
      el('div', { class: 'section-title' }, [
        el('span', { text: t('agent.section') }),
        el('span', { class: 'section-hint', text: t('agent.api') }),
      ]),
      el('div', { class: 'form-grid' }, [
        el('div', { class: 'field check full' }, [enabled, el('span', { text: t('agent.enable') })]),
        el('div', { class: 'field' }, [
          el('label', { text: t('agent.trigger') }),
          trigger,
          el('div', { class: 'hint', text: t('agent.triggerHint') }),
        ]),
        el('div', { class: 'field' }, [
          el('label', { text: t('common.workingDirectory') }),
          directory,
          el('div', { class: 'hint', text: t('agent.directoryHint') }),
        ]),
        el('div', { class: 'field full' }, [
          el('label', { text: t('agent.url') }),
          url,
          el('div', { class: 'inline-actions' }, [detectBtn, testBtn]),
        ]),
        el('div', { class: 'field' }, [el('label', { text: t('agent.username') }), username]),
        el('div', { class: 'field' }, [el('label', { text: t('agent.password') }), password]),
        el('div', { class: 'field' }, [
          el('label', { text: t('agent.model') }),
          model,
          el('div', { class: 'hint', text: t('agent.modelHint') }),
        ]),
        el('div', { class: 'field' }, [el('label', { text: t('common.agent') }), agentID]),
      ]),
      connStatus,
    ]);

    // Populate capabilities from the saved profile in the background.
    (async () => {
      if (!user.agent?.url) return;
      try {
        const data = await api(`/api/opencode/capabilities?userId=${encodeURIComponent(user.id)}`);
        populateModels(model, data.models);
        populateAgents(agentID, data.agents);
        connStatus.className = 'status-line ok';
        connStatus.textContent = t('agent.connected', { models: data.models.length, agents: data.agents.length, version: data.info?.version || '?' });
      } catch (error) {
        connStatus.className = 'status-line err';
        connStatus.textContent = error.message;
      }
    })();

    form.append(agentControls);

    form._collectAgent = () => ({
      enabled: enabled.checked,
      trigger: trigger.value,
      url: url.value.trim(),
      username: username.value.trim() || 'opencode',
      password: password.value || undefined,
      directory: directory.value.trim(),
      model: model.value || null,
      agentID: agentID.value || null,
    });
  } else {
    const command = el('textarea', { rows: '3', spellcheck: 'false' });
    command.value = user.tool?.command || '';
    const cwd = el('input', { type: 'text', value: user.tool?.cwd || '' });
    const timeout = el('input', { type: 'number', min: '1000', max: '120000', step: '1000', value: user.tool?.timeoutMs || 20000 });
    const modeSelect = el('select', {}, [
      el('option', { value: 'code', text: t('tool.modeCode') }),
      el('option', { value: 'command', text: t('tool.modeCommand') }),
    ]);
    modeSelect.value = user.tool?.mode || (user.tool?.code ? 'code' : 'command');
    const languageSelect = el('select', {}, [
      el('option', { value: 'python', text: t('tool.languagePython') }),
      el('option', { value: 'bash', text: t('tool.languageBash') }),
    ]);
    languageSelect.value = user.tool?.language === 'bash' ? 'bash' : 'python';
    const codeInput = el('textarea', {
      class: 'code-input',
      rows: '9',
      spellcheck: 'false',
      placeholder: t('tool.codePlaceholder'),
    });
    codeInput.value = user.tool?.code || '';
    const templateBtn = el('button', {
      class: 'btn small',
      type: 'button',
      text: t('tool.insertTemplate'),
      onclick: async () => {
        if (codeInput.value.trim()) {
          const ok = await confirmDialog(t('tool.replaceCodeConfirm'), {
            title: t('tool.insertTemplate'),
            confirmLabel: t('tool.insertTemplate'),
          });
          if (!ok) return;
        }
        codeInput.value = toolTemplateFor(languageSelect.value);
      },
    });
    languageSelect.addEventListener('change', () => {
      const known = Object.values(TOOL_TEMPLATES);
      if (!codeInput.value.trim() || known.includes(codeInput.value)) {
        codeInput.value = toolTemplateFor(languageSelect.value);
      }
    });
    const modeField = el('div', { class: 'field' }, [el('label', { text: t('tool.mode') }), modeSelect]);
    const timeoutField = el('div', { class: 'field' }, [el('label', { text: t('tool.timeout') }), timeout]);
    const codeLanguageField = el('div', { class: 'field full' }, [
      el('label', { text: t('tool.language') }),
      el('div', { class: 'inline-actions' }, [languageSelect, templateBtn]),
    ]);
    const codeField = el('div', { class: 'field full' }, [
      el('label', { text: t('tool.code') }),
      codeInput,
      el('div', { class: 'hint', text: t('tool.codeHint') }),
    ]);
    const commandField = el('div', { class: 'field full' }, [
      el('label', { text: t('tool.command') }),
      command,
      el('div', { class: 'hint' }, [
        el('span', { text: t('tool.commandHint') }),
        ' ',
        el('a', {
          href: '/tools.html',
          target: '_blank',
          rel: 'noopener',
          text: t('tool.guide'),
        }),
      ]),
    ]);
    const syncEditMode = () => {
      const codeMode = modeSelect.value === 'code';
      codeLanguageField.hidden = !codeMode;
      codeField.hidden = !codeMode;
      commandField.hidden = codeMode;
    };
    modeSelect.addEventListener('change', () => {
      if (modeSelect.value === 'code' && !codeInput.value.trim()) {
        codeInput.value = toolTemplateFor(languageSelect.value);
      }
      syncEditMode();
    });
    syncEditMode();
    const testInput = el('input', { type: 'text', placeholder: t('tool.testPlaceholder'), value: 'help' });
    const testOut = el('pre', { class: 'tooltest-out', style: { display: 'none' } });

    const runTest = el('button', {
      class: 'btn small',
      text: t('tool.runTest'),
      onclick: async () => {
        testOut.style.display = 'block';
        testOut.textContent = t('tool.running');
        try {
          // Persist the current fields first so the test uses exactly what is on screen.
          const saved = await api(`/api/users/${encodeURIComponent(user.id)}`, {
            method: 'PATCH',
            body: { tool: form._collectTool() },
          });
          state.users.set(saved.user.id, saved.user);
          const data = await api(`/api/tools/${encodeURIComponent(user.id)}/test`, {
            method: 'POST',
            body: { text: testInput.value },
          });
          testOut.classList.toggle('fail', data.result.exitCode !== 0);
          testOut.textContent = `${data.output}\n\n${t('tool.exit', { code: data.result.exitCode, ms: data.result.durationMs })}`;
        } catch (error) {
          testOut.classList.add('fail');
          testOut.textContent = error.message;
        }
      },
    });

    toolControls = el('div', {}, [
      el('div', { class: 'section-title' }, [
        el('span', { text: t('tool.section') }),
        el('span', { class: 'section-hint', text: t('tool.runsOnRelay') }),
      ]),
      el('div', { class: 'form-grid' }, [
        modeField,
        timeoutField,
        codeLanguageField,
        codeField,
        commandField,
        el('div', { class: 'field full' }, [el('label', { text: t('common.workingDirectory') }), cwd]),
      ]),
      testRunner = el('div', {}, [
        el('div', { class: 'section-title', text: t('tool.runner') }),
        el('div', { class: 'inline-actions' }, [testInput, runTest]),
        testOut,
      ]),
    ]);
    form.append(toolControls);

    form._collectTool = () => {
      const toolMode = modeSelect.value;
      const payload = {
        mode: toolMode,
        cwd: cwd.value.trim(),
        timeoutMs: Number(timeout.value) || 20000,
        description: descInput.value.trim(),
      };
      if (toolMode === 'code') {
        payload.language = languageSelect.value;
        payload.code = codeInput.value;
      } else {
        payload.command = command.value.trim();
      }
      return payload;
    };
  }

  const canDelete = isSelf;
  const footer = el('div', { style: { display: 'flex', gap: '8px', width: '100%' } }, [
    canDelete
      ? el('button', {
          class: 'btn danger',
          text: t('profile.deleteMine'),
          onclick: async () => {
            const ok = await confirmDialog(t('profile.removeConfirm', { name: user.displayName }), {
              title: t('profile.removeTitle'),
              confirmLabel: t('common.remove'),
              danger: true,
            });
            if (!ok) return;
            try {
              await api(`/api/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
              state.users.delete(user.id);
              modal.close();
              renderAll();
              toast(t('profile.removed'), 'success');
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        })
      : el('span'),
    el('div', { style: { flex: '1' } }),
    el('button', { class: 'btn', text: t('common.cancel'), onclick: () => modal.close() }),
    el('button', {
      class: 'btn primary',
      text: t('profile.saveProfile'),
      onclick: async () => {
        try {
          let imageUrl = (avatarImage || '').trim();
          if (pendingAvatar) {
            imageUrl = (await uploadAvatarImage(pendingAvatar)).url;
          }
          if (!isAllowedAvatarUrl(imageUrl)) {
            toast(t('profile.avatarInvalid'), 'error');
            return;
          }
          const body = {
            displayName: nameInput.value.trim(),
            role: roleInput.value.trim(),
            description: descInput.value.trim(),
            avatar: {
              emoji: emojiInput.value || fallbackEmoji,
              imageUrl,
            },
          };
          if (isTool) body.tool = form._collectTool();
          else body.agent = form._collectAgent();
          if (passwordInput?.value) body.password = passwordInput.value;
          const data = await api(`/api/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body });
          state.users.set(data.user.id, data.user);
          modal.close();
          renderAll();
          toast(t('profile.saved'), 'success');
          onSaved?.();
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }),
  ]);

  const modal = openModal({
    title: `${user.displayName} · @${user.handle}`,
    subtitle: isTool ? t('profile.toolHint') : t('profile.humanHint'),
    icon: avatarPreview,
    wide: true,
    body: form,
    footer,
    onClose: () => {
      if (previewBlob) URL.revokeObjectURL(previewBlob);
    },
  });
  modal.dialog.classList.add('profile-modal');
  if (isTool) modal.dialog.classList.add('tool-modal');
}

function populateModels(select, models) {
  const current = select.value;
  const sorted = [...models].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  select.replaceChildren(el('option', { value: '', text: t('agent.modelDefault') }));
  for (const model of sorted) {
    select.append(el('option', { value: model.id, text: `${model.name} · ${model.id}` }));
  }
  if (current) {
    if (![...select.options].some((o) => o.value === current)) {
      select.append(el('option', { value: current, text: current }));
    }
    select.value = current;
  }
}

function populateAgents(select, agents) {
  const current = select.value;
  select.replaceChildren(el('option', { value: '', text: t('agent.agentDefault') }));
  for (const agent of agents) {
    select.append(el('option', { value: agent.id, text: `${agent.name} · ${agent.mode}` }));
  }
  if (current) {
    if (![...select.options].some((o) => o.value === current)) {
      select.append(el('option', { value: current, text: current }));
    }
    select.value = current;
  }
}

// ---------------------------------------------------------------------------
// Scroll pagination + start
// ---------------------------------------------------------------------------

const messageScroller = document.getElementById('message-scroll');
document.getElementById('message-scroll')?.addEventListener('scroll', debounce(() => {
  const scrollEl = dom.messageScroll;
  if (!scrollEl) return;
  const room = activeRoom();
  const nearBottom = atBottom();
  if (room) {
    scrollMemory.set(room.id, { top: scrollEl.scrollTop });
    syncReadProgress(room, nearBottom);
  }
  if (scrollEl.scrollTop < 40) void loadOlder();
}, 60));


boot();

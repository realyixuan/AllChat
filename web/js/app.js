import { api, ApiError, openSocket } from './api.js';
import { AgentRuntime } from './agent.js';
import { renderMarkdown } from './markdown.js';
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
  isNearBottom,
  openModal,
  previewText,
  startOfDay,
  toast,
} from './ui.js';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const LS_ME = 'allchat.me';
const LS_ROOM = 'allchat.room';

const state = {
  meId: localStorage.getItem(LS_ME) || null,
  activeRoomId: localStorage.getItem(LS_ROOM) || null,
  sidebarTab: localStorage.getItem('allchat.sidebarTab') === 'contacts' ? 'contacts' : 'chats',
  users: new Map(),
  rooms: new Map(),
  messages: new Map(),
  hasMore: new Map(),
  unread: new Map(),
  online: new Set(),
  typing: new Map(), // roomId -> Map(userId -> { kind, at })
  deltas: new Map(), // `${userId}:${roomId}` -> { userId, roomId, messageId, text, at }
  search: '',
  replyTo: null,
  drawerRoomId: null,
  connected: false,
  booted: false,
  mention: { open: false, items: [], index: 0, start: 0, end: 0 },
};

const dom = {};
let socket = null;
let runtime = null;
let renderQueued = false;
let pendingForceScroll = false;
let typingStopTimer = null;
let lastTypingSent = 0;
let observedRoomId = null;

const GROUP_COLORS = ['#07c160', '#2f80ed', '#f2994a', '#9b51e0', '#eb5757', '#00a3a3', '#7c5cff'];
const SWATCHES = ['#07c160', '#2f80ed', '#f2994a', '#9b51e0', '#eb5757', '#00a3a3', '#7c5cff', '#4f4f4f', '#d63b2f', '#27ae60'];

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
  return state.online.has(user.id) || user.status === 'online';
}

function roomMembers(room) {
  if (!room) return [];
  return room.memberIds.map(getUser).filter(Boolean);
}

function roomHumans(room) {
  return roomMembers(room).filter((u) => u.kind === 'human');
}

function lastMessage(room) {
  return room?.lastMessage || state.messages.get(room?.id)?.at(-1) || null;
}

function sortedRooms() {
  const needle = state.search.trim().toLowerCase();
  const rooms = [...state.rooms.values()].filter((room) => {
    if (!needle) return true;
    if (room.name.toLowerCase().includes(needle)) return true;
    if ((room.topic || '').toLowerCase().includes(needle)) return true;
    return roomMembers(room).some(
      (u) =>
        u.handle.toLowerCase().includes(needle) ||
        u.displayName.toLowerCase().includes(needle) ||
        (u.role || '').toLowerCase().includes(needle),
    );
  });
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

function hashColor(value) {
  let hash = 0;
  for (const char of String(value)) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return GROUP_COLORS[Math.abs(hash) % GROUP_COLORS.length];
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
    return avatarEl(other || { displayName: room.name, avatar: { emoji: '💬', color: '#888' } }, {
      size,
      showStatus: Boolean(other),
      online: isOnline(other),
    });
  }
  return avatarEl(
    {
      kind: 'human',
      displayName: room.name,
      avatar: { emoji: '👥', color: hashColor(room.name) },
    },
    { size },
  );
}

function typingLabel(user, kind) {
  if (!user) return 'Someone';
  if (kind === 'tool') return `${user.displayName} is running`;
  if (kind === 'agent') return `${user.displayName}’s agent is working`;
  return `${user.displayName} is typing`;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function bindDom() {
  dom.sidebar = document.getElementById('sidebar');
  dom.sidebarScrim = document.getElementById('sidebar-scrim');
  dom.roomList = document.getElementById('room-list');
  dom.roomSearch = document.getElementById('room-search');
  dom.sidebarTabs = document.getElementById('sidebar-tabs');
  dom.contactsPane = document.getElementById('contacts-pane');
  dom.contactList = document.getElementById('contact-list');
  dom.addPersonBtn = document.getElementById('add-person-btn');
  dom.addToolBtn = document.getElementById('add-tool-btn');
  dom.meBar = document.getElementById('me-bar');
  dom.chatHeader = document.getElementById('chat-header');
  dom.messageScroll = document.getElementById('message-scroll');
  dom.messageList = document.getElementById('message-list');
  dom.composer = document.getElementById('composer');
  dom.composerBox = document.getElementById('composer-box');
  dom.sendBtn = document.getElementById('send-btn');
  dom.toHint = document.getElementById('to-hint');
  dom.replyBar = document.getElementById('reply-bar');
  dom.mentionPop = document.getElementById('mention-pop');
  dom.mentionBtn = document.getElementById('mention-btn');
  dom.agentModeChip = document.getElementById('agent-mode-chip');
  dom.newRoomBtn = document.getElementById('new-room-btn');
  dom.drawer = document.getElementById('drawer');
  dom.live = document.getElementById('live-region');

  dom.roomSearch.addEventListener('input', () => {
    state.search = dom.roomSearch.value;
    if (state.sidebarTab === 'contacts') renderContacts();
    else renderRoomList();
  });

  dom.newRoomBtn.addEventListener('click', openNewRoom);
  dom.addPersonBtn?.addEventListener('click', () =>
    openCreateParticipant('human', { onCreated: () => { setSidebarTab('contacts'); renderContacts(); } }),
  );
  dom.addToolBtn?.addEventListener('click', () =>
    openCreateParticipant('tool', { onCreated: () => { setSidebarTab('contacts'); renderContacts(); } }),
  );
  dom.sendBtn.addEventListener('click', sendMessage);
  dom.mentionBtn.addEventListener('click', () => {
    insertAtCursor('@');
    updateMentionPop(true);
    dom.composer.focus();
  });
  dom.agentModeChip.addEventListener('click', openAgentMode);
  dom.meBar.addEventListener('click', openIdentitySwitcher);
  dom.meBar.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') openIdentitySwitcher();
  });

  dom.composer.addEventListener('input', onComposerInput);
  dom.composer.addEventListener('keydown', onComposerKeyDown);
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
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      dom.roomSearch.focus();
    }
  });

  window.addEventListener('resize', () => {
    autoGrowComposer();
    if (state.mention.open) updateMentionPop();
  });
}

async function boot() {
  bindDom();
  try {
    const query = state.meId ? `?userId=${encodeURIComponent(state.meId)}` : '';
    const data = await api(`/api/bootstrap${query}`);
    for (const user of data.users) state.users.set(user.id, user);
    for (const room of data.rooms) state.rooms.set(room.id, room);
    state.online = new Set(data.online || []);
    state.meId = data.me?.id || data.users.find((u) => u.kind === 'human')?.id || null;
    if (state.meId) localStorage.setItem(LS_ME, state.meId);

    if (!state.activeRoomId || !state.rooms.has(state.activeRoomId)) {
      state.activeRoomId = sortedRooms()[0]?.id || null;
    }

    runtime = new AgentRuntime({
      getMe: me,
      onResult: (payload) => void postAgentResult(payload),
      onError: (error, job) => {
        const user = getUser(job?.userId);
        if (job) clearAgentPreview(job.userId, job.roomId);
        toast(`${user ? `${user.displayName}’s agent` : 'Agent'} failed: ${error.message}`, 'error', 7000);
        console.error('Agent error', error);
      },
      onStateChange: () => {
        renderHeader();
        renderRoomList();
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
        state.unread.set(state.activeRoomId, 0);
        renderRoomList();
        updateTitle();
      }
    });

    state.booted = true;
    renderAll();
    setSidebarTab(state.sidebarTab);
    if (state.activeRoomId) {
      await openRoom(state.activeRoomId, { load: true, forceScroll: true });
    }
    autoGrowComposer();
    setInterval(tickEphemeral, 1500);
  } catch (error) {
    console.error(error);
    document.body.innerHTML = '';
    const box = el('div', { class: 'chat-empty', style: { height: '100dvh' } }, [
      el('div', { class: 'big', text: '🛠️' }),
      el('h3', { text: 'AllChat could not start' }),
      el('p', { text: error.message || 'Unknown error' }),
      el('button', { class: 'btn primary', text: 'Retry', onclick: () => location.reload() }),
    ]);
    document.body.append(box);
  }
}

// ---------------------------------------------------------------------------
// Socket events
// ---------------------------------------------------------------------------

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
      break;
    case 'message':
      onIncomingMessage(event.message);
      break;
    case 'room':
      state.rooms.set(event.room.id, event.room);
      renderRoomList();
      if (event.room.id === state.activeRoomId) {
        renderHeader();
        renderDrawer();
      }
      break;
    case 'user':
      state.users.set(event.user.id, event.user);
      if (event.user.id === state.meId) {
        renderMeBar();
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
    case 'agent:delta':
      if (event.text) {
        state.deltas.set(`${event.userId}:${event.roomId}`, {
          userId: event.userId,
          roomId: event.roomId,
          messageId: event.messageId,
          text: event.text,
          at: Date.now(),
        });
        scheduleRender({ messages: event.roomId === state.activeRoomId });
        if (event.roomId !== state.activeRoomId) renderRoomList();
      }
      break;
    case 'agent:typing':
      setTyping(event.roomId, event.userId, event.kind || 'agent', event.state === 'start');
      break;
    case 'typing':
      setTyping(event.roomId, event.userId, 'human', event.state === 'start');
      break;
    case 'toast':
      toast(event.message, event.level || 'info');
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
  if (changed) {
    renderRoomList();
    renderHeader();
    if (state.activeRoomId) renderMessageList();
  }
}

function onIncomingMessage(message) {
  const room = getRoom(message.roomId);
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
  if (!active || document.hidden) {
    const count = (state.unread.get(message.roomId) || 0) + 1;
    state.unread.set(message.roomId, count);
  }
  if (active) {
    renderMessageList();
    renderComposer();
  }
  renderRoomList();
  renderHeader();
  updateTitle();
  announce(message);
}

function announce(message) {
  if (!dom.live) return;
  const author = getUser(message.authorId);
  const text = previewText(message.text, 120);
  dom.live.textContent = `${author?.displayName || 'Someone'}${message.kind === 'agent' ? ' (agent)' : ''}: ${text}`;
}

async function postAgentResult({ job, result }) {
  const user = getUser(job.userId);
  if (!user || !getRoom(job.roomId)) return;
  try {
    const data = await api(`/api/rooms/${encodeURIComponent(job.roomId)}/messages`, {
      method: 'POST',
      body: {
        authorId: job.userId,
        text: result.text,
        parentId: job.messageId,
        clientId: `agent_${job.jobId || newClientId()}`,
        meta: {
          viaAgent: true,
          agentName: `${user.displayName}’s agent`,
          model: result.model || null,
        },
      },
    });
    onIncomingMessage(data.message);
    if (job.roomId === state.activeRoomId) {
      pendingForceScroll = true;
      scheduleRender({ messages: true });
    }
    if (result.partial) toast('Agent timed out — posted a partial answer.', 'warn');
  } catch (error) {
    toast(`Could not post agent reply: ${error.message}`, 'error');
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderAll() {
  if (!state.booted) return;
  renderRoomList();
  renderHeader();
  renderMeBar();
  renderComposer();
  renderDrawer();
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
    fragment.append(el('div', { class: 'empty-state', text: state.search ? 'No conversations match.' : 'No conversations yet.' }));
  }
  for (const room of rooms) {
    const active = room.id === state.activeRoomId;
    const last = lastMessage(room);
    const unread = state.unread.get(room.id) || 0;
    const item = el('div', {
      class: `room-item${active ? ' active' : ''}`,
      role: 'button',
      tabindex: '0',
      title: room.topic || room.name,
      onclick: () => openRoom(room.id),
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          openRoom(room.id);
        }
      },
    });

    item.append(roomAvatar(room, 42));

    const badges = el('div', { class: 'room-badges' });
    if (hasWorking(room.id)) badges.append(el('span', { class: 'working-dot', title: 'An agent is working' }));
    if (unread > 0) badges.append(el('span', { class: 'unread-pill', text: unread > 99 ? '99+' : String(unread) }));

    let who = '';
    if (last) {
      const author = getUser(last.authorId);
      if (author) {
        if (last.kind === 'tool') who = author.displayName;
        else if (last.kind === 'agent') who = `${author.displayName}’s agent`;
        else if (author.id === state.meId) who = 'You';
        else who = author.displayName;
      }
    }

    const preview = el('div', { class: 'room-preview' }, [
      who ? el('span', { class: `preview-who${last?.kind === 'agent' ? ' preview-agent' : ''}`, text: `${who}:` }) : null,
      el('span', { class: 'preview-text', style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' }, text: last ? previewText(last.text, 70) : 'No messages yet' }),
      badges,
    ]);

    const top = el('div', { class: 'room-top' }, [
      el('span', { class: 'room-name', text: room.name }),
      el('span', { class: 'room-time', text: fmtRelative(last?.createdAt || room.updatedAt || room.createdAt) }),
    ]);

    item.append(el('div', { class: 'room-main' }, [top, preview]));
    fragment.append(item);
  }
  dom.roomList.replaceChildren(fragment);
  renderSidebarTabs();
}

function renderSidebarTabs() {
  if (!dom.sidebarTabs) return;
  const unread = [...state.unread.values()].reduce((sum, n) => sum + n, 0);
  const makeTab = (id, iconName, label, badge) => {
    const active = state.sidebarTab === id;
    const button = el(
      'button',
      {
        class: `sidebar-tab${active ? ' active' : ''}`,
        type: 'button',
        role: 'tab',
        'aria-selected': active ? 'true' : 'false',
        onclick: () => setSidebarTab(id),
      },
      [
        icon(iconName, 19),
        el('span', { text: label }),
        badge ? el('span', { class: 'tab-badge', text: badge > 99 ? '99+' : String(badge) }) : null,
      ],
    );
    return button;
  };
  dom.sidebarTabs.replaceChildren(
    makeTab('chats', 'message', 'Chats', unread),
    makeTab('contacts', 'users', 'Contacts', 0),
  );
}

function setSidebarTab(tab) {
  const next = tab === 'contacts' ? 'contacts' : 'chats';
  if (next !== state.sidebarTab) {
    state.search = '';
    if (dom.roomSearch) dom.roomSearch.value = '';
  }
  state.sidebarTab = next;
  localStorage.setItem('allchat.sidebarTab', state.sidebarTab);
  syncSidebarView();
}

function syncSidebarView() {
  const contacts = state.sidebarTab === 'contacts';
  if (dom.roomList) dom.roomList.hidden = contacts;
  if (dom.contactsPane) dom.contactsPane.hidden = !contacts;
  if (dom.roomSearch) {
    dom.roomSearch.placeholder = contacts ? 'Search contacts' : 'Search conversations';
    dom.roomSearch.setAttribute('aria-label', contacts ? 'Search contacts' : 'Search conversations');
  }
  renderSidebarTabs();
  if (contacts) renderContacts();
}

function showContacts() {
  setSidebarTab('contacts');
  if (window.innerWidth <= 900) openSidebar();
}

function renderContacts() {
  if (!dom.contactList) return;
  const q = state.search.trim().toLowerCase();
  const matches = (u) =>
    !q ||
    u.displayName.toLowerCase().includes(q) ||
    u.handle.toLowerCase().includes(q) ||
    (u.role || '').toLowerCase().includes(q) ||
    (u.description || '').toLowerCase().includes(q);
  const all = [...state.users.values()].filter(matches);
  const humans = all.filter((u) => u.kind === 'human');
  const tools = all.filter((u) => u.kind === 'tool');

  const children = [];
  const section = (label, users) => {
    if (!users.length) return;
    children.push(el('div', { class: 'contact-section-title', text: `${label} · ${users.length}` }));
    for (const user of users) children.push(contactRow(user));
  };
  section('People', humans);
  section('Tools', tools);

  if (!children.length) {
    children.push(
      el('div', { class: 'empty-state', text: q ? 'No participants match.' : 'No participants yet. Add a person or tool.' }),
    );
  }
  dom.contactList.replaceChildren(...children);
}

function contactRow(user) {
  const isTool = user.kind === 'tool';
  const row = el(
    'div',
    {
      class: 'contact-item',
      role: 'button',
      tabindex: '0',
      title: `${user.displayName} · @${user.handle}`,
      onclick: () => {
        if (window.innerWidth <= 900) closeSidebar();
        openUserEditor(user.id, { onSaved: renderContacts });
      },
      onkeydown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          row.click();
        }
      },
    },
    [
      avatarEl(user, { size: 36, showStatus: true, online: isOnline(user) }),
      el('div', { class: 'contact-main' }, [
        el('div', { class: 'contact-name' }, [
          el('span', { text: user.displayName }),
          isTool
            ? el('span', { class: 'badge tool', text: 'tool' })
            : user.agent?.enabled
              ? el('span', { class: 'badge agent', text: 'agent' })
              : null,
        ]),
        el('div', {
          class: 'contact-sub',
          text: isTool
            ? `${user.role || 'Tool'} · @${user.handle} · ${user.tool?.command || 'no command'}`
            : `${user.role || 'Member'} · @${user.handle}`,
        }),
      ]),
    ],
  );

  if (!isTool && user.id !== state.meId) {
    row.append(
      el('span', { class: 'contact-action' }, [
        iconBtn('message', {
          title: `Message ${user.displayName}`,
          size: 15,
          onClick: (event) => {
            event.stopPropagation();
            if (window.innerWidth <= 900) closeSidebar();
            void openDm(user.id);
          },
        }),
      ]),
    );
  } else if (isTool) {
    row.append(el('span', { class: 'contact-action' }, [icon('terminal', 15)]));
  }
  return row;
}

function renderHeader() {
  if (!dom.chatHeader) return;
  const room = activeRoom();
  if (!room) {
    dom.chatHeader.replaceChildren(
      el('div', { class: 'chat-title-wrap' }, [
        el('button', { class: 'icon-btn mobile-menu', title: 'Menu', onclick: openSidebar }, [icon('menu', 20)]),
        el('div', { class: 'chat-title', text: 'AllChat' }),
      ]),
    );
    return;
  }

  const members = roomMembers(room);
  const humans = members.filter((u) => u.kind === 'human');
  const tools = members.filter((u) => u.kind === 'tool');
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
          text: `${room.topic || (room.type === 'dm' ? 'Direct message' : 'Group chat')} · ${humans.length} humans · ${tools.length} tools`,
        }),
    state.connected ? null : el('span', { style: { color: '#c98a00' }, text: '· reconnecting…' }),
  ]);

  dom.chatHeader.replaceChildren(
    el('button', { class: 'icon-btn mobile-menu', title: 'Menu', onclick: openSidebar }, [icon('menu', 20)]),
    roomAvatar(room, 38),
    el('div', { class: 'chat-title-wrap' }, [
      el('div', { style: { minWidth: '0' } }, [
        el('div', { class: 'chat-title', text: room.name }),
        sub,
      ]),
    ]),
    el('div', { class: 'chat-actions' }, [
      iconBtn('users', { title: 'Members', onClick: () => openDrawer(room.id) }),
      iconBtn('info', { title: 'Room info', onClick: () => openDrawer(room.id) }),
    ]),
  );
}

function renderMeBar() {
  if (!dom.meBar) return;
  const user = me();
  if (!user) return;
  const avatar = avatarEl(user, { size: 34, showStatus: true, online: isOnline(user) });
  const copy = el('div', { class: 'me-copy' }, [
    el('div', { class: 'me-name', text: user.displayName }),
    el('div', { class: 'me-role', text: user.agent?.enabled ? `${user.role || 'Member'} · agent on` : user.role || 'Member' }),
  ]);
  const gear = iconBtn('settings', {
    title: 'Profile & agent settings',
    onClick: (event) => {
      event.stopPropagation();
      openUserEditor(user.id);
    },
    size: 17,
    className: 'me-gear',
  });
  dom.meBar.replaceChildren(avatar, copy, gear);
}

function renderComposer() {
  if (!dom.composer) return;
  const room = activeRoom();
  const text = dom.composer.value;
  dom.sendBtn.disabled = !room || !text.trim();

  if (dom.replyBar) {
    const target = state.replyTo ? activeMessages().find((m) => m.id === state.replyTo) : null;
    if (target) {
      const author = getUser(target.authorId);
      dom.replyBar.hidden = false;
      dom.replyBar.replaceChildren(
        el('span', { text: 'Replying to' }),
        el('b', { text: author?.displayName || 'message' }),
        el('span', { class: 'reply-text', text: previewText(target.text, 80) }),
        iconBtn('close', {
          title: 'Cancel reply',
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

  if (dom.toHint) {
    const roomNow = activeRoom();
    if (!roomNow) {
      dom.toHint.textContent = '';
    } else {
      const targets = draftMentions();
      dom.toHint.textContent = targets.length
        ? `To: ${targets.map((u) => `@${u.handle}`).join(', ')}`
        : 'To: everyone';
    }
  }

  if (dom.agentModeChip && runtime) {
    dom.agentModeChip.textContent =
      runtime.mode === 'all' ? 'Agents: all' : runtime.mode === 'mine' ? 'Agents: mine' : 'Agents: off';
    dom.agentModeChip.classList.toggle('off', runtime.mode === 'off');
    dom.agentModeChip.title = `Agent runtime: ${runtime.mode} (click to change)`;
  }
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

  const memberNode = (user) => {
    const agentLine =
      user.kind === 'human' && user.agent?.enabled
        ? el('div', { class: 'member-agent' }, [
            el('span', { class: 'dot agent' }),
            el('span', {
              text:
                user.agent.trigger === 'all'
                  ? 'agent · answers all messages'
                  : user.agent.trigger === 'mention'
                    ? 'agent · answers @mentions'
                    : 'agent · manual only',
            }),
          ])
        : null;
    return el('div', { class: 'member-row' }, [
      avatarEl(user, { size: 34, showStatus: true, online: isOnline(user) }),
      el('div', { class: 'member-copy' }, [
        el('div', { class: 'member-name' }, [
          el('span', { text: user.displayName }),
          user.kind === 'tool' ? el('span', { class: 'badge tool', text: 'tool' }) : null,
          user.id === state.meId ? el('span', { class: 'badge me', style: { background: '#e8e8e8', color: '#777' }, text: 'you' }) : null,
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
      el('div', { class: 'drawer-title', text: 'Room info' }),
      iconBtn('close', { title: 'Close', onClick: closeDrawer }),
    ]),
    el('div', { class: 'drawer-body' }, [
      el('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', marginBottom: '12px' } }, [
        roomAvatar(room, 46),
        el('div', { style: { minWidth: '0' } }, [
          el('div', { style: { fontWeight: '650', fontSize: '15px' }, text: room.name }),
          el('div', { style: { fontSize: '11.5px', color: '#999' }, text: room.type === 'dm' ? 'Direct message' : 'Group conversation' }),
        ]),
      ]),
      el('div', { class: 'drawer-label', text: 'Topic' }),
      el('div', { class: 'topic-box', text: room.topic || 'No topic set.' }),
      el('div', { class: 'drawer-label', text: `Participants · ${members.length}` }),
      ...humans.map(memberNode),
      ...tools.map(memberNode),
      room.type === 'group'
        ? el('button', {
            class: 'btn',
            style: { marginTop: '16px' },
            text: 'Add members',
            onclick: () => openAddMembers(room.id),
          })
        : null,
    ]),
  );
}

function renderMessageList({ forceScroll = false } = {}) {
  if (!dom.messageList) return;
  const room = activeRoom();
  if (!room) {
    dom.messageList.replaceChildren(
      el('div', { class: 'chat-empty', style: { minHeight: '55vh' } }, [
        el('div', { class: 'big', text: '💬' }),
        el('h3', { text: 'Pick a conversation' }),
        el('p', { text: 'Humans, their OpenCode agents and tool bots share every room. Use @name to address someone specific.' }),
      ]),
    );
    return;
  }

  const messages = state.messages.get(room.id);
  const scrollEl = dom.messageScroll;
  const stick = forceScroll || isNearBottom(scrollEl);
  const previousTop = scrollEl.scrollTop;

  if (!messages) {
    dom.messageList.replaceChildren(
      el('div', { class: 'empty-room' }, [
        el('div', { class: 'typing-dots' }, [el('i'), el('i'), el('i')]),
        el('p', { text: 'Loading messages…' }),
      ]),
    );
    return;
  }

  const fragment = document.createDocumentFragment();
  let currentDay = null;

  for (const message of messages) {
    const day = startOfDay(message.createdAt);
    if (day !== currentDay) {
      currentDay = day;
      fragment.append(el('div', { class: 'day-divider', text: fmtDay(message.createdAt) }));
    }
    if (message.kind === 'system') {
      fragment.append(el('div', { class: 'system-row' }, [el('span', { text: message.text })]));
    } else {
      fragment.append(buildMessageRow(message));
    }
  }

  const typing = roomTyping(room.id);
  for (const [userId, entry] of typing) {
    const user = getUser(userId);
    if (!user) continue;
    if (entry.kind === 'human' && userId === state.meId) continue;
    const delta = state.deltas.get(`${userId}:${room.id}`);
    fragment.append(buildLiveRow(user, entry, delta));
  }

  if (!messages.length && !typing.size) {
    fragment.append(
      el('div', { class: 'empty-room' }, [
        el('div', { class: 'big', text: '👋' }),
        el('h3', { text: `Welcome to ${room.type === 'dm' ? room.name : `#${room.name}`}` }),
        el('p', {
          text: room.type === 'dm'
            ? 'Say hello. If the other person has an agent, @mentioning them will wake it up.'
            : 'Mention a tool like @redis GET deploy:version, ask a teammate, or just say hello.',
        }),
      ]),
    );
  }

  dom.messageList.replaceChildren(fragment);

  requestAnimationFrame(() => {
    if (stick) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    } else {
      scrollEl.scrollTop = previousTop;
    }
  });

  // Lazy-load older messages when the user reaches the top.
  if (!observedRoomId || observedRoomId !== room.id) {
    observedRoomId = room.id;
  }
  if (state.hasMore.get(room.id)) {
    // handled by the scroll listener installed once
  }
}

function buildMessageRow(message) {
  const author = getUser(message.authorId) || {
    id: message.authorId,
    handle: 'unknown',
    displayName: 'Unknown',
    kind: 'human',
    avatar: { emoji: '❓', color: '#999' },
  };
  const self = message.authorId === state.meId;
  const isAgent = message.kind === 'agent';
  const isTool = message.kind === 'tool';

  const row = el('div', {
    class: `msg-row${self ? ' self' : ''}${isAgent ? ' dev' : ''}`,
    dataset: { id: message.id },
  });

  const avatar = avatarEl(author, { size: 36, showStatus: false });
  avatar.style.cursor = 'pointer';
  avatar.title = `${author.displayName}${author.role ? ` · ${author.role}` : ''}`;
  avatar.addEventListener('click', () => {
    if (author.id !== state.meId) openUserEditor(author.id);
  });
  row.append(el('div', { class: 'msg-avatar' }, [avatar]));

  const meta = el('div', { class: 'msg-meta' }, [
    el('span', { class: 'who', text: self ? 'You' : author.displayName }),
    !self && author.role ? roleChip(author.role) : null,
    isAgent ? el('span', { class: 'badge agent', title: message.meta?.agentName || 'Reply generated by an agent', text: 'via agent' }) : null,
    isTool ? el('span', { class: 'badge tool', text: 'tool' }) : null,
    el('span', { class: 'time', text: fmtTime(message.createdAt) }),
  ]);

  const bubble = isTool ? buildToolBubble(message) : el('div', { class: 'bubble' }, [
    renderMarkdown(message.text, { users: [...state.users.values()], meId: state.meId }),
  ]);

  const actions = buildMessageActions(message, author);

  const body = el('div', { class: 'msg-body' }, [bubble, actions]);
  const main = el('div', { class: 'msg-main' }, [meta, body]);
  row.append(main);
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
      tool.timedOut ? el('span', { text: 'timeout' }) : null,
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
      title: 'Reply',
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
      title: 'Copy text',
      size: 15,
      onClick: async () => {
        const ok = await copyText(message.text);
        toast(ok ? 'Copied' : 'Could not copy', ok ? 'success' : 'error', 1500);
      },
    }),
  );
  if (author.kind === 'human' && author.agent?.enabled) {
    actions.append(
      iconBtn('sparkles', {
        title: `Run ${author.displayName}’s agent on this message`,
        size: 15,
        onClick: () => runAgentForMessage(author.id, message),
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

function buildLiveRow(user, entry, delta) {
  const self = user.id === state.meId;
  const row = el('div', { class: `msg-row typing-row${self ? ' self' : ''}${entry.kind === 'agent' ? ' dev' : ''}` });
  const avatar = avatarEl(user, { size: 36 });
  row.append(el('div', { class: 'msg-avatar' }, [avatar]));

  const label =
    entry.kind === 'agent'
      ? `${user.displayName}’s agent`
      : entry.kind === 'tool'
        ? user.displayName
        : user.displayName;

  const meta = el('div', { class: 'msg-meta' }, [
    el('span', { class: 'who', text: label }),
    entry.kind === 'agent' ? el('span', { class: 'badge agent', text: 'working' }) : null,
    entry.kind === 'tool' ? el('span', { class: 'badge tool', text: 'running' }) : null,
    el('span', { class: 'time', text: 'now' }),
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
  document.title = `${total > 0 ? `(${total}) ` : ''}AllChat · humans, agents & tools`;
}

// ---------------------------------------------------------------------------
// Rooms and messages
// ---------------------------------------------------------------------------

async function openRoom(roomId, { load = true, forceScroll = false } = {}) {
  const room = getRoom(roomId);
  if (!room) return;
  state.activeRoomId = roomId;
  observedRoomId = null;
  localStorage.setItem(LS_ROOM, roomId);
  state.unread.set(roomId, 0);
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
      toast(`Could not load messages: ${error.message}`, 'error');
      state.messages.set(roomId, []);
    }
  }

  renderMessageList({ forceScroll: true });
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
    toast(`Could not load older messages: ${error.message}`, 'error');
  }
}

async function sendMessage() {
  const room = activeRoom();
  const user = me();
  const text = dom.composer.value.trim();
  if (!room || !user || !text) return;

  dom.sendBtn.disabled = true;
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
    dom.composer.value = '';
    state.replyTo = null;
    autoGrowComposer();
    renderComposer();
    pendingForceScroll = true;
    scheduleRender({ messages: true, forceScroll: true });
    notifyTypingStop();
  } catch (error) {
    toast(`Message failed: ${error.message}`, 'error');
  } finally {
    dom.sendBtn.disabled = !dom.composer.value.trim();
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
  const items = roomMembers(room)
    .filter((u) => u.id !== state.meId)
    .filter((u) => {
      if (!query) return true;
      return u.handle.toLowerCase().includes(query) || u.displayName.toLowerCase().includes(query);
    })
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'human' ? -1 : 1;
      return a.handle.localeCompare(b.handle);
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
          avatarEl(user, { size: 26 }),
          el('span', { class: 'mi-name', text: user.displayName }),
          el('span', { class: 'mi-handle', text: `@${user.handle}` }),
          el('span', { class: 'mi-role', text: user.role || (user.kind === 'tool' ? 'tool' : '') }),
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
    { id: 'all', title: 'Run every teammate’s agent', desc: 'Demo mode. This tab answers agent jobs for all humans in the browser.' },
    { id: 'mine', title: 'Run only my agent', desc: 'Only jobs addressed to your current profile are handled here.' },
    { id: 'off', title: 'Turn the runtime off', desc: 'Agents stay quiet; tools still execute on the server.' },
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
    title: 'Agent runtime',
    subtitle: 'The browser drives agents through the relay. Claims prevent duplicate replies from multiple tabs.',
    body: list,
    footer: el('div', { style: { display: 'flex', gap: '8px' } }, [
      el('button', {
        class: 'btn primary',
        text: 'Apply',
        onclick: () => {
          runtime.setMode(selected);
          renderComposer();
          renderHeader();
          toast(`Agent runtime: ${selected}`, 'success', 1800);
          modal.close();
        },
      }),
    ]),
  });
}

function openIdentitySwitcher() {
  const all = [...state.users.values()];
  const humans = all.filter((u) => u.kind === 'human');
  const tools = all.filter((u) => u.kind === 'tool');
  const list = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } });
  for (const user of humans) {
    list.append(
      el(
        'div',
        {
          class: 'list-row',
          style: {
            cursor: 'pointer',
            background: user.id === state.meId ? '#f4fdf7' : '',
            borderRadius: '7px',
            padding: '8px',
            border: '0',
          },
          onclick: () => {
            setIdentity(user.id);
            modal.close();
          },
        },
        [
          avatarEl(user, { size: 36, showStatus: true, online: isOnline(user) }),
          el('div', { class: 'list-main' }, [
            el('div', { class: 'list-name' }, [
              el('span', { text: user.displayName }),
              el('span', { class: 'badge', style: { background: '#eef0f3', color: '#6b7280' }, text: 'human' }),
              user.id === state.meId ? el('span', { class: 'badge', style: { background: '#dff7e8', color: '#0b7a42' }, text: 'you' }) : null,
            ]),
            el('div', { class: 'list-sub', text: `${user.role || 'Member'} · @${user.handle}${user.agent?.enabled ? ' · agent on' : ''}` }),
          ]),
          user.id === state.meId ? icon('check', 18) : null,
        ],
      ),
    );
  }

  const toolList = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } });
  for (const user of tools) {
    toolList.append(
      el('div', { class: 'list-row', style: { borderRadius: '7px', padding: '8px', border: '0' } }, [
        avatarEl(user, { size: 36, showStatus: true, online: isOnline(user) }),
        el('div', { class: 'list-main' }, [
          el('div', { class: 'list-name' }, [
            el('span', { text: user.displayName }),
            el('span', { class: 'badge tool', text: 'tool' }),
          ]),
          el('div', {
            class: 'list-sub',
            text: `${user.role || 'Tool'} · @${user.handle} · speaks when mentioned`,
          }),
        ]),
        el('button', {
          class: 'btn small',
          text: 'Profile',
          onclick: () => {
            modal.close();
            openUserEditor(user.id, { onSaved: () => { setSidebarTab('contacts'); renderContacts(); } });
          },
        }),
      ]),
    );
  }

  const modal = openModal({
    title: 'Participants',
    subtitle: 'Every component is a user. Click a person to switch the browser identity; tools are scripted users executed by the relay.',
    body: el('div', {}, [
      el('div', { class: 'section-title', text: `People · ${humans.length}` }),
      list,
      el('div', { class: 'section-title', text: `Tools · ${tools.length}` }),
      toolList,
      el('div', {
        class: 'hint',
        style: { marginTop: '6px', lineHeight: '1.5' },
        text: 'A tool cannot be selected as a browser identity: it has no human to act for. Mention it (e.g. @redis GET deploy:version) and it replies in the room.',
      }),
      el('div', { class: 'inline-actions' }, [
        el('button', {
          class: 'btn',
          text: 'Edit my profile',
          onclick: () => {
            modal.close();
            openUserEditor(state.meId);
          },
        }),
        el('button', {
          class: 'btn',
          text: 'Open contacts',
          onclick: () => {
            modal.close();
            showContacts();
          },
        }),
      ]),
    ]),
    footer: null,
  });
}

function setIdentity(userId) {
  const user = getUser(userId);
  if (!user) return;
  state.meId = userId;
  localStorage.setItem(LS_ME, userId);
  state.replyTo = null;
  socket?.setUser(userId);
  const room = activeRoom();
  if (!room || !room.memberIds.includes(userId)) {
    const next = sortedRooms().find((r) => r.memberIds.includes(userId)) || sortedRooms()[0];
    if (next) {
      state.activeRoomId = next.id;
      localStorage.setItem(LS_ROOM, next.id);
    }
  }
  renderAll();
  if (state.activeRoomId) void openRoom(state.activeRoomId, { load: !state.messages.has(state.activeRoomId), forceScroll: true });
  toast(`You are now ${user.displayName}`, 'success', 1800);
}

// ---------------------------------------------------------------------------
// Agent actions
// ---------------------------------------------------------------------------

async function runAgentForMessage(userId, message) {
  const user = getUser(userId);
  if (!user?.agent?.enabled) return;
  if (runtime.isBusy(userId)) {
    toast(`${user.displayName}’s agent is already working.`, 'warn');
    return;
  }
  toast(`Running ${user.displayName}’s agent…`, 'info', 2200);
  try {
    await runtime.runManual({ userId, roomId: message.roomId, messageId: message.id });
  } catch (error) {
    clearAgentPreview(userId, message.roomId);
    if (error instanceof ApiError && error.status === 409) toast('That agent is already working.', 'warn');
    else toast(`${user.displayName}’s agent failed: ${error.message}`, 'error', 6500);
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

function memberChecklist(users, selectedIds, { include } = {}) {
  const box = el('div', { class: 'member-checks' });
  const candidates = users.filter((u) => (include ? include(u) : true));
  if (!candidates.length) box.append(el('div', { class: 'empty-state', text: 'Nobody left to add.' }));
  for (const user of candidates) {
    const checkbox = el('input', { type: 'checkbox', value: user.id, checked: selectedIds.includes(user.id) });
    box.append(
      el('label', { class: 'check-row' }, [
        checkbox,
        avatarEl(user, { size: 28 }),
        el('div', { class: 'cr-main' }, [
          el('div', { class: 'cr-name', text: user.displayName }),
          el('div', {
            class: 'cr-role',
            text: `${user.kind === 'tool' ? 'Tool · ' : ''}${user.role || ''} @${user.handle}`,
          }),
        ]),
        user.kind === 'tool' ? el('span', { class: 'badge tool', text: 'tool' }) : null,
      ]),
    );
  }
  return {
    node: box,
    values: () => [...box.querySelectorAll('input[type="checkbox"]:checked')].map((i) => i.value),
  };
}

function openNewRoom() {
  const users = [...state.users.values()];
  const selected = state.meId ? [state.meId] : [];
  const checklist = memberChecklist(users, selected);
  const nameInput = el('input', { type: 'text', placeholder: 'e.g. release-room', maxlength: '60' });
  const topicInput = el('input', { type: 'text', placeholder: 'What is this room for?', maxlength: '200' });

  const footer = el('div', { style: { display: 'flex', gap: '8px' } }, [
    el('button', { class: 'btn', text: 'Cancel', onclick: () => modal.close() }),
    el('button', {
      class: 'btn primary',
      text: 'Create room',
      onclick: async () => {
        const memberIds = checklist.values();
        if (memberIds.length < 2) return toast('Pick at least two members.', 'warn');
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
          toast(`Room #${data.room.name} created`, 'success');
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }),
  ]);

  const modal = openModal({
    title: 'New conversation',
    subtitle: 'Agents belong to people; tools are participants you can add directly.',
    body: el('div', { class: 'form-grid' }, [
      el('div', { class: 'field full' }, [el('label', { text: 'Room name' }), nameInput]),
      el('div', { class: 'field full' }, [el('label', { text: 'Topic' }), topicInput]),
      el('div', { class: 'field full' }, [
        el('label', { text: 'Members' }),
        checklist.node,
        el('div', { class: 'hint', text: 'The room creator is included automatically if selected.' }),
      ]),
    ]),
    footer,
  });
}

function openAddMembers(roomId) {
  const room = getRoom(roomId);
  if (!room) return;
  const candidates = [...state.users.values()].filter((u) => !room.memberIds.includes(u.id));
  if (!candidates.length) {
    toast('Everyone is already in this room.', 'info');
    return;
  }
  const checklist = memberChecklist(candidates, []);
  const modal = openModal({
    title: `Add members to #${room.name}`,
    body: el('div', {}, [checklist.node]),
    footer: el('div', { style: { display: 'flex', gap: '8px' } }, [
      el('button', { class: 'btn', text: 'Cancel', onclick: () => modal.close() }),
      el('button', {
        class: 'btn primary',
        text: 'Add',
        onclick: async () => {
          const next = checklist.values();
          if (!next.length) return toast('Select at least one member.', 'warn');
          try {
            const data = await api(`/api/rooms/${encodeURIComponent(roomId)}`, {
              method: 'PATCH',
              body: { memberIds: [...room.memberIds, ...next] },
            });
            state.rooms.set(data.room.id, data.room);
            modal.close();
            renderDrawer();
            renderHeader();
            renderRoomList();
            toast('Members added', 'success');
          } catch (error) {
            toast(error.message, 'error');
          }
        },
      }),
    ]),
  });
}

async function openDm(userId) {
  if (!me() || userId === state.meId) return;
  const existing = [...state.rooms.values()].find(
    (room) => room.type === 'dm' && room.memberIds.includes(state.meId) && room.memberIds.includes(userId),
  );
  if (existing) {
    closeDrawer();
    await openRoom(existing.id);
    return;
  }
  try {
    const data = await api('/api/rooms', {
      method: 'POST',
      body: { type: 'dm', memberIds: [state.meId, userId], createdBy: state.meId },
    });
    state.rooms.set(data.room.id, data.room);
    closeDrawer();
    await openRoom(data.room.id, { load: true, forceScroll: true });
  } catch (error) {
    toast(error.message, 'error');
  }
}

function openCreateParticipant(kind, { parentModal = null, onCreated = null } = {}) {
  const isTool = kind === 'tool';
  const handleInput = el('input', { type: 'text', placeholder: isTool ? 'redis' : 'alice', maxlength: '32' });
  const nameInput = el('input', { type: 'text', placeholder: isTool ? 'Redis' : 'Alice Chen', maxlength: '80' });
  const roleInput = el('input', { type: 'text', value: isTool ? 'Tool' : 'Team member', maxlength: '80' });
  const descInput = el('input', { type: 'text', placeholder: 'Short description', maxlength: '400' });
  const emojiInput = el('input', { class: 'emoji-input', type: 'text', value: isTool ? '🧰' : '🙂', maxlength: '4' });
  const commandInput = el('input', { type: 'text', placeholder: 'node tools/my-tool.mjs', maxlength: '500' });
  const modal = openModal({
    title: isTool ? 'Add a tool' : 'Add a person',
    subtitle: isTool
      ? 'The command runs on the relay host when the tool is @mentioned. Read ALLCHAT_COMMAND in your script.'
      : 'People can attach an OpenCode agent after creation.',
    body: el('div', { class: 'form-grid' }, [
      el('div', { class: 'field' }, [el('label', { text: 'Handle (used in @mentions)' }), handleInput]),
      el('div', { class: 'field' }, [el('label', { text: 'Display name' }), nameInput]),
      el('div', { class: 'field' }, [el('label', { text: 'Role' }), roleInput]),
      el('div', { class: 'field' }, [el('label', { text: 'Avatar' }), el('div', { class: 'avatar-editor' }, [emojiInput])]),
      el('div', { class: 'field full' }, [el('label', { text: 'Description' }), descInput]),
      isTool ? el('div', { class: 'field full' }, [el('label', { text: 'Command template' }), commandInput]) : null,
    ]),
    footer: el('div', { style: { display: 'flex', gap: '8px' } }, [
      el('button', { class: 'btn', text: 'Cancel', onclick: () => modal.close() }),
      el('button', {
        class: 'btn primary',
        text: 'Create',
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
            if (isTool) body.tool = { command: commandInput.value.trim() };
            const data = await api('/api/users', { method: 'POST', body });
            state.users.set(data.user.id, data.user);
            modal.close();
            parentModal?.close();
            if (onCreated) onCreated();
            else {
              setSidebarTab('contacts');
              renderContacts();
            }
            toast(`${data.user.displayName} added`, 'success');
          } catch (error) {
            toast(error.message, 'error');
          }
        },
      }),
    ]),
  });
}

/**
 * Editable participant card. Handles both humans (with agent config) and tools
 * (with command + test runner).
 */
function openUserEditor(userId, { onSaved } = {}) {
  const user = getUser(userId);
  if (!user) return;
  const isTool = user.kind === 'tool';
  const isSelf = user.id === state.meId;
  const form = el('div', { class: 'form-grid' });

  const nameInput = el('input', { type: 'text', value: user.displayName, maxlength: '80' });
  const roleInput = el('input', { type: 'text', value: user.role || '', maxlength: '80' });
  const descInput = el('input', { type: 'text', value: user.description || '', maxlength: '400' });
  const emojiInput = el('input', { class: 'emoji-input', type: 'text', value: user.avatar?.emoji || '🙂', maxlength: '4' });
  let selectedColor = user.avatar?.color || '#7c5cff';
  const swatches = el('div', { class: 'swatches' });
  const previewAvatar = avatarEl({ ...user, avatar: { ...user.avatar, emoji: emojiInput.value, color: selectedColor } }, { size: 48 });

  const refreshPreview = () => {
    previewAvatar.textContent = emojiInput.value || '🙂';
    previewAvatar.style.setProperty('--avatar-color', selectedColor);
  };

  for (const color of SWATCHES) {
    swatches.append(
      el('span', {
        class: `swatch${color === selectedColor ? ' selected' : ''}`,
        style: { background: color },
        title: color,
        onclick: () => {
          selectedColor = color;
          [...swatches.children].forEach((node) => node.classList.toggle('selected', node.title === color));
          refreshPreview();
        },
      }),
    );
  }
  emojiInput.addEventListener('input', refreshPreview);

  form.append(
    el('div', { class: 'field full' }, [
      el('label', { text: 'Profile' }),
      el('div', { class: 'avatar-editor' }, [previewAvatar, el('div', { style: { flex: '1' } }, [emojiInput, swatches])]),
    ]),
    el('div', { class: 'field' }, [el('label', { text: 'Display name' }), nameInput]),
    el('div', { class: 'field' }, [el('label', { text: 'Role' }), roleInput]),
    el('div', { class: 'field full' }, [el('label', { text: 'Description' }), descInput]),
  );

  let agentControls = null;
  let toolControls = null;
  let testRunner = null;

  if (!isTool) {
    const enabled = el('input', { type: 'checkbox', checked: Boolean(user.agent?.enabled) });
    const trigger = el('select', {}, [
      el('option', { value: 'mention', text: 'Only @mentions (recommended)' }),
      el('option', { value: 'all', text: 'Every message in the room' }),
      el('option', { value: 'off', text: 'Never (manual run only)' }),
    ]);
    trigger.value = user.agent?.trigger || 'mention';
    const url = el('input', { type: 'url', placeholder: 'http://127.0.0.1:49374', value: user.agent?.url || '' });
    const username = el('input', { type: 'text', placeholder: 'opencode', value: user.agent?.username || 'opencode' });
    const password = el('input', {
      type: 'password',
      placeholder: user.agent?.hasPassword ? '•••••••• (unchanged)' : 'Basic-auth password (optional)',
    });
    const directory = el('input', { type: 'text', placeholder: '/path/to/project', value: user.agent?.directory || '' });
    const model = el('select', {}, [el('option', { value: '', text: 'Default model' })]);
    const agentID = el('select', {}, [el('option', { value: '', text: 'Default agent' })]);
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
      text: 'Detect local OpenCode',
      onclick: async () => {
        connStatus.className = 'status-line';
        connStatus.textContent = 'Detecting…';
        try {
          const data = await api('/api/opencode/detect', { method: 'POST', body: {} });
          if (!data.url) {
            connStatus.className = 'status-line err';
            connStatus.textContent = 'No local OpenCode service found. Enter the URL manually.';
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
      text: 'Test saved connection',
      onclick: async () => {
        connStatus.className = 'status-line';
        connStatus.textContent = 'Connecting…';
        try {
          const data = await api(`/api/opencode/capabilities?userId=${encodeURIComponent(user.id)}`);
          connStatus.className = 'status-line ok';
          connStatus.textContent = `Connected · ${data.models.length} models · ${data.agents.length} agents · v${data.info?.version || '?'}`;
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
        el('span', { text: 'Agent attachment' }),
        el('span', { class: 'section-hint', text: 'OpenCode HTTP API' }),
      ]),
      el('div', { class: 'form-grid' }, [
        el('div', { class: 'field check full' }, [enabled, el('span', { text: 'Enable this agent' })]),
        el('div', { class: 'field' }, [
          el('label', { text: 'Reply trigger' }),
          trigger,
          el('div', { class: 'hint', text: '“Only @mentions” also wakes the agent in DMs.' }),
        ]),
        el('div', { class: 'field' }, [
          el('label', { text: 'Working directory' }),
          directory,
          el('div', { class: 'hint', text: 'OpenCode session location, usually the repo root.' }),
        ]),
        el('div', { class: 'field full' }, [
          el('label', { text: 'OpenCode URL' }),
          url,
          el('div', { class: 'inline-actions' }, [detectBtn, testBtn]),
        ]),
        el('div', { class: 'field' }, [el('label', { text: 'Basic-auth username' }), username]),
        el('div', { class: 'field' }, [el('label', { text: 'Basic-auth password' }), password]),
        el('div', { class: 'field' }, [
          el('label', { text: 'Model' }),
          model,
          el('div', { class: 'hint', text: 'Loaded from the saved connection. Empty = OpenCode default.' }),
        ]),
        el('div', { class: 'field' }, [el('label', { text: 'Agent' }), agentID]),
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
        connStatus.textContent = `Connected · ${data.models.length} models · ${data.agents.length} agents · v${data.info?.version || '?'}`;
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
    const testInput = el('input', { type: 'text', placeholder: 'e.g. GET deploy:version', value: 'help' });
    const testOut = el('pre', { class: 'tooltest-out', style: { display: 'none' } });

    const runTest = el('button', {
      class: 'btn small',
      text: 'Run test',
      onclick: async () => {
        testOut.style.display = 'block';
        testOut.textContent = 'Saving config and running…';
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
          testOut.textContent = `${data.output}\n\n[exit ${data.result.exitCode} · ${data.result.durationMs} ms]`;
        } catch (error) {
          testOut.classList.add('fail');
          testOut.textContent = error.message;
        }
      },
    });

    toolControls = el('div', {}, [
      el('div', { class: 'section-title' }, [
        el('span', { text: 'Tool executor' }),
        el('span', { class: 'section-hint', text: 'runs on the relay host' }),
      ]),
      el('div', { class: 'form-grid' }, [
        el('div', { class: 'field full' }, [
          el('label', { text: 'Command template' }),
          command,
          el('div', { class: 'hint', text: 'Use ALLCHAT_COMMAND in the script. {command}, {message}, {room} are shell-quoted if used.' }),
        ]),
        el('div', { class: 'field' }, [el('label', { text: 'Working directory' }), cwd]),
        el('div', { class: 'field' }, [el('label', { text: 'Timeout (ms)' }), timeout]),
      ]),
      testRunner = el('div', {}, [
        el('div', { class: 'section-title', text: 'Test runner' }),
        el('div', { class: 'inline-actions' }, [testInput, runTest]),
        testOut,
      ]),
    ]);
    form.append(toolControls);

    form._collectTool = () => ({
      command: command.value.trim(),
      cwd: cwd.value.trim(),
      timeoutMs: Number(timeout.value) || 20000,
      description: descInput.value.trim(),
    });
  }

  const canDelete = !isSelf && !(user.kind === 'human' && [...state.users.values()].filter((u) => u.kind === 'human').length <= 1);
  const footer = el('div', { style: { display: 'flex', gap: '8px', width: '100%' } }, [
    canDelete
      ? el('button', {
          class: 'btn danger',
          text: 'Remove',
          onclick: async () => {
            const ok = await confirmDialog(`Remove ${user.displayName} from AllChat? Their messages stay in history.`, {
              title: 'Remove participant',
              confirmLabel: 'Remove',
              danger: true,
            });
            if (!ok) return;
            try {
              await api(`/api/users/${encodeURIComponent(user.id)}`, { method: 'DELETE' });
              state.users.delete(user.id);
              modal.close();
              renderAll();
              toast('Participant removed', 'success');
            } catch (error) {
              toast(error.message, 'error');
            }
          },
        })
      : el('span'),
    el('div', { style: { flex: '1' } }),
    el('button', { class: 'btn', text: 'Cancel', onclick: () => modal.close() }),
    el('button', {
      class: 'btn primary',
      text: 'Save profile',
      onclick: async () => {
        try {
          const body = {
            displayName: nameInput.value.trim(),
            role: roleInput.value.trim(),
            description: descInput.value.trim(),
            avatar: { emoji: emojiInput.value || '🙂', color: selectedColor },
          };
          if (isTool) body.tool = form._collectTool();
          else body.agent = form._collectAgent();
          const data = await api(`/api/users/${encodeURIComponent(user.id)}`, { method: 'PATCH', body });
          state.users.set(data.user.id, data.user);
          modal.close();
          renderAll();
          toast('Profile saved', 'success');
          onSaved?.();
        } catch (error) {
          toast(error.message, 'error');
        }
      },
    }),
  ]);

  const modal = openModal({
    title: `${user.displayName} · @${user.handle}`,
    subtitle: isTool
      ? 'Tool participant. Mention it in a room to run the command below.'
      : 'Human participant and personal OpenCode agent.',
    wide: true,
    body: form,
    footer,
  });
}

function populateModels(select, models) {
  const current = select.value;
  const sorted = [...models].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  select.replaceChildren(el('option', { value: '', text: 'Default model' }));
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
  select.replaceChildren(el('option', { value: '', text: 'Default agent' }));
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

document.getElementById('message-scroll')?.addEventListener('scroll', debounce(() => {
  const scrollEl = dom.messageScroll;
  if (scrollEl.scrollTop < 40) void loadOlder();
}, 120));

boot();

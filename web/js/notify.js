/**
 * Desktop notifications for new messages.
 *
 * The browser only grants permission from a user gesture, so the switch lives in
 * the account menu rather than firing a prompt on load. When a message arrives
 * for a room the user is not looking at (or while the tab is hidden), we show one
 * notification per room; the `tag` makes the browser replace the previous one
 * instead of stacking a hundred.
 */
import { t } from './i18n.js';
import { previewText } from './ui.js';

const PREF_KEY = 'allchat.notify';

export function supported() {
  return typeof window !== 'undefined' && 'Notification' in window;
}

/**
 * Chrome only exposes notifications to secure contexts. `http://localhost` counts
 * as secure; `http://192.168.x.x` does not, so on a plain-LAN URL the API exists
 * but permission can never be granted. Refuse instead of failing silently.
 */
export function secureContext() {
  return typeof window !== 'undefined' && window.isSecureContext === true;
}

export function usable() {
  return supported() && secureContext();
}

export function permission() {
  if (!supported()) return 'unsupported';
  if (!secureContext()) return 'insecure';
  return Notification.permission;
}

export function enabled() {
  return localStorage.getItem(PREF_KEY) !== 'off';
}

export function setEnabled(on) {
  localStorage.setItem(PREF_KEY, on ? 'on' : 'off');
}

/** Ask the browser for permission. Must be called from a click handler. */
export async function requestPermission() {
  if (!supported()) return 'unsupported';
  if (!secureContext()) return 'insecure';
  if (Notification.permission === 'granted') return 'granted';
  return Notification.requestPermission();
}

export function active() {
  return usable() && enabled() && Notification.permission === 'granted';
}

export function stateLabel() {
  if (!supported()) return t('notify.unsupported');
  if (!secureContext()) return t('notify.insecure');
  if (Notification.permission === 'denied') return t('notify.blocked');
  if (!enabled()) return t('notify.off');
  return Notification.permission === 'granted' ? t('notify.on') : t('notify.ask');
}

/** Should this event produce a notification? Pure: easy to reason about. */
export function shouldNotify({ message, meId, roomId, activeRoomId, hidden }) {
  const skip = (reason) => {
    lastSkip = reason;
    return false;
  };
  if (!active()) {
    if (!supported()) return skip('unsupported');
    if (!secureContext()) return skip('insecure');
    if (!enabled()) return skip('disabled');
    return skip(`permission:${permission()}`);
  }
  if (!message) return skip('no-message');
  if (message.kind === 'system') return skip('system');
  if (message.authorId === meId) return skip('own-message');
  if (!hidden && roomId === activeRoomId) return skip('active-room');
  lastSkip = '';
  return true;
}

let lastRoom = null;
let lastShownAt = 0;
let lastSkip = '';

export function diagnostics() {
  return {
    supported: supported(),
    secure: secureContext(),
    permission: permission(),
    enabled: enabled(),
    lastShownAt,
    lastSkip,
  };
}

export function notifyMessage({ room, author, message, onClick }) {
  if (!active() || !room) return false;
  const who = author?.displayName || t('common.someone');
  const title = room.type === 'dm' ? who : `${who} · #${room.name}`;
  const body = previewText(message.text || '', 140) || t('notify.emptyMessage');
  try {
    const notification = new Notification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      tag: `allchat-room-${room.id}`,
      renotify: true,
      silent: false,
    });
    lastRoom = room.id;
    notification.onclick = () => {
      window.focus();
      onClick?.(room.id);
      notification.close();
    };
    // Test hook: lets the browser smoke test assert that a notification fired.
    window.__allchatNotified = (window.__allchatNotified || 0) + 1;
    lastShownAt = Date.now();
    return true;
  } catch {
    return false;
  }
}

/** Fire a notification right away, to check the OS path. */
export function test() {
  if (!usable()) return 'unsupported';
  if (Notification.permission !== 'granted') return 'blocked';
  try {
    const notification = new Notification(t('notify.testTitle'), {
      body: t('notify.testBody'),
      icon: '/icon-192.png',
      tag: 'allchat-test',
      renotify: true,
    });
    notification.onclick = () => {
      window.focus();
      notification.close();
    };
    window.__allchatNotified = (window.__allchatNotified || 0) + 1;
    return 'shown';
  } catch {
    return 'failed';
  }
}

/**
 * Called from a click/keypress (sending a message). Chrome only prompts from a
 * gesture, so this is the natural moment to ask — once, never again once the
 * user has answered.
 */
export async function maybeAskOnGesture() {
  if (!usable() || !enabled()) return 'skipped';
  if (Notification.permission !== 'default') return Notification.permission;
  if (localStorage.getItem('allchat.notifyAsked') === '1') return 'asked';
  localStorage.setItem('allchat.notifyAsked', '1');
  return requestPermission();
}

export function lastNotifiedRoom() {
  return lastRoom;
}

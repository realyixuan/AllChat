/* Small DOM + formatting helpers shared by the AllChat UI. */
import { t, fmtTime as localeTime } from './i18n.js';

const ICON_PATHS = {
  plus: '<path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  search:
    '<circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M16.5 16.5 21 21" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  info: '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 10.8v6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="7.4" r="1.2" fill="currentColor"/>',
  settings:
    '<circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.65 8.8a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34H9A1.7 1.7 0 0 0 10 2.91V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9c.2.62.77 1.03 1.43 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51.97z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
  close: '<path d="M6 6l12 12M18 6 6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15 5.5A2.5 2.5 0 0 0 12.5 3h-7A2.5 2.5 0 0 0 3 5.5v7A2.5 2.5 0 0 0 5.5 15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  reply: '<path d="M9 8 4 13l5 5" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 13h9a7 7 0 0 1 7 7v1" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  bot: '<rect x="4" y="7" width="16" height="12" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 7V4M8.5 12h.01M15.5 12h.01" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M9 16h6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  users:
    '<circle cx="9" cy="8" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3.5 19c.6-3.1 2.7-4.7 5.5-4.7s4.9 1.6 5.5 4.7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M16 5.4a3 3 0 0 1 0 5.5M17.5 14.7c1.8.5 2.9 2 3.2 4.3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  trash: '<path d="M4 7h16M9 7V4.8h6V7M6.5 7l.8 13h9.4l.8-13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  play: '<path d="M9 6.5 18 12l-9 5.5z" fill="currentColor"/>',
  refresh:
    '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>',
  at: '<circle cx="12" cy="12" r="8.4" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="2.8" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M15.6 14.4c0 1 .7 1.7 1.8 1.7 1.6 0 2.3-2 2.3-4.1" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  smile:
    '<circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 14.5c.9 1.2 2.1 1.9 3.5 1.9s2.6-.7 3.5-1.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="9" cy="10" r="1" fill="currentColor"/><circle cx="15" cy="10" r="1" fill="currentColor"/>',
  terminal:
    '<rect x="3" y="5" width="18" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m7 10 3 2-3 2M12.5 15H17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>',
  message:
    '<path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v7a2.5 2.5 0 0 1-2.5 2.5H12l-5 4v-4H6.5A2.5 2.5 0 0 1 4 13.5z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  sparkles:
    '<path d="M12 3l1.7 4.6L18 9.3l-4.3 1.7L12 15.6l-1.7-4.6L6 9.3l4.3-1.7z" fill="currentColor"/><path d="M18.5 14.5l.9 2.3 2.3.8-2.3.9-.9 2.3-.8-2.3-2.3-.9 2.3-.8z" fill="currentColor" opacity=".7"/>',
  power:
    '<path d="M12 3v8" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><path d="M6.3 6.3a8 8 0 1 0 11.4 0" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  chevron: '<path d="m8 10 4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  more: '<circle cx="5.2" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="18.8" cy="12" r="1.6" fill="currentColor"/>',
  arrowLeft:
    '<path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
};

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'html') node.innerHTML = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'style') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function icon(name, size = 18) {
  const span = el('span', { class: 'icon', 'aria-hidden': 'true' });
  span.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}">${ICON_PATHS[name] || ICON_PATHS.info}</svg>`;
  return span;
}

export function iconBtn(name, { title, onClick, size = 18, className = '', label } = {}) {
  return el(
    'button',
    {
      class: `icon-btn ${className}`.trim(),
      title: title || '',
      'aria-label': label || title || name,
      onclick: onClick,
      type: 'button',
    },
    [icon(name, size)],
  );
}

export function initials(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase();
}

export function avatarEl(user, { size = 40, online = false, showStatus = false } = {}) {
  const emoji = user?.avatar?.emoji || '';
  const imageUrl =
    typeof user?.avatar?.imageUrl === 'string' ? user.avatar.imageUrl.trim() : '';
  const node = el('div', {
    class: `avatar${user?.kind === 'tool' ? ' tool' : ''}${emoji ? ' emoji' : ''}`,
    style: { '--size': `${size}px` },
    'aria-hidden': 'true',
  });
  if (imageUrl) {
    const img = el('img', { src: imageUrl, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
    // Fall back to the emoji/monogram if the photo cannot load.
    img.addEventListener('error', () => {
      img.remove();
      node.textContent = emoji || initials(user?.displayName || user?.handle);
    });
    node.append(img);
  } else {
    // Emoji avatar when the participant chose one, otherwise a monogram.
    node.textContent = emoji || initials(user?.displayName || user?.handle);
  }
  if (showStatus) {
    node.append(el('span', { class: `status-dot${online ? ' online' : ''}` }));
  }
  return node;
}

export function pad(n) {
  return String(n).padStart(2, '0');
}

export function fmtTime(ts) {
  return localeTime(ts);
}

const DAY = 86_400_000;

export function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function fmtDay(ts) {
  const today = startOfDay(Date.now());
  const day = startOfDay(ts);
  if (day === today) return t('common.today');
  if (day === today - DAY) return t('common.yesterday');
  const d = new Date(ts);
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

export function fmtRelative(ts) {
  if (!ts) return '';
  const today = startOfDay(Date.now());
  const day = startOfDay(ts);
  if (day === today) return fmtTime(ts);
  if (day === today - DAY) return t('common.yesterday');
  if (today - day < 7 * DAY) return new Date(ts).toLocaleDateString(undefined, { weekday: 'short' });
  return new Date(ts).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });
}

export function previewText(text, max = 64) {
  let out = String(text || '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/<[^>]*>/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' [image] ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > max) out = `${out.slice(0, max - 1)}…`;
  return out;
}

let toastTimer = null;
export function toast(message, level = 'info', timeout = 3200) {
  const single = document.getElementById('toast');
  if (single) {
    if (toastTimer) clearTimeout(toastTimer);
    const iconName = level === 'error' ? 'close' : level === 'warn' ? 'info' : 'check';
    single.innerHTML = `<span class="icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16">${ICON_PATHS[iconName] || ICON_PATHS.check}</svg></span><span></span>`;
    single.querySelector('span:last-child').textContent = message;
    single.classList.add('show');
    toastTimer = setTimeout(() => single.classList.remove('show'), timeout);
    return;
  }
  const root = document.getElementById('toast-root');
  if (!root) return;
  const node = el('div', { class: `toast ${level}`, role: 'status', text: message });
  root.append(node);
  setTimeout(() => {
    node.style.opacity = '0';
    node.style.transition = 'opacity .2s';
    setTimeout(() => node.remove(), 220);
  }, timeout);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    try {
      document.execCommand('copy');
      return true;
    } catch {
      return false;
    } finally {
      ta.remove();
    }
  }
}

/**
 * Generic modal. Returns handles so callers can update the body/footer or close.
 */
export function openModal({
  title,
  subtitle,
  body,
  footer,
  wide = false,
  onClose,
  headExtra = null,
  icon = null,
} = {}) {
  const root = document.getElementById('modal-root') || document.getElementById('modalRoot');
  if (!root) return { overlay: null, dialog: null, body: null, footer: null, close() {}, subtitle: null };
  root.innerHTML = '';
  const bodyEl = el('div', { class: 'modal-body' });
  if (body instanceof Node) bodyEl.append(body);
  else if (typeof body === 'string') bodyEl.innerHTML = body;

  const footerEl = el('div', { class: 'modal-foot' });
  if (footer instanceof Node) footerEl.append(footer);
  else if (typeof footer === 'string') footerEl.innerHTML = footer;
  if (footer === null) footerEl.hidden = true;

  const subtitleEl = el('div', { class: 'modal-sub', text: subtitle || '' });
  if (!subtitle) subtitleEl.hidden = true;

  const dialog = el('div', { class: `modal${wide ? ' wide' : ''}`, role: 'dialog', 'aria-modal': 'true' }, [
    el('div', { class: 'modal-head' }, [
      icon,
      el('div', { style: { flex: '1', minWidth: '0' } }, [
        el('div', { class: 'modal-title', text: title || '' }),
        subtitleEl,
      ]),
      headExtra,
      iconBtn('close', { title: 'Close', onClick: () => close() }),
    ]),
    bodyEl,
    footerEl,
  ]);

  const overlay = el('div', { class: 'modal-overlay' }, [dialog]);
  root.append(overlay);

  function onKey(event) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  }

  function close() {
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
    onClose?.();
  }

  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener('keydown', onKey, true);

  return { overlay, dialog, body: bodyEl, footer: footerEl, close, subtitle: subtitleEl };
}

export function confirmDialog(message, { title = 'Are you sure?', confirmLabel = 'Confirm', danger = false } = {}) {
  return new Promise((resolve) => {
    const footer = el('div', { style: { display: 'flex', gap: '8px' } }, [
      el('button', {
        class: 'btn',
        type: 'button',
        text: 'Cancel',
        onclick: () => {
          resolve(false);
          modal.close();
        },
      }),
      el('button', {
        class: `btn ${danger ? 'danger' : 'primary'}`,
        type: 'button',
        text: confirmLabel,
        onclick: () => {
          // Resolve before closing: close() also fires onClose, which resolves false.
          resolve(true);
          modal.close();
        },
      }),
    ]);
    const modal = openModal({
      title,
      body: el('p', { style: { margin: '0', fontSize: '13.5px', lineHeight: '1.6', color: '#555' }, text: message }),
      footer,
      onClose: () => resolve(false),
    });
  });
}

export function debounce(fn, delay = 250) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

export function scrollToBottom(node, smooth = false) {
  if (!node) return;
  node.scrollTo({ top: node.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

export function isNearBottom(node, threshold = 150) {
  if (!node) return true;
  return node.scrollHeight - node.scrollTop - node.clientHeight < threshold;
}

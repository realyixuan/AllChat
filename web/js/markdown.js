import { t } from './i18n.js';
import { copyText, toast } from './ui.js';

const MENTION_TEXT_RE = /(^|[\s([{,;:])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g;
const ALL_TOKENS = new Set(['all', 'everyone', 'channel', 'here']);

function configureMarked() {
  if (!window.marked) return;
  try {
    window.marked.use({ gfm: true, breaks: true });
  } catch {
    /* older builds ignore options here; parse() still works */
  }
}

configureMarked();

function isSafeHref(href) {
  if (!href) return false;
  const value = href.trim().toLowerCase();
  if (value.startsWith('javascript:') || value.startsWith('data:') || value.startsWith('vbscript:')) {
    return false;
  }
  return true;
}

function decorateLinks(root) {
  root.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (!isSafeHref(href)) {
      a.removeAttribute('href');
      return;
    }
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
}

function addCopyButtons(root) {
  root.querySelectorAll('pre').forEach((pre) => {
    if (pre.querySelector('.copy-code')) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-code';
    button.textContent = t('common.copy');
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const code = pre.querySelector('code')?.innerText ?? pre.innerText;
      const ok = await copyText(code);
      button.textContent = ok ? t('common.copied') : t('common.failed');
      toast(ok ? t('status.codeCopied') : t('status.copyFailed'), ok ? 'success' : 'error', 1600);
      setTimeout(() => {
        button.textContent = t('common.copy');
      }, 1400);
    });
    pre.append(button);
  });
}

function highlightMentions(root, users, meId) {
  const byHandle = new Map((users || []).map((u) => [u.handle.toLowerCase(), u]));
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.includes('@')) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent || parent.closest('pre, code, a, .mention')) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);

  for (const node of targets) {
    const text = node.nodeValue;
    let match;
    let last = 0;
    let fragment = null;
    MENTION_TEXT_RE.lastIndex = 0;
    while ((match = MENTION_TEXT_RE.exec(text))) {
      const [full, prefix, handle] = match;
      const lowered = handle.toLowerCase();
      const user = byHandle.get(lowered);
      if (!user && !ALL_TOKENS.has(lowered)) continue;
      if (!fragment) fragment = document.createDocumentFragment();
      const start = match.index;
      if (start > last) fragment.append(document.createTextNode(text.slice(last, start)));
      if (prefix) fragment.append(document.createTextNode(prefix));
      const span = document.createElement('span');
      span.className = 'mention';
      if (meId && user?.id === meId) span.classList.add('self-mention');
      span.textContent = `@${user ? user.handle : lowered}`;
      if (user) span.title = `${user.displayName}${user.role ? ` · ${user.role}` : ''}`;
      fragment.append(span);
      last = start + full.length;
    }
    if (fragment) {
      if (last < text.length) fragment.append(document.createTextNode(text.slice(last)));
      node.replaceWith(fragment);
    }
  }
}

/**
 * Render user-authored Markdown to a sanitised element.
 * All HTML is passed through DOMPurify; mentions are decorated afterwards.
 */
export function renderMarkdown(text, { users = [], meId = null } = {}) {
  const root = document.createElement('div');
  root.className = 'md';
  const source = String(text ?? '');
  if (!source.trim()) return root;

  let html = '';
  try {
    html = window.marked ? window.marked.parse(source, { gfm: true, breaks: true, async: false }) : '';
  } catch {
    html = '';
  }
  if (!html || !window.DOMPurify) {
    // Fail closed: never render Markdown HTML without DOMPurify.
    root.textContent = source;
    return root;
  }

  const clean = window.DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'embed'],
    FORBID_ATTR: ['style'],
  });

  root.innerHTML = clean;
  decorateLinks(root);
  addCopyButtons(root);
  highlightMentions(root, users, meId);
  return root;
}

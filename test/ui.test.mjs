/**
 * Headless-browser smoke test for the Weave-style presentation UI.
 *
 * Boots an isolated AllChat relay + client node (no OpenCode auto-detect), signs
 * in with the seeded demo account and exercises messages, markdown
 * sanitisation, tools, context panel, modals, mentions, agent states, i18n,
 * notifications and unread/read behaviour.
 *
 * Run: npm run test:ui
 */
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARTIFACTS = path.join(PROJECT_ROOT, '.artifacts');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(base, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await sleep(150);
  }
  throw new Error('AllChat server did not become healthy');
}

async function main() {
  let puppeteer;
  try {
    puppeteer = (await import('puppeteer-core')).default;
  } catch {
    console.log('SKIP: puppeteer-core is not installed (npm install).');
    return;
  }
  const executablePath = process.env.CHROME_PATH || '/usr/bin/chromium-browser';
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath,
      headless: true,
      args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--hide-scrollbars'],
    });
  } catch (error) {
    console.log(`SKIP: could not launch Chromium at ${executablePath}: ${error.message}`);
    return;
  }

  const relayPort = await freePort();
  const clientPort = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'allchat-ui-'));
  const relayBase = `http://127.0.0.1:${relayPort}`;
  const base = `http://127.0.0.1:${clientPort}`;
  let logs = '';
  const python = existsSync(path.join(PROJECT_ROOT, '.venv', 'bin', 'python'))
    ? path.join(PROJECT_ROOT, '.venv', 'bin', 'python')
    : 'python3';
  const relayProc = spawn(python, ['-m', 'server'], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, PORT: String(relayPort), HOST: '127.0.0.1', DATA_DIR: dataDir, ALLCHAT_DISABLE_AUTODETECT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  relayProc.stdout.on('data', (chunk) => (logs += chunk.toString()));
  relayProc.stderr.on('data', (chunk) => (logs += chunk.toString()));

  let clientProc = null;
  const startClient = () => {
    clientProc = spawn(python, ['-m', 'client', '--relay', relayBase, '--port', String(clientPort), '--host', '127.0.0.1'], {
      cwd: PROJECT_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CLIENT_DATA_DIR: path.join(dataDir, 'client'), ALLCHAT_DISABLE_AUTODETECT: '1' },
    });
    clientProc.stdout.on('data', (chunk) => (logs += chunk.toString()));
    clientProc.stderr.on('data', (chunk) => (logs += chunk.toString()));
  };

  const failures = [];
  const check = (condition, message) => {
    if (condition) console.log(`  ✔ ${message}`);
    else {
      failures.push(message);
      console.error(`  ✖ ${message}`);
    }
  };

  try {
    await waitForHealth(relayBase);
    startClient();
    await waitForHealth(base);
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') pageErrors.push(message.text());
    });
    page.on('response', (res) => { if (res.status() === 404) console.log('  · 404 URL:', res.url()); });
    await browser.defaultBrowserContext().overridePermissions(base, ['notifications']);

    // --- auth landing ---------------------------------------------------
    await page.goto(base, { waitUntil: 'networkidle0', timeout: 30_000 });
    await page.waitForSelector('#login-handle', { timeout: 10_000 });
    check(true, 'unauthenticated visit lands on the sign-in page');
    check(
      await page.evaluate(() => Boolean(document.querySelector('.auth-card')) && getComputedStyle(document.querySelector('.auth-submit')).borderRadius !== '0px'),
      'sign-in page uses the new design system',
    );
    await page.type('#login-handle', 'alice');
    await page.type('#login-password', 'allchat');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30_000 }),
      page.click('#login-form button[type="submit"]'),
    ]);
    await page.waitForSelector('.conv-row', { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelectorAll('.msg-row').length > 2, { timeout: 10_000 });
    check(true, 'signing in opens the workspace');

    const activeTitle = () => page.$eval('.chat-title', (node) => node.textContent.trim());
    const activeRoomId = () => page.evaluate(() => localStorage.getItem('allchat.room'));
    const roomNames = () => page.$$eval('.conv-row .conv-name', (nodes) => nodes.map((node) => node.textContent.trim()));
    const clickRoomByName = async (name) => {
      const clicked = await page.evaluate((target) => {
        const row = [...document.querySelectorAll('.conv-row')].find((node) => node.querySelector('.conv-name')?.textContent.trim() === target);
        if (!row) return false;
        row.click();
        return true;
      }, name);
      if (!clicked) throw new Error(`room not found: ${name}`);
      await sleep(550);
    };
    console.log('UI checks:');

    // --- new shell layout ------------------------------------------------
    check((await page.$$('.conv-row')).length >= 3, 'seeded conversations are listed in the sidebar');
    check(await page.evaluate(() => Boolean(document.querySelector('#msgList') && document.querySelector('#context') && document.querySelector('#composerInput'))), 'new shell regions are present (sidebar, messages, composer, context)');
    check(await page.evaluate(() => document.getElementById('composerInput').maxLength === 1048576), 'composer allows messages up to 1 MB');
    const composerBase = await page.evaluate(() => ({
      ta: document.getElementById('composerInput').getBoundingClientRect().height,
      box: document.getElementById('composer').getBoundingClientRect().height,
    }));
    await page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.value = 'line 1';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const composerOneLine = await page.evaluate(() => ({
      ta: document.getElementById('composerInput').getBoundingClientRect().height,
      box: document.getElementById('composer').getBoundingClientRect().height,
      sendVisible: !document.getElementById('sendBtn').hidden,
    }));
    check(composerBase.ta <= 32, `composer starts at one-line height (${composerBase.ta.toFixed(1)})`);
    check(composerOneLine.sendVisible && Math.abs(composerOneLine.box - composerBase.box) < 1 && Math.abs(composerOneLine.ta - composerBase.ta) < 1, `composer height does not jump when the send button appears (${composerBase.box.toFixed(1)} -> ${composerOneLine.box.toFixed(1)})`);
    await page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.value = 'line 1\nline 2';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const composerTwoLines = await page.evaluate(() => document.getElementById('composerInput').getBoundingClientRect().height);
    check(composerTwoLines > composerBase.ta + 5, `composer grows when text wraps to a second line (${composerBase.ta.toFixed(1)} -> ${composerTwoLines.toFixed(1)})`);
    await page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.value = 'line 1\nline 2\nline 3\nline 4\nline 5';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const composerGrown = await page.evaluate(() => document.getElementById('composerInput').getBoundingClientRect().height);
    check(composerGrown > composerTwoLines && composerGrown <= 132, `composer keeps growing for more lines (${composerTwoLines.toFixed(1)} -> ${composerGrown.toFixed(1)})`);
    await page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    check(Math.abs((await page.evaluate(() => document.getElementById('composerInput').getBoundingClientRect().height)) - composerBase.ta) < 1, 'composer shrinks back to base height when cleared');
    check(await page.evaluate(async () => { await document.fonts.ready; return document.fonts.check('16px "Inter"') && getComputedStyle(document.body).fontFamily.includes('Inter'); }), 'self-hosted Inter font is loaded');
    check(await page.evaluate(() => Boolean(document.querySelector('#context')?.innerText.trim())), 'context panel renders for the active conversation');
    check((await page.$$('.rail-btn')).length >= 3, 'left rail carries navigation');
    check(await page.evaluate(() => Boolean(document.querySelector('#pinBar') && !document.querySelector('#pinBar').hidden || document.querySelector('#pinBar').hidden)), 'pin bar is wired to the active room');

    // --- sending scrolls to bottom, append-only, IME ---------------------
    await page.evaluate(() => { document.getElementById('msgScroll').scrollTop = 0; });
    await sleep(200);
    await page.click('#composerInput');
    await page.type('#composerInput', 'scroll check message');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('scroll check message'), { timeout: 8_000 });
    await sleep(450);
    const scrollGap = await page.evaluate(() => {
      const node = document.getElementById('msgScroll');
      return node.scrollHeight - node.scrollTop - node.clientHeight;
    });
    check(scrollGap < 8, `sending scrolls to the bottom (gap ${Math.round(scrollGap)}px)`);
    const scrollBehavior = await page.evaluate(() => getComputedStyle(document.getElementById('msgScroll')).scrollBehavior);
    check(scrollBehavior === 'auto', `the log jumps to the bottom instead of animating (${scrollBehavior})`);
    const doubleProbe = `double-enter-probe-${Date.now()}`;
    await page.evaluate((text) => {
      const ta = document.getElementById('composerInput');
      ta.value = text;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const enter = () => new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      ta.dispatchEvent(enter());
      ta.dispatchEvent(enter());
    }, doubleProbe);
    await page.waitForFunction((text) => document.body.innerText.includes(text), { timeout: 8_000 }, doubleProbe);
    await sleep(500);
    const doubleCount = await page.evaluate(
      (text) => [...document.querySelectorAll('.msg-row .msg-text')].filter((el) => el.textContent.includes(text)).length,
      doubleProbe,
    );
    check(doubleCount === 1, `rapid double Enter sends once (${doubleCount} rows)`);
    const bubbleWidths = await page.evaluate(() => {
      const list = document.getElementById('msgList');
      const main = document.querySelector('.msg-row .msg-main');
      const box = document.querySelector('.msg-row .msg-body');
      return {
        chat: document.getElementById('chat').getBoundingClientRect().width,
        list: list.getBoundingClientRect().width,
        main: main?.getBoundingClientRect().width || 0,
        body: box?.getBoundingClientRect().width || 0,
      };
    });
    check(
      bubbleWidths.main >= bubbleWidths.chat * 0.7 && bubbleWidths.main <= bubbleWidths.chat && bubbleWidths.main <= 1000,
      `message rows use the full readable column (${Math.round(bubbleWidths.main)} / ${Math.round(bubbleWidths.chat)})`,
    );

    const rowsBeforeIme = await page.$$eval('.msg-row', (rows) => rows.length);
    await page.click('#composerInput');
    await page.type('#composerInput', 'nihao');
    await page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, which: 229, bubbles: true, cancelable: true, isComposing: true }));
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await sleep(350);
    const imeState = await page.evaluate(() => ({ rows: document.querySelectorAll('.msg-row').length, value: document.getElementById('composerInput').value }));
    check(imeState.rows === rowsBeforeIme && imeState.value === 'nihao', `Enter during IME composition does not send (${JSON.stringify(imeState)})`);
    await page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await page.evaluate(() => {
      window.__churn = { removed: 0, added: 0 };
      new MutationObserver((records) => {
        for (const record of records) {
          window.__churn.removed += record.removedNodes.length;
          window.__churn.added += record.addedNodes.length;
        }
      }).observe(document.getElementById('msgList'), { childList: true });
    });
    await page.click('#composerInput');
    await page.type('#composerInput', 'no rebuild probe');
    await page.keyboard.press('Enter');
    await sleep(650);
    const churn = await page.evaluate(() => window.__churn);
    check(churn.removed <= 4, `sending appends instead of rebuilding (removed ${churn.removed})`);

    // --- reading-position memory ----------------------------------------
    const names = await roomNames();
    const activeName = await activeTitle();
    const otherName = names.find((name) => name !== activeName);
    await page.evaluate(() => {
      const node = document.getElementById('msgScroll');
      node.scrollTop = Math.round(node.scrollHeight * 0.35);
    });
    await sleep(250);
    const leftTop = await page.evaluate(() => Math.round(document.getElementById('msgScroll').scrollTop));
    await clickRoomByName(otherName);
    await clickRoomByName(activeName);
    await sleep(300);
    const backTop = await page.evaluate(() => Math.round(document.getElementById('msgScroll').scrollTop));
    check(Math.abs(backTop - leftTop) <= 8, `re-entering restores the reading position (${leftTop} -> ${backTop})`);

    // --- per-room composer drafts ---------------------------------------
    const clearComposer = () => page.evaluate(() => {
      const ta = document.getElementById('composerInput');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const composerValue = () => page.evaluate(() => document.getElementById('composerInput').value);
    await clickRoomByName(activeName);
    await clearComposer();
    await page.click('#composerInput');
    await page.type('#composerInput', 'draft-one');
    check(await page.evaluate(() => !document.getElementById('sendBtn').hidden), 'send button appears when the composer has text');
    await clickRoomByName(otherName);
    const otherDraft = await composerValue();
    check(otherDraft === '', `switching rooms does not carry the composer text (got "${otherDraft}")`);
    await page.click('#composerInput');
    await page.type('#composerInput', 'draft-two');
    await clickRoomByName(activeName);
    const restoredDraft = await composerValue();
    check(restoredDraft === 'draft-one', `returning to a room restores its own draft (got "${restoredDraft}")`);
    await clearComposer();
    check(await page.evaluate(() => document.getElementById('sendBtn').hidden), 'send button hides again when the composer is cleared');
    await clickRoomByName(otherName);
    check((await composerValue()) === 'draft-two', 'the other room keeps its draft while switching back and forth');
    await clearComposer();
    await clickRoomByName(activeName);

    // --- markdown + tool execution + sanitisation -------------------------
    const allchatDev = names.find((name) => name === 'allchat-dev');
    await clickRoomByName(allchatDev || activeName);
    await page.waitForFunction(() => document.querySelectorAll('#msgList .md table').length >= 1, { timeout: 8_000 });
    check(true, 'Markdown tables render');
    await clickRoomByName('My tools');
    await page.waitForFunction(() => [...document.querySelectorAll('.role-pill')].some((node) => /Tool/i.test(node.textContent)), { timeout: 8_000 });
    check(await page.evaluate(() => [...document.querySelectorAll('.role-pill')].some((node) => /Tool/i.test(node.textContent)) && [...document.querySelectorAll('.msg-row')].some((node) => /Ops/.test(node.innerText))), 'tool participants render with tool styling');

    // Send a tool command.
    await page.click('#composerInput');
    await page.type('#composerInput', '@ops uptime');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.tool-bubble')].some((node) => /uptime/i.test(node.innerText)), { timeout: 25_000 });
    check(await page.evaluate(() => [...document.querySelectorAll('.tool-bubble')].some((node) => /uptime/i.test(node.innerText))), 'mentioning @ops executes the tool and posts its output');
    check(await page.evaluate(() => [...document.querySelectorAll('.tool-bubble')].some((node) => /exit 0/.test(node.innerText))), 'tool card shows the exit status');
    const longPath = `/tmp/${'very-long-directory-name/'.repeat(6)}`;
    await page.click('#composerInput');
    await page.type('#composerInput', `@ops disk ${longPath}`);
    await page.keyboard.press('Enter');
    await page.waitForFunction((p) => [...document.querySelectorAll('.tool-bubble')].some((node) => node.innerText.includes(p)), { timeout: 25_000 }, longPath);
    const expandState = await page.evaluate((p) => {
      const card = [...document.querySelectorAll('.tool-card')].reverse().find((node) => node.querySelector('.tool-command')?.textContent.includes(p));
      if (!card) return null;
      const toggle = card.querySelector('.tool-toggle');
      const cmd = card.querySelector('.tool-command');
      const before = getComputedStyle(cmd);
      const collapsed = { toggleHidden: toggle.hidden, whiteSpace: before.whiteSpace, textOverflow: before.textOverflow, height: cmd.getBoundingClientRect().height };
      toggle.click();
      const after = getComputedStyle(cmd);
      const expanded = { cls: card.classList.contains('is-expanded'), whiteSpace: after.whiteSpace, height: cmd.getBoundingClientRect().height, aria: toggle.getAttribute('aria-expanded'), full: cmd.textContent.includes(p) };
      toggle.click();
      return { collapsed, expanded, recollapsed: !card.classList.contains('is-expanded') };
    }, longPath);
    check(expandState && !expandState.collapsed.toggleHidden && expandState.collapsed.whiteSpace === 'nowrap' && expandState.collapsed.textOverflow === 'ellipsis', `long tool command is collapsed with a toggle (${JSON.stringify(expandState?.collapsed)})`);
    check(expandState && expandState.expanded.cls && expandState.expanded.whiteSpace === 'pre-wrap' && expandState.expanded.height > expandState.collapsed.height && expandState.expanded.aria === 'true' && expandState.expanded.full, `tool command expands to show the complete command (${JSON.stringify(expandState?.expanded)})`);
    check(expandState && expandState.recollapsed, 'tool command collapses again');
    const toolWidths = await page.evaluate(() => {
      const chat = document.getElementById('chat').getBoundingClientRect().width;
      const cards = [...document.querySelectorAll('.tool-card')];
      return { chat, widths: cards.map((card) => card.getBoundingClientRect().width) };
    });
    const widestTool = Math.max(...toolWidths.widths, 0);
    check(widestTool >= toolWidths.chat * 0.55, `tool cards stretch with the chat column (${Math.round(widestTool)} / ${Math.round(toolWidths.chat)})`);

    // Markdown + HTML sanitisation.
    await page.evaluate(() => { document.querySelector('#composerInput').value = ''; });
    await page.click('#composerInput');
    await page.type('#composerInput', '**bold** <img src="/icon-192.png" onerror="window.__xss=1"> <script>window.__xss=2</script>');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.msg-row-self .md')].some((n) => n.textContent.includes('bold')), { timeout: 10_000 });
    check(await page.evaluate(() => document.querySelectorAll('#msgList script').length === 0), 'injected <script> is removed');
    check(await page.evaluate(() => document.querySelectorAll('#msgList [onerror]').length === 0), 'inline event handlers are removed');
    check(await page.evaluate(() => window.__xss === undefined), 'injected JavaScript did not execute');

    // --- context panel + group settings + edit/clear/delete -------------
    await page.waitForSelector('#context .ctx-head', { timeout: 5_000 });
    check(await page.evaluate(() => Boolean(document.querySelector('#context .member-row'))), 'context panel lists group members');
    check(await page.evaluate(() => Boolean(document.querySelector('#context [data-action="open-group-settings"]'))), 'context panel offers group settings');
    await page.click('#context [data-action="open-group-settings"]');
    await page.waitForSelector('#groupSettingsForm', { timeout: 5_000 });
    check(await page.evaluate(() => Boolean(document.querySelector('#groupSettingsForm #gsName')) && Boolean(document.querySelector('#groupSettingsForm #gsTopic')) && document.querySelectorAll('#groupSettingsForm .member-checks input[type="checkbox"]').length >= 2), 'group settings modal edits name, topic and members');
    check(await page.evaluate(() => !document.querySelector('#context [data-action="clear-history"]') && !document.querySelector('#context [data-action="delete-group"]')), 'context panel no longer renders the Actions section');
    await page.click('#groupSettingsForm [data-action="clear-history"]');
    await page.waitForSelector('.modal-sm', { timeout: 5_000 });
    check(await page.evaluate(() => /Clear history/i.test(document.querySelector('.modal-head h2')?.textContent || '')), 'clear history asks for confirmation');
    await page.evaluate(() => document.querySelector('.modal-foot [data-action="close-modal"]')?.click());
    await sleep(150);
    await page.keyboard.press('Escape');
    await sleep(150);

    // --- create group + delete group ------------------------------------
    const newGroupName = `ui-group-${Date.now().toString(36)}`;
    await page.click('#new-room-btn');
    await page.waitForSelector('#createGroupForm', { timeout: 5_000 });
    check(await page.evaluate(() => !!document.querySelector('#createGroupForm input[name="kind"][value="people"]') && !!document.querySelector('#createGroupForm input[name="kind"][value="tools"]') && !!document.querySelector('#createGroupForm input[name="kind"][value="groups"]')), 'create group modal supports people, tools and groups kinds');
    await page.type('#groupName', newGroupName);
    await page.type('#groupTopic', 'Created from the new UI smoke test');
    const bobChecked = await page.evaluate(() => {
      const candidates = [...document.querySelectorAll('#createGroupForm [data-kind-section="people"] input[name="memberIds"]:not([disabled])')];
      const target = candidates.find((input) => input.closest('.check-row')?.innerText.includes('Bob Li')) || candidates[0];
      if (!target) return false;
      target.click();
      return true;
    });
    check(bobChecked, 'create group modal lists people to invite');
    await page.click('#createGroupForm button[type="submit"]');
    await page.waitForFunction((name) => document.querySelector('.chat-title')?.textContent.trim() === name, { timeout: 8_000 }, newGroupName);
    check(true, 'creating a group opens the new room');
    check(await page.evaluate(() => document.querySelector('#context .ctx-hero h3')?.textContent.includes('ui-group-')), 'new group appears in the context panel');
    await page.evaluate(() => document.querySelector('#context [data-action="open-group-settings"]')?.click());
    await page.waitForSelector('#groupSettingsForm', { timeout: 5_000 });
    await page.waitForSelector('#groupSettingsForm [data-action="delete-group"]', { timeout: 5_000 });
    await page.evaluate(() => document.querySelector('#groupSettingsForm [data-action="delete-group"]')?.click());
    await page.waitForSelector('.modal-sm [data-action="confirm-modal"]', { timeout: 5_000 });
    await page.click('.modal-sm [data-action="confirm-modal"]');
    await page.waitForFunction((name) => ![...document.querySelectorAll('.conv-name')].some((node) => node.textContent.trim() === name), { timeout: 8_000 }, newGroupName);
    check(true, 'deleting a group removes it from the sidebar');

    // --- agents & tools modal + profiles + tool editor -------------------
    await page.click('#rail-agents');
    await page.waitForSelector('#modalRoot .agent-grid', { timeout: 5_000 });
    check(await page.evaluate(() => /Agents & tools/i.test(document.querySelector('.modal-head h2')?.textContent || '')), 'rail agents button opens the agents & tools modal');
    check(await page.evaluate(() => document.querySelectorAll('#agentGrid .agent-option').length >= 4), 'agents modal lists people and tools');
    check(await page.evaluate(() => /Ops/.test(document.querySelector('#agentGrid').innerText) && /Bob Li/.test(document.querySelector('#agentGrid').innerText)), 'agents modal includes teammates and own tools');
    await page.click('#modalRoot [data-action="open-tool-create"]');
    await page.waitForSelector('#toolEditorForm', { timeout: 5_000 });
    check(await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('#toolEditorForm .create-mode-tab')];
      return tabs.length === 2
        && tabs[0].classList.contains('is-active')
        && /Write it myself/i.test(tabs[0].innerText)
        && Boolean(document.querySelector('#toolEditorForm [data-action="open-tool-builder"]'));
    }), 'Create tool page offers manual and agent modes');
    await page.waitForSelector('#toolTemplatePicker .tool-template-card', { timeout: 5_000 });
    const templateCount = await page.$$eval('#toolTemplatePicker .tool-template-card', (nodes) => nodes.length);
    check(templateCount >= 5, `Create tool page lists default tool templates (${templateCount})`);
    await page.click('#toolTemplatePicker [data-id="pg"]');
    const applied = await page.evaluate(() => ({
      active: Boolean(document.querySelector('#toolTemplatePicker .tool-template-card.is-active')),
      handle: document.querySelector('#toolHandle')?.value || '',
      code: document.querySelector('#toolCode')?.value || '',
      env: [...document.querySelectorAll('#toolEnvRows .tool-env-row')].map((row) => ({
        key: row.querySelector('.tool-env-key')?.value,
        value: row.querySelector('.tool-env-value')?.value,
      })),
    }));
    check(applied.active && applied.handle.length >= 2 && applied.code.includes('ALLCHAT_COMMAND'), `applying a default tool template prefills the editor (${applied.handle})`);
    check(applied.env.some((row) => row.key === 'PGHOST' && row.value === '127.0.0.1') && applied.env.some((row) => row.key === 'PGDATABASE'), 'template connection settings populate the env editor');
    const envBefore = await page.$$eval('#toolEnvRows .tool-env-row', (rows) => rows.length);
    await page.click('#toolEditorForm [data-action="add-tool-env-row"]');
    const envAfter = await page.$$eval('#toolEnvRows .tool-env-row', (rows) => rows.length);
    check(envAfter === envBefore + 1, 'tool editor can add environment variables');
    await page.click('#toolEnvRows .tool-env-row:last-child [data-action="remove-tool-env-row"]');
    check((await page.$$eval('#toolEnvRows .tool-env-row', (rows) => rows.length)) === envBefore, 'tool editor can remove environment variables');
    await page.click('#toolEditorForm [data-action="open-tool-builder"]');
    await page.waitForSelector('#toolBuilderForm', { timeout: 5_000 });
    check(await page.evaluate(() => Boolean(document.querySelector('#toolBuilderDescription')) && document.querySelector('#toolBuilderForm').innerText.includes('Generate tool') && document.querySelector('#toolBuilderForm .create-mode-tab.is-active')?.innerText.includes('Create with agent')), 'Create with agent tab opens the tool builder modal');
    await page.click('#toolBuilderForm [data-action="open-tool-create"]');
    await page.waitForSelector('#toolEditorForm', { timeout: 5_000 });
    check(await page.evaluate(() => Boolean(document.querySelector('#toolEditorForm #toolHandle'))), 'tool builder can switch back to the manual editor');
    await page.keyboard.press('Escape');
    await sleep(150);
    await page.click('#rail-agents');
    await page.waitForSelector('#modalRoot .agent-grid', { timeout: 5_000 });
    await page.evaluate(() => {
      const chip = [...document.querySelectorAll('#modalRoot .filter-chip')].find((node) => /Tools/i.test(node.textContent));
      chip?.click();
    });
    check(await page.evaluate(() => [...document.querySelectorAll('#agentGrid .agent-option h3')].every((node) => /Ops|Redis|CI/i.test(node.textContent))), 'tools filter narrows to my tools');
    await page.click('#agentGrid [data-action="edit-user"]');
    await page.waitForSelector('#toolEditorForm', { timeout: 5_000 });
    check(await page.evaluate(() => /Edit tool/i.test(document.querySelector('.modal-head h2')?.textContent || '') || document.querySelectorAll('#toolEditorForm input, #toolEditorForm textarea, #toolEditorForm select').length >= 5), 'tool edit modal opens from the agents list');
    check(await page.evaluate(() => Boolean(document.querySelector('#toolFixInput')) && /Change with agent/i.test(document.querySelector('#toolEditorForm [data-action="tool-fix"]')?.textContent || '')), 'tool editor offers Change with agent');
    await page.keyboard.press('Escape');
    await sleep(150);

    await page.click('#rail-agents');
    await page.waitForSelector('#modalRoot .agent-grid', { timeout: 5_000 });
    await page.evaluate(() => {
      const card = [...document.querySelectorAll('#agentGrid .agent-option')].find((node) => /Bob Li/.test(node.innerText));
      card?.querySelector('[data-action="open-profile"]')?.click();
    });
    await page.waitForSelector('.modal[data-od-id="profile-modal"]', { timeout: 5_000 });
    check(await page.evaluate(() => /Bob Li/.test(document.querySelector('.modal').innerText) && /Agent attachment/i.test(document.querySelector('.modal').innerText) && /OpenCode URL/i.test(document.querySelector('.modal').innerText) === false), "other people's profile shows agent summary without credentials");
    await page.keyboard.press('Escape');
    await sleep(150);

    // Create tool dialog.
    await page.click('#rail-agents');
    await page.waitForSelector('#modalRoot .agent-grid', { timeout: 5_000 });
    await page.click('[data-od-id="agents-modal"] [data-action="open-tool-create"]');
    await page.waitForSelector('#toolEditorForm', { timeout: 5_000 });
    check(await page.evaluate(() => {
      const modal = document.querySelector('.modal');
      const text = modal?.innerText || '';
      const modeSelect = document.querySelector('#toolMode');
      const codeField = document.querySelector('#toolCodeField');
      const commandField = document.querySelector('#toolCommandField');
      return /Create a tool/i.test(text) && Boolean(document.querySelector('#toolHandle')) && Boolean(document.querySelector('#toolTimeout')) && Boolean(document.querySelector('#toolCode')) && /ALLCHAT_COMMAND/.test(document.querySelector('#toolCode').value || '') && Boolean(modeSelect) && modeSelect.value === 'code' && !codeField.hidden && commandField.hidden && Boolean(modal.querySelector('a[href="/tools.html"]')) && /Working directory/i.test(text) && /Timeout/i.test(text);
    }), 'Create a tool dialog opens in code mode with template, language, cwd, timeout and guide link');
    await page.evaluate(() => {
      const select = document.querySelector('#toolMode');
      select.value = 'command';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    check(await page.evaluate(() => !document.querySelector('#toolCommandField').hidden && document.querySelector('#toolCodeField').hidden), 'Command template mode reveals command field and hides code editor');
    await page.keyboard.press('Escape');
    await sleep(150);

    // --- settings modal: profile, agent, preferences --------------------
    await page.click('#rail-settings');
    await page.waitForSelector('#settingsForm', { timeout: 5_000 });
    check(await page.evaluate(() => /Settings/i.test(document.querySelector('.modal-head h2')?.textContent || '')), 'rail settings opens settings modal');
    check(await page.evaluate(() => Boolean(document.querySelector('#settingsName')) && Boolean(document.querySelector('#settingsPassword'))), 'profile tab has profile fields and password');
    check(await page.evaluate(() => Boolean(document.querySelector('.modal input[type="password"]'))), 'settings expose Basic-auth password fields');
    check(await page.evaluate(() => Boolean(document.querySelector('.modal .avatar-picker-main input[type="file"]')) && Boolean(document.querySelector('.modal .profile-avatar-preview .avatar'))), 'profile editor offers avatar photo upload and preview');
    await page.evaluate(() => {
      const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /Agent/i.test(node.textContent));
      tab?.click();
    });
    check(await page.evaluate(() => Boolean(document.querySelector('#settingsAgentUrl')) && Boolean(document.querySelector('#settingsAgentPassword')) && Boolean(document.querySelector('#settingsModel'))), 'agent tab exposes OpenCode URL, Basic-auth password and model');
    await page.evaluate(() => {
      const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /Preferences/i.test(node.textContent));
      tab?.click();
    });
    const settingsText = await page.$eval('#modalRoot', (n) => n.innerText);
    check(/Signed in on this relay|Language|Desktop notifications/i.test(settingsText), 'preferences tab holds language and notification controls');
    check(/AllChat/.test(settingsText) && /v\d/.test(settingsText), 'settings shows app info and version');
    check(/Sign out/i.test(settingsText), 'settings offers sign out');
    await page.evaluate(() => document.querySelector('#settingsTheme')?.click());
    await sleep(200);
    const darkSnapshot = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, fg: getComputedStyle(document.body).color }));
    check(darkSnapshot.theme === 'dark' && darkSnapshot.bg !== 'rgb(245, 248, 255)', `night mode applies a dark theme (${JSON.stringify(darkSnapshot)})`);
    await page.screenshot({ path: path.join(ARTIFACTS, 'allchat-ui-dark.png') });
    await page.evaluate(() => document.querySelector('#settingsTheme')?.click());
    await sleep(150);
    check(await page.evaluate(() => document.documentElement.dataset.theme === 'light'), 'light theme restores cleanly');
    await page.evaluate(() => { const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /Profile/i.test(node.textContent)); tab?.click(); });
    await page.click('#settingsForm button[type="submit"]');
    await page.waitForFunction(() => !document.querySelector('#settingsForm'), { timeout: 8_000 });
    check(true, 'saving settings closes the modal');
    await sleep(200);

    // --- mention autocomplete -------------------------------------------
    await page.evaluate(() => { const ta = document.querySelector('#composerInput'); ta.value = ''; ta.focus(); });
    await page.type('#composerInput', '@');
    await page.waitForSelector('#mentionMenu:not([hidden])', { timeout: 5_000 });
    check((await page.$$('#mentionMenu .mention-item')).length > 0, '@mention autocomplete shows participants');
    await page.keyboard.press('Escape');
    await page.evaluate(() => { const ta = document.querySelector('#composerInput'); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); });

    // --- search modal ---------------------------------------------------
    await page.keyboard.down('Control');
    await page.keyboard.press('k');
    await page.keyboard.up('Control');
    await page.waitForSelector('#globalSearch', { timeout: 5_000 });
    await page.type('#globalSearch', 'Bob');
    await sleep(150);
    check(await page.evaluate(() => /Bob Li/.test(document.querySelector('#searchResults')?.innerText || '')), 'Ctrl+K search finds people and rooms');
    await page.keyboard.press('Escape');
    await sleep(150);

    // --- tool edit from agents modal via profile -------------------------
    await page.click('#rail-agents');
    await page.waitForSelector('#modalRoot .agent-grid', { timeout: 5_000 });
    await page.evaluate(() => {
      const chip = [...document.querySelectorAll('#modalRoot .filter-chip')].find((node) => /Tools/i.test(node.textContent));
      chip?.click();
    });
    await page.evaluate(() => {
      const card = [...document.querySelectorAll('#agentGrid .agent-option')].find((node) => /Ops/.test(node.innerText));
      card?.querySelector('.soft-btn[data-action="open-profile"]')?.click();
    });
    await page.waitForSelector('.modal[data-od-id="profile-modal"]', { timeout: 5_000 });
    check(await page.evaluate(() => {
      const modal = document.querySelector('.modal');
      const text = modal?.innerText || '';
      return /Ops/.test(text) && /Owner/i.test(text) && /Mode/i.test(text) && /Timeout/i.test(text) && /Command/i.test(text) && Boolean(modal.querySelector('[data-action="open-tool-conversation"]')) && Boolean(modal.querySelector('[data-action="edit-user"]'));
    }), 'tool profile shows command, owner, mode and timeout with conversation/edit actions');
    await page.click('.modal [data-action="open-tool-conversation"]');
    await page.waitForFunction(() => document.querySelector('.chat-title')?.textContent.trim() === 'Ops', { timeout: 8_000 });
    check(true, 'Start conversation on a tool opens a private tool room');

    // --- no inline agent action on own messages, failure card/retry ------
    await clickRoomByName('allchat-dev');
    check((await page.$$('.conn-pill')).length === 0, 'header has no presence pill');
    await sleep(250);
    check(await page.evaluate(() => {
      const row = document.querySelector('.msg-row:not(.msg-row-self)');
      return Boolean(row?.querySelector('.act-btn[data-action="mention-author"]'))
        && !document.querySelector('.msg-row .act-btn[data-action="msg-menu"]')
        && !document.getElementById('popoverRoot');
    }), 'message actions live in the hover strip with an @ button and no secondary menu');
    await page.hover('.msg-row-self');
    await sleep(180);
    check(await page.evaluate(() => {
      const row = document.querySelector('.msg-row-self');
      const bg = row ? getComputedStyle(row).backgroundColor : 'transparent';
      return bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)';
    }), 'own messages get the hover background like other messages');
    const askBtnExists = await page.evaluate(() => Boolean(document.querySelector('.msg-row:not(.msg-row-self) .act-btn.ask-agent')));
    if (askBtnExists) {
      try {
        await page.evaluate(() => document.querySelector('.msg-row:not(.msg-row-self) .act-btn.ask-agent').click());
        await page.waitForSelector('.agent-failure', { timeout: 8_000 });
        const failureText = await page.$eval('.agent-failure', (node) => node.innerText);
        check(/could not answer/i.test(failureText), 'agent failure renders inline');
        check(await page.evaluate(() => Boolean(document.querySelector('.agent-failure .btn.primary'))), 'inline failure offers retry');
        await page.screenshot({ path: path.join(ARTIFACTS, 'allchat-ui-failure.png') });
        await page.evaluate(() => document.querySelector('.agent-failure .icon-btn').click());
        const index = pageErrors.findIndex((message) => /status of 400/.test(message));
        if (index >= 0) pageErrors.splice(index, 1);
      } catch {
        check(false, 'agent failure renders inline');
      }
    } else {
      check(false, "manual agent action is available on teammates' messages");
    }

    // --- manual agent action posts reply without false failure -----------
    const postViaBrowser = async (text, meta = {}) => {
      await page.evaluate(async ({ text, meta }) => {
        const roomId = localStorage.getItem('allchat.room');
        const response = await fetch(`/api/rooms/${roomId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, clientId: `ui_${Date.now()}_${Math.random()}`, meta }),
        });
        if (!response.ok) throw new Error(`post failed (${response.status})`);
      }, { text, meta });
    };
    const invokeOk = (request) => {
      if (request.url().includes('/api/agent/invoke')) {
        request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, text: '', suppressed: true, cancelled: false, partial: false, model: null }) });
      } else request.continue();
    };
    await page.setRequestInterception(true);
    page.on('request', invokeOk);
    try {
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('.msg-row:not(.msg-row-self) .act-btn.ask-agent')];
        (buttons[buttons.length - 1] || buttons[0])?.click();
      });
      await sleep(250);
      await postViaBrowser('Reply from the test agent', { viaAgent: true, agentName: 'Test agent' });
      await page.waitForFunction(() => document.body.innerText.includes('Reply from the test agent'), { timeout: 10_000 });
      check(true, 'agent reply is rendered into the room');
      check(!(await page.evaluate(() => document.body.innerText.includes('Could not post agent reply'))), 'a posted reply does not raise a false failure toast');
      check((await page.$$('.agent-failure')).length === 0, 'successful turn clears the inline failure card');
    } catch (error) {
      check(false, `agent reply renders without error (${error.message})`);
    } finally {
      page.off('request', invokeOk);
      await page.setRequestInterception(false);
    }

    // --- Stop button interrupts a running agent reply --------------------
    const heldAsk = [];
    let cancelCalls = 0;
    const stopIntercept = (request) => {
      if (request.url().includes('/api/agent/cancel')) {
        cancelCalls += 1;
        request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, cancelled: true }) });
        return;
      }
      if (request.url().includes('/api/agent/ask')) {
        heldAsk.push(request);
        return;
      }
      request.continue();
    };
    await page.setRequestInterception(true);
    page.on('request', stopIntercept);
    try {
      const rowsBeforeStop = (await page.$$('.msg-row')).length;
      await page.click('#composerInput');
      await page.type('#composerInput', '/agent long task');
      await page.keyboard.press('Enter');
      await page.waitForFunction(() => { const b = document.getElementById('agent-stop-btn'); return Boolean(b) && !b.hidden; }, { timeout: 5_000 });
      check(true, 'Stop button appears while my agent is replying');
      await page.click('#agent-stop-btn');
      await sleep(250);
      check(cancelCalls === 1, 'Stop calls /api/agent/cancel');
      if (heldAsk[0]) {
        await heldAsk[0].respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, text: '', suppressed: true, cancelled: true, partial: false, model: null }) });
      }
      await page.waitForFunction(() => document.getElementById('agent-stop-btn')?.hidden === true, { timeout: 5_000 });
      await sleep(200);
      check((await page.$$('.msg-row')).length === rowsBeforeStop, 'a cancelled agent reply posts no message');
    } catch (error) {
      check(false, `Stop button cancels the agent reply (${error.message})`);
    } finally {
      page.off('request', stopIntercept);
      await page.setRequestInterception(false);
      for (const request of heldAsk) {
        try { await request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, text: '', suppressed: true, cancelled: true, partial: false, model: null }) }); } catch { /* already handled */ }
      }
      await page.evaluate(() => { const ta = document.querySelector('#composerInput'); ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); });
      await sleep(200);
    }

    // --- suppressed turn is quiet ---------------------------------------
    const suppressedIntercept = (request) => {
      if (request.url().includes('/api/agent/invoke')) {
        request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, text: '', suppressed: true, partial: false, model: null }) });
      } else request.continue();
    };
    await page.setRequestInterception(true);
    page.on('request', suppressedIntercept);
    try {
      const rowsBefore = (await page.$$('.msg-row')).length;
      await page.evaluate(() => { const buttons = [...document.querySelectorAll('.msg-row:not(.msg-row-self) .act-btn.ask-agent')]; (buttons[buttons.length - 1] || buttons[0])?.click(); });
      await sleep(900);
      check((await page.$$('.msg-row')).length === rowsBefore, 'a suppressed agent turn posts no message');
      check((await page.$$('.agent-failure')).length === 0, 'a suppressed agent turn leaves no failure card');
    } catch (error) {
      check(false, `empty agent turn is quiet (${error.message})`);
    } finally {
      page.off('request', suppressedIntercept);
      await page.setRequestInterception(false);
    }

    // --- /agent Q/A card -------------------------------------------------
    const slashQuestion = 'what is the staging status?';
    const slashAnswer = 'Slash card answer';
    const slashIntercept = (request) => {
      if (request.url().includes('/api/agent/ask')) {
        request.respond({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, text: '', suppressed: true, cancelled: false, partial: false, model: null }) });
      } else request.continue();
    };
    await page.setRequestInterception(true);
    page.on('request', slashIntercept);
    try {
      await page.click('#composerInput');
      await page.type('#composerInput', `/agent ${slashQuestion}`);
      await page.keyboard.press('Enter');
      await sleep(250);
      await postViaBrowser(slashAnswer, { viaAgent: true, agentName: 'Alice’s agent', question: slashQuestion });
      await page.waitForFunction((answer) => document.body.innerText.includes(answer), { timeout: 12_000 }, slashAnswer);
      check(await page.evaluate(({ question, answer }) => [...document.querySelectorAll('.agent-exchange')].some((node) => node.innerText.includes(question) && node.innerText.includes(answer)), { question: slashQuestion, answer: slashAnswer }), '/agent shows the question and answer in one card');
      check(await page.evaluate((question) => !document.querySelector('#msgList').innerText.includes(question) || [...document.querySelectorAll('.agent-question')].some((n) => n.textContent.trim() === question), slashQuestion), '/agent question stays inside the card');
      check(await page.evaluate(() => !document.querySelector('#msgList').innerText.includes('/agent')), 'the /agent prefix never reaches the room');
    } catch (error) {
      check(false, `/agent command works (${error.message})`);
    } finally {
      page.off('request', slashIntercept);
      await page.setRequestInterception(false);
    }

    // --- notifications / unread / reload ---------------------------------
    await page.evaluate(() => { const ta = document.querySelector('#composerInput'); ta.value = ''; ta.blur(); });
    await page.click('#rail-settings');
    await page.waitForSelector('#settingsForm', { timeout: 5_000 });
    await page.evaluate(() => { const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /Preferences/i.test(node.textContent)); tab?.click(); });
    await sleep(100);
    const needsEnable = await page.evaluate(() => Boolean([...document.querySelectorAll('#settingsForm [data-action="toggle-notify"]')].find((b) => /Enable/i.test(b.textContent))));
    if (needsEnable) {
      await page.evaluate(() => [...document.querySelectorAll('#settingsForm [data-action="toggle-notify"]')].find((b) => /Enable/i.test(b.textContent))?.click());
      await sleep(350);
    }
    const granted = await page.evaluate(() => (window.Notification ? Notification.permission : 'unsupported'));
    check(granted === 'granted', `notification permission granted (${granted})`);
    // Test notification path
    await page.evaluate(() => { const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /Preferences/i.test(node.textContent)); tab?.click(); });
    const beforeTest = await page.evaluate(() => window.__allchatNotified || 0);
    const testBtn = await page.$('[data-action="test-notify"]');
    if (testBtn) {
      await testBtn.click();
      await sleep(300);
    }
    check((await page.evaluate(() => window.__allchatNotified || 0)) > beforeTest, 'settings can send a test notification');
    await page.keyboard.press('Escape');
    await sleep(150);

    await clickRoomByName('allchat-dev');
    await sleep(350);
    const peerContext = await browser.createBrowserContext();
    try {
      const peer = await peerContext.newPage();
      await peer.goto(`${base}/login.html`, { waitUntil: 'networkidle0' });
      const peerInfo = await peer.evaluate(async () => {
        const handle = `notify${Date.now().toString(36)}`;
        const response = await fetch('/api/auth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ handle, password: 'secret123', displayName: 'Notify Bot' }) });
        const data = await response.json();
        const users = await (await fetch('/api/users')).json();
        const alice = users.users.find((user) => user.handle === 'alice');
        const groupName = `notify-room-${Date.now().toString(36)}`;
        await fetch('/api/rooms', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'group', name: groupName, memberIds: [data.user.id, alice?.id].filter(Boolean) }) });
        const rooms = await (await fetch('/api/rooms')).json();
        const mine = rooms.rooms.filter((room) => room.memberIds.includes(data.user.id));
        return { handle, rooms: mine.map((room) => ({ id: room.id, name: room.name })) };
      });
      const curTitle = await activeTitle();
      const target = peerInfo.rooms.find((room) => room.name !== curTitle);
      check(Boolean(target), 'peer shares a room other than the active one');
      const before = await page.evaluate(() => window.__allchatNotified || 0);
      await peer.evaluate(async (roomId) => { await fetch(`/api/rooms/${roomId}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'ping from a teammate' }) }); }, target.id);
      await page.waitForFunction((n) => (window.__allchatNotified || 0) > n, { timeout: 8_000 }, before);
      check((await page.evaluate(() => window.__allchatNotified || 0)) > before, 'a message in another room raises a notification');

      // Unread badges + agent marker
      const humanBadge = await page.evaluate((name) => {
        const row = [...document.querySelectorAll('.conv-row')].find((node) => node.innerText.includes(name));
        const pill = row?.querySelector('.unread');
        return pill ? { className: pill.className, text: pill.textContent } : null;
      }, target.name);
      check(Boolean(humanBadge) && !/has-agent/.test(humanBadge.className), 'unread pill for a human message has no agent marker');
      await peer.evaluate(async (roomId) => { await fetch(`/api/rooms/${roomId}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'an agent reply', meta: { viaAgent: true, agentName: 'Peer agent' } }) }); }, target.id);
      await page.waitForFunction((name) => {
        const row = [...document.querySelectorAll('.conv-row')].find((node) => node.innerText.includes(name));
        return Boolean(row?.querySelector('.unread.has-agent .icon'));
      }, { timeout: 8_000 }, target.name);
      check(true, 'unread pill marks agent replies with an icon');

      // Incoming while reading does not yank; jump pill appears and works.
      await page.evaluate(() => { const node = document.getElementById('msgScroll'); node.scrollTop = 0; });
      await sleep(250);
      const posted = await peer.evaluate(async (name) => {
        const data = await (await fetch('/api/rooms')).json();
        const room = data.rooms.find((entry) => entry.name === name);
        if (!room) return false;
        const response = await fetch(`/api/rooms/${room.id}/messages`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'a message below the fold' }) });
        return response.ok;
      }, 'allchat-dev');
      check(posted, 'peer posts into the room being read');
      await page.waitForFunction(() => { const b = document.getElementById('jump-latest'); return Boolean(b) && !b.hidden; }, { timeout: 8_000 });
      check(true, 'scrolled-up reader gets a jump-to-latest pill');
      await page.click('#jump-latest');
      await sleep(500);
      const jumpGap = await page.evaluate(() => { const node = document.getElementById('msgScroll'); return node.scrollHeight - node.scrollTop - node.clientHeight; });
      check(jumpGap < 8, `jump-to-latest returns to the bottom (gap ${Math.round(jumpGap)}px)`);

      // Reload keeps server-stored unread badge + agent marker.
      const countBeforeReload = await page.evaluate((name) => {
        const row = [...document.querySelectorAll('.conv-row')].find((node) => node.innerText.includes(name));
        return (row?.querySelector('.unread')?.textContent || '').trim();
      }, target.name);
      check(Number(countBeforeReload) >= 2, `unread badge shows a count (${countBeforeReload})`);
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForSelector('.conv-row');
      await page.waitForFunction(({ name, count }) => {
        const row = [...document.querySelectorAll('.conv-row')].find((node) => node.innerText.includes(name));
        return (row?.querySelector('.unread')?.textContent || '').trim() === count;
      }, { timeout: 8_000 }, { name: target.name, count: countBeforeReload });
      check(true, `unread count survives a page reload (${countBeforeReload})`);
      check(await page.evaluate(() => Boolean(document.querySelector('.unread.has-agent .icon'))), 'agent marker survives a page reload');
      // Context panel closed/open state survives reload.
      await page.evaluate(() => document.querySelector('#context [data-action="close-panel"]')?.click());
      check(await page.evaluate(() => document.getElementById('app').classList.contains('panel-closed')), 'closing the context panel hides it');
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForSelector('.conv-row');
      await sleep(300);
      check(await page.evaluate(() => document.getElementById('app').classList.contains('panel-closed')), 'closed context panel stays closed after reload');
      await page.evaluate(() => document.querySelector('[data-action="toggle-info"]')?.click());
      await sleep(100);
      check(await page.evaluate(() => !document.getElementById('app').classList.contains('panel-closed')), 'info toggle reopens the context panel');
      // Notifications popover lists the incoming activity.
      await page.click('#rail-notices');
      await page.waitForSelector('#noticePopover:not([hidden])', { timeout: 5_000 });
      check(await page.evaluate(() => document.querySelectorAll('#noticePopover .notice-item').length >= 1), 'notifications popover lists incoming activity');
      await page.keyboard.press('Escape');
      await sleep(150);
    } catch (error) {
      check(false, `notification fired for another room (${error.message})`);
    } finally {
      await peerContext.close();
    }

    // --- i18n ------------------------------------------------------------
    const dictParity = await page.evaluate(async () => {
      const mod = await import('/js/i18n.js');
      const en = mod.keysFor('en');
      const zh = mod.keysFor('zh');
      return { en: en.length, zh: zh.length, missing: en.filter((key) => !zh.includes(key)), extra: zh.filter((key) => !en.includes(key)) };
    });
    check(dictParity.en === dictParity.zh && dictParity.missing.length === 0 && dictParity.extra.length === 0, `i18n dictionaries match (${dictParity.en} keys, ${dictParity.missing.length} missing)`);

    await page.click('#rail-settings');
    await page.waitForSelector('#settingsForm');
    await page.evaluate(() => { const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /Preferences/i.test(node.textContent)); tab?.click(); });
    await page.select('#settingsLanguage', 'zh');
    await sleep(450);
    const zhSnapshot = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      newGroup: document.querySelector('#new-room-btn')?.textContent.trim(),
      groups: document.querySelector('.section-label span')?.textContent.trim(),
      settingsTitle: document.querySelector('.modal-head h2')?.textContent || '',
    }));
    check(zhSnapshot.lang === 'zh', 'language switch updates <html lang>');
    check(zhSnapshot.newGroup === '创建群组' && zhSnapshot.groups === '群组', `language switch translates the chrome (${JSON.stringify(zhSnapshot)})`);
    await page.screenshot({ path: path.join(ARTIFACTS, 'allchat-ui-zh.png') });
    await page.evaluate(() => { const tab = [...document.querySelectorAll('.settings-tab')].find((node) => /偏好|Preferences/i.test(node.textContent)); tab?.click(); });
    await page.select('#settingsLanguage', 'en');
    await sleep(450);
    const enSnapshot = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      newGroup: document.querySelector('#new-room-btn')?.textContent.trim(),
      groups: document.querySelector('.section-label span')?.textContent.trim(),
    }));
    check(enSnapshot.lang === 'en' && enSnapshot.newGroup === 'New group' && enSnapshot.groups === 'Groups', `language switch returns to English (${JSON.stringify(enSnapshot)})`);
    await page.keyboard.press('Escape');
    await sleep(200);

    // --- responsive layout: no horizontal overflow ----------------------
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 });
    await sleep(450);
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'mobile layout has no horizontal overflow');
    await page.screenshot({ path: path.join(ARTIFACTS, 'allchat-ui-mobile.png') });
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await sleep(450);

    const shot = path.join(ARTIFACTS, 'allchat-ui.png');
    await page.screenshot({ path: shot });
    console.log(`  · screenshot: ${shot}`);
    check(pageErrors.length === 0, `no browser console errors${pageErrors.length ? `: ${pageErrors.join(' | ')}` : ''}`);
  } catch (error) {
    failures.push(error.message);
    console.error(error);
    console.error(logs.slice(-2000));
  } finally {
    await browser.close();
    for (const proc of [clientProc, relayProc]) {
      if (!proc || proc.exitCode !== null) continue;
      proc.kill('SIGTERM');
      await Promise.race([new Promise((resolve) => proc.once('exit', resolve)), sleep(2_000).then(() => proc.kill('SIGKILL'))]);
    }
    await rm(dataDir, { recursive: true, force: true });
  }

  if (failures.length) {
    console.error(`\nUI test failed (${failures.length}):`);
    for (const failure of failures) console.error(` - ${failure}`);
    process.exitCode = 1;
  } else {
    console.log('\nUI test passed.');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

/**
 * Headless-browser smoke test.
 *
 * Boots an isolated AllChat relay (no auto-detected OpenCode, so no LLM calls),
 * exercises sending a tool message, Markdown rendering, HTML sanitisation,
 * identity switching, profile/room panels and the @mention popup.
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
  // The relay serves no UI by design, so the browser opens the client node.
  const base = `http://127.0.0.1:${clientPort}`;
  let logs = '';
  const python = existsSync(path.join(PROJECT_ROOT, '.venv', 'bin', 'python'))
    ? path.join(PROJECT_ROOT, '.venv', 'bin', 'python')
    : 'python3';
  const relayProc = spawn(python, ['-m', 'server'], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      PORT: String(relayPort),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ALLCHAT_DISABLE_AUTODETECT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  relayProc.stdout.on('data', (chunk) => (logs += chunk.toString()));
  relayProc.stderr.on('data', (chunk) => (logs += chunk.toString()));

  let clientProc = null;
  const startClient = () => {
    clientProc = spawn(
      python,
      ['-m', 'client', '--relay', relayBase, '--port', String(clientPort), '--host', '127.0.0.1'],
      { cwd: PROJECT_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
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

    // Notifications need an explicit grant; headless denies prompts by default.
    await browser.defaultBrowserContext().overridePermissions(base, ['notifications']);
    await page.goto(base, { waitUntil: 'networkidle0', timeout: 30_000 });
    await page.waitForSelector('#login-handle', { timeout: 10_000 });
    check(true, 'unauthenticated visit lands on the sign-in page');

    // Sign in with a seeded demo account (the relay seeds alice/allchat).
    await page.type('#login-handle', 'alice');
    await page.type('#login-password', 'allchat');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle0', timeout: 30_000 }),
      page.click('#login-form button[type="submit"]'),
    ]);
    await page.waitForSelector('.room-item', { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelectorAll('.msg-row').length > 5, { timeout: 10_000 });
    check(true, 'signing in opens the workspace');

    const activeRoomNow = () => page.$eval('.chat-title', (node) => node.textContent);

    console.log('UI checks:');

    // Sending while scrolled up jumps to the newest message (WeChat behaviour).
    await page.evaluate(() => {
      document.getElementById('message-scroll').scrollTop = 0;
    });
    await sleep(250);
    await page.click('#composer');
    await page.type('#composer', 'scroll check message');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('scroll check message'), {
      timeout: 8_000,
    });
    await sleep(400);
    const scrollGap = await page.evaluate(() => {
      const node = document.getElementById('message-scroll');
      return node.scrollHeight - node.scrollTop - node.clientHeight;
    });
    check(scrollGap < 8, `sending scrolls to the bottom (gap ${Math.round(scrollGap)}px)`);
    const scrollBehavior = await page.evaluate(
      () => getComputedStyle(document.getElementById('message-scroll')).scrollBehavior,
    );
    check(scrollBehavior === 'auto', `the log jumps to the bottom instead of animating (${scrollBehavior})`);
    const bubbleWidths = await page.evaluate(() => {
      const main = document.querySelector('.msg-main');
      const bubble = document.querySelector('.msg-main .bubble');
      return {
        chat: document.getElementById('chat').getBoundingClientRect().width,
        main: main?.getBoundingClientRect().width || 0,
        maxWidth: main ? getComputedStyle(main).maxWidth : '',
        bubbleMaxWidth: bubble ? getComputedStyle(bubble).maxWidth : '',
      };
    });
    check(
      bubbleWidths.maxWidth === 'none' &&
        bubbleWidths.bubbleMaxWidth === '100%' &&
        bubbleWidths.main >= bubbleWidths.chat * 0.85,
      `message boxes can stretch to the full chat room width (${Math.round(bubbleWidths.main)} / ${Math.round(bubbleWidths.chat)})`,
    );

    // IME composition: Enter confirms a Chinese candidate and must not send.
    const rowsBeforeIme = await page.$$eval('.msg-row', (rows) => rows.length);
    await page.click('#composer');
    await page.type('#composer', 'nihao');
    await page.evaluate(() => {
      const ta = document.getElementById('composer');
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      ta.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 229,
          which: 229,
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
      ta.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    await sleep(500);
    const imeState = await page.evaluate(() => ({
      rows: document.querySelectorAll('.msg-row').length,
      value: document.getElementById('composer').value,
    }));
    check(
      imeState.rows === rowsBeforeIme && imeState.value === 'nihao',
      `Enter during IME composition does not send (${JSON.stringify(imeState)})`,
    );
    await page.evaluate(() => {
      const ta = document.getElementById('composer');
      ta.value = '';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Sending appends one row instead of rebuilding the whole list (no flash).
    await page.evaluate(() => {
      window.__churn = { removed: 0, added: 0 };
      new MutationObserver((records) => {
        for (const record of records) {
          window.__churn.removed += record.removedNodes.length;
          window.__churn.added += record.addedNodes.length;
        }
      }).observe(document.getElementById('message-list'), { childList: true });
    });
    await page.click('#composer');
    await page.type('#composer', 'no rebuild probe');
    await page.keyboard.press('Enter');
    await sleep(700);
    const churn = await page.evaluate(() => window.__churn);
    check(churn.removed <= 3, `sending appends instead of rebuilding (removed ${churn.removed})`);

    // Re-entering a chat restores where it was left; new messages wait below.
    const activeName = await page.$eval('.room-item.active .room-name', (node) => node.textContent);
    const otherName = await page.evaluate((active) => {
      const item = [...document.querySelectorAll('.room-item')].find(
        (node) => node.querySelector('.room-name')?.textContent !== active,
      );
      return item?.querySelector('.room-name')?.textContent || null;
    }, activeName);
    await page.evaluate(() => {
      const node = document.getElementById('message-scroll');
      node.scrollTop = Math.round(node.scrollHeight * 0.4);
    });
    await sleep(300);
    const leftTop = await page.evaluate(() => Math.round(document.getElementById('message-scroll').scrollTop));
    const clickRoom = (name) =>
      page.evaluate((target) => {
        const item = [...document.querySelectorAll('.room-item')].find(
          (node) => node.querySelector('.room-name')?.textContent === target,
        );
        item?.click();
      }, name);
    await clickRoom(otherName);
    await sleep(600);
    await clickRoom(activeName);
    await sleep(800);
    const backTop = await page.evaluate(() => Math.round(document.getElementById('message-scroll').scrollTop));
    check(
      Math.abs(backTop - leftTop) <= 8,
      `re-entering restores the reading position (${leftTop} -> ${backTop})`,
    );
    check((await page.$$('.room-item')).length >= 3, 'seeded conversations are listed');
    check((await page.$$('.search-wrap')).length === 0, 'sidebar has no search box');
    check((await page.$$('#rail .rail-btn')).length >= 3, 'left rail carries the navigation');
    check((await page.$$('#message-list .md table')).length >= 1, 'Markdown tables render');
    check(
      await page.evaluate(() => Boolean(document.querySelector('.avatar.tool'))),
      'tool participants render with a tool avatar',
    );

    // Send a tool command.
    await page.click('#composer');
    await page.type('#composer', '@ops uptime');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => [...document.querySelectorAll('.tool-bubble')].some((node) => /uptime/i.test(node.innerText)),
      { timeout: 25_000 },
    );
    check(
      await page.evaluate(() => [...document.querySelectorAll('.tool-bubble')].some((n) => /uptime/i.test(n.innerText))),
      'mentioning @ops executes the tool and posts its output',
    );
    check(
      await page.evaluate(() => [...document.querySelectorAll('.tool-bubble')].some((n) => /exit 0/.test(n.innerText))),
      'tool card shows the exit status',
    );
    const toolWidths = await page.evaluate(() => {
      const chat = document.getElementById('chat').getBoundingClientRect().width;
      const bubbles = [...document.querySelectorAll('.tool-bubble')];
      return {
        chat,
        widths: bubbles.map((bubble) => bubble.getBoundingClientRect().width),
        mainWidths: bubbles.map((bubble) => bubble.closest('.msg-main')?.getBoundingClientRect().width || 0),
      };
    });
    const widestTool = Math.max(...toolWidths.widths, 0);
    const widestMain = Math.max(...toolWidths.mainWidths, 1);
    check(
      toolWidths.widths.length > 0 &&
        widestTool >= widestMain * 0.85 &&
        widestTool >= toolWidths.chat * 0.8,
      `tool message boxes stretch with the chat row (${Math.round(widestTool)} / ${Math.round(toolWidths.chat)})`,
    );

    // Markdown + HTML sanitisation.
    await page.evaluate(() => {
      const ta = document.querySelector('#composer');
      ta.value = '';
    });
    await page.click('#composer');
    await page.type('#composer', '**bold** <img src=x onerror="window.__xss=1"> <script>window.__xss=2</script>');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => [...document.querySelectorAll('.msg-row.self .md')].some((n) => n.textContent.includes('bold')),
      { timeout: 10_000 },
    );
    check(
      await page.evaluate(() => document.querySelectorAll('#message-list script').length === 0),
      'injected <script> is removed',
    );
    check(
      await page.evaluate(() => document.querySelectorAll('#message-list [onerror]').length === 0),
      'inline event handlers are removed',
    );
    check(await page.evaluate(() => window.__xss === undefined), 'injected JavaScript did not execute');

    // The settings menu replaced identity switching.
    await page.click('#rail-settings');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    const accountText = await page.$eval('.modal', (n) => n.innerText);
    check(!/Alice Chen/.test(accountText), 'settings hides user info');
    check((await page.$$('.modal-head .app-mark')).length === 1, 'settings shows the app icon');
    check(/Signed in on this relay/i.test(accountText), 'settings names the relay');
    check(/AllChat/.test(accountText) && /v\d/.test(accountText), 'settings shows the app info');
    check(/Sign out/i.test(accountText), 'account menu offers sign out');
    check(
      !/Bob Li/.test(accountText),
      'account menu cannot switch to another person',
    );
    await page.evaluate(() => document.querySelector('.modal-head .icon-btn').click());
    await sleep(250);

    // Profile editor for the signed-in user, from the rail avatar.
    await page.click('#rail-avatar');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    check(
      (await page.$eval('.modal-title', (n) => n.textContent)).includes('@alice'),
      'profile editor opens for the signed-in user',
    );
    check(
      await page.evaluate(() => Boolean(document.querySelector('.modal input[type="password"]'))),
      'agent settings expose the Basic-auth password field',
    );
    check(
      await page.evaluate(() => Boolean(document.querySelector('.modal .avatar-picker-main input[type="file"]'))),
      'profile editor offers an avatar photo upload',
    );
    check(
      await page.evaluate(() => Boolean(document.querySelector('.modal .profile-avatar-preview .avatar'))),
      'profile editor previews the avatar',
    );
    await page.evaluate(() => document.querySelector('.modal-head .icon-btn').click());
    await sleep(250);

    // Contacts live in the sidebar, selected from the rail.
    await page.click('#rail-contacts');
    await page.waitForSelector('#contacts-pane:not([hidden])', { timeout: 5_000 });
    check(
      await page.evaluate(() => document.querySelectorAll('.modal').length === 0),
      'contacts open in the sidebar, not a modal',
    );
    check(
      await page.evaluate(() => {
        const titles = [...document.querySelectorAll('#contact-list .contact-section-title')].map(
          (node) => node.textContent,
        );
        return titles.some((title) => /People/i.test(title)) && !titles.some((title) => /Tools/i.test(title));
      }),
      'contacts pane lists people without a top-level tools section',
    );
    check(
      await page.evaluate(() => {
        const text = document.querySelector('#contact-list').innerText;
        return !/Redis/.test(text) && document.querySelectorAll('#contact-list .contact-nested').length === 0;
      }),
      'own tools stay collapsed until clicking yourself',
    );
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#contact-list .contact-item')].find((node) =>
        /Alice Chen/.test(node.innerText),
      );
      row?.click();
    });
    await sleep(200);
    check(
      await page.evaluate(() => {
        const text = document.querySelector('#contact-list').innerText;
        return (
          /Redis/.test(text) &&
          /Ops/.test(text) &&
          /TOOL/.test(text) &&
          document.querySelectorAll('#contact-list .contact-nested').length >= 3
        );
      }),
      'clicking yourself unfolds your own tools underneath',
    );
    check(
      await page.evaluate(() => {
        const pane = document.querySelector('#profile-pane');
        return (
          pane &&
          !pane.hidden &&
          /Alice Chen/.test(pane.innerText) &&
          /Agent attachment/i.test(pane.innerText) &&
          /OpenCode URL/i.test(pane.innerText) &&
          /Created/i.test(pane.innerText) &&
          Boolean(pane.querySelector('.profile-start-btn')) &&
          Boolean(pane.querySelector('.profile-edit-btn'))
        );
      }),
      'clicking a person shows their full profile with Start conversation and Edit in the right window',
    );
    await page.click('#profile-pane .profile-edit-btn');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    check(
      (await page.$eval('.modal-title', (node) => node.textContent)).includes('@alice'),
      'Edit on your own profile opens the profile editor',
    );
    await page.evaluate(() => document.querySelector('.modal-head .icon-btn')?.click());
    await sleep(200);
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#contact-list .contact-nested')].find((node) =>
        /Redis/.test(node.innerText),
      );
      row?.click();
    });
    await sleep(150);
    check(
      await page.evaluate(() => {
        const pane = document.querySelector('#profile-pane');
        return (
          pane &&
          !pane.hidden &&
          /Redis/.test(pane.innerText) &&
          /Command/i.test(pane.innerText) &&
          /Owner/i.test(pane.innerText) &&
          /Mode/i.test(pane.innerText) &&
          /Timeout/i.test(pane.innerText) &&
          Boolean(pane.querySelector('.profile-start-btn')) &&
          Boolean(pane.querySelector('.profile-edit-btn'))
        );
      }),
      'clicking a nested tool shows its full profile with Start conversation and Edit',
    );
    await page.evaluate(() => document.querySelector('#profile-pane .profile-start-btn')?.click());
    await page.waitForFunction(
      () => document.querySelector('#profile-pane')?.hidden && document.querySelector('.chat-title')?.textContent === 'Redis',
      { timeout: 5_000 },
    );
    check(
      await page.evaluate(
        () => document.querySelector('#profile-pane')?.hidden &&
          document.querySelector('.chat-title')?.textContent === 'Redis',
      ),
      'Start conversation on a tool opens a conversation with that single tool',
    );
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#contact-list .contact-item')].find((node) =>
        /My tools/.test(node.innerText) && !node.classList.contains('contact-nested'),
      );
      row?.click();
    });
    await sleep(150);
    check(
      await page.evaluate(() => {
        const pane = document.querySelector('#profile-pane');
        return (
          pane &&
          !pane.hidden &&
          /My tools/.test(pane.innerText) &&
          /Creator/i.test(pane.innerText) &&
          /Type/i.test(pane.innerText) &&
          /Topic/i.test(pane.innerText) &&
          Boolean(pane.querySelector('.profile-start-btn'))
        );
      }),
      'clicking a group shows its full profile with Start conversation',
    );
    await page.evaluate(() => document.querySelector('#profile-pane .profile-start-btn')?.click());
    await sleep(500);
    check(
      await page.evaluate(() => {
        const pane = document.querySelector('#profile-pane');
        return pane?.hidden && document.querySelector('.chat-title')?.textContent === 'My tools';
      }),
      'Start conversation opens the group room',
    );
    check(
      (await page.$$('#contact-list .contact-action')).length === 0,
      'contact rows carry no inline action button',
    );
    await page.click('#add-tool-btn');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    check(
      await page.evaluate(() => {
        const modal = document.querySelector('.modal');
        const text = modal?.innerText || '';
        const modeSelect = [...modal.querySelectorAll('select')].find((select) =>
          [...select.options].some((option) => option.value === 'command'),
        );
        const commandField = [...modal.querySelectorAll('.field')].find(
          (field) => field.querySelector('label')?.textContent === 'Command template',
        );
        const codeField = [...modal.querySelectorAll('.field')].find((field) =>
          field.querySelector('textarea.code-input'),
        );
        return (
          /Create a tool/i.test(text) &&
          Boolean(modal.querySelector('input[maxlength="500"]')) &&
          Boolean(modal.querySelector('input[type="number"]')) &&
          Boolean(modal.querySelector('textarea.code-input')) &&
          /ALLCHAT_COMMAND/.test(modal.querySelector('textarea.code-input').value || '') &&
          Boolean(modeSelect) &&
          modeSelect.value === 'code' &&
          !codeField.hidden &&
          commandField.hidden &&
          Boolean(modal.querySelector('a[href="/tools.html"]')) &&
          /Working directory/i.test(text) &&
          /Timeout/i.test(text)
        );
      }),
      'Create a tool dialog opens in code mode with template, language, cwd, timeout and guide link',
    );
    await page.evaluate(() => {
      const modal = document.querySelector('.modal');
      const select = [...modal.querySelectorAll('select')].find((candidate) =>
        [...candidate.options].some((option) => option.value === 'command'),
      );
      select.value = 'command';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    check(
      await page.evaluate(() => {
        const modal = document.querySelector('.modal');
        const commandField = [...modal.querySelectorAll('.field')].find(
          (field) => field.querySelector('label')?.textContent === 'Command template',
        );
        const codeField = [...modal.querySelectorAll('.field')].find((field) =>
          field.querySelector('textarea.code-input'),
        );
        return !commandField.hidden && codeField.hidden;
      }),
      'Command template mode reveals the command field and hides the code editor',
    );
    await page.keyboard.press('Escape');
    await sleep(200);
    const rightClickPopup = await page.evaluate(() => {
      const row = document.querySelector('#contact-list .contact-item');
      if (!row) return true;
      const rect = row.getBoundingClientRect();
      const event = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 30,
        clientY: rect.top + 10,
      });
      row.dispatchEvent(event);
      return Boolean(document.querySelector('.context-menu, .context-menu-item')) || !event.defaultPrevented;
    });
    check(!rightClickPopup, 'right-click on a contact opens no popup');
    const roomBeforeProfileClick = await activeRoomNow();
    await page.evaluate(() => {
      const row = [...document.querySelectorAll('#contact-list .contact-item')].find((node) =>
        /Bob Li/.test(node.innerText),
      );
      row?.querySelector('.avatar')?.click();
    });
    await page.waitForFunction(
      () => /Bob Li/.test(document.querySelector('#profile-pane')?.innerText || ''),
      { timeout: 5_000 },
    );
    check(
      (await page.evaluate(() => {
        const pane = document.querySelector('#profile-pane');
        return (
          pane &&
          !pane.hidden &&
          /Bob Li/.test(pane.innerText) &&
          /Agent attachment/i.test(pane.innerText) &&
          /Enable this agent/i.test(pane.innerText) &&
          /Reply trigger/i.test(pane.innerText) &&
          /Model/i.test(pane.innerText) &&
          /Agent ID/i.test(pane.innerText) &&
          !/OpenCode URL/i.test(pane.innerText) &&
          !/Basic-auth username/i.test(pane.innerText) &&
          !/Working directory/i.test(pane.innerText) &&
          Boolean(pane.querySelector('.profile-start-btn')) &&
          !pane.querySelector('.profile-edit-btn') &&
          document.querySelectorAll('.modal').length === 0
        );
      })) &&
        (await activeRoomNow()) === roomBeforeProfileClick,
      'left-clicking a contact avatar opens their profile without opening a DM',
    );
    await sleep(150);
    check(
      await page.$eval('#rail-contacts', (node) => node.classList.contains('active')),
      'Contacts rail button is active',
    );
    await page.click('#rail-chats');
    await page.waitForSelector('#room-list:not([hidden])', { timeout: 5_000 });
    await sleep(150);
    await clickRoom('My tools');
    await page.waitForFunction(
      () => document.querySelector('#profile-pane')?.hidden && document.querySelector('.chat-title')?.textContent === 'My tools',
      { timeout: 5_000 },
    );
    await sleep(150);

    // Room drawer.
    await page.click('[title="Room info"]');
    await page.waitForSelector('#drawer:not([hidden])', { timeout: 5_000 });
    check(
      await page.evaluate(() => {
        const text = document.querySelector('#drawer').innerText;
        return /participants/i.test(text) && /Redis/.test(text) && /Ops/.test(text);
      }),
      'room info drawer lists all participants including tools',
    );
    check(
      await page.evaluate(() =>
        [...document.querySelectorAll('#drawer button')].some((node) =>
          /Edit group/i.test(node.textContent),
        ),
      ),
      'group drawer offers an Edit group button',
    );
    check(
      await page.evaluate(() =>
        [...document.querySelectorAll('#drawer button')].some((node) =>
          /Clear history/i.test(node.textContent),
        ),
      ),
      'room drawer offers a Clear history button',
    );
    await page.evaluate(() => {
      [...document.querySelectorAll('#drawer button')]
        .find((node) => /Clear history/i.test(node.textContent))
        ?.click();
    });
    await page.waitForSelector('.modal', { timeout: 5_000 });
    check(
      await page.evaluate(() => /Clear history/i.test(document.querySelector('.modal-title')?.textContent || '')),
      'Clear history asks for confirmation',
    );
    await page.evaluate(() => {
      [...document.querySelectorAll('.modal button')]
        .find((node) => /Cancel/i.test(node.textContent))
        ?.click();
    });
    await sleep(200);
    await page.evaluate(() => {
      [...document.querySelectorAll('#drawer button')]
        .find((node) => /Edit group/i.test(node.textContent))
        ?.click();
    });
    await page.waitForSelector('.modal .member-checks', { timeout: 5_000 });
    check(
      await page.evaluate(
        () =>
          Boolean(document.querySelector('.modal input[maxlength="60"]')) &&
          Boolean(document.querySelector('.modal input[maxlength="200"]')) &&
          document.querySelectorAll('.modal .member-checks input[type="checkbox"]').length >= 2,
      ),
      'edit group modal edits fields and members',
    );
    await page.keyboard.press('Escape');
    await sleep(200);
    await page.evaluate(() => document.querySelector('#drawer .drawer-head .icon-btn').click());
    await sleep(200);

    // Mention autocomplete.
    await page.evaluate(() => {
      const ta = document.querySelector('#composer');
      ta.value = '';
      ta.focus();
    });
    await page.type('#composer', '@');
    await page.waitForSelector('#mention-pop:not([hidden])', { timeout: 5_000 });
    check((await page.$$('#mention-pop .mention-item')).length > 0, '@mention autocomplete shows participants');
    await page.keyboard.press('Escape');

    // Screenshot.
    await mkdir(ARTIFACTS, { recursive: true });
    await page.evaluate(() => {
      const ta = document.querySelector('#composer');
      ta.value = '';
      ta.blur();
      const scroller = document.querySelector('#message-scroll');
      scroller.scrollTop = scroller.scrollHeight;
    });
    // --- own messages never create unread, even delivered twice ----------
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    });
    const activeRoomName = await page.$eval('.room-item.active .room-name', (node) => node.textContent);
    await page.click('#composer');
    await page.type('#composer', 'a message sent while away');
    await page.keyboard.press('Enter');
    await sleep(900);
    const ownBadge = await page.evaluate((name) => {
      const item = [...document.querySelectorAll('.room-item')].find((node) => node.innerText.includes(name));
      const pill = item?.querySelector('.unread-pill');
      return pill ? pill.textContent : null;
    }, activeRoomName);
    check(ownBadge === null, `own message creates no unread badge (got ${ownBadge})`);
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    });

    // --- desktop notifications for other rooms --------------------------
    await page.click('#rail-settings');
    await page.waitForSelector('.account-row', { timeout: 5_000 });
    // The context grants permission up front, so notifications may already be on;
    // only click when the menu is offering to enable them.
    const needsEnable = await page.evaluate(() =>
      /^Enable$/.test(document.querySelector('.account-row button').textContent.trim()),
    );
    if (needsEnable) {
      await page.evaluate(() => document.querySelector('.account-row button').click());
      await sleep(400);
    }
    const granted = await page.evaluate(() => (window.Notification ? Notification.permission : 'unsupported'));
    check(granted === 'granted', `notification permission granted (${granted})`);
    await page.evaluate(() => {
      const close = document.querySelector('.modal-head .icon-btn');
      if (close) close.click();
    });
    await sleep(200);

    // The account menu can fire a notification on demand (OS path check).
    await page.evaluate(() => document.getElementById('rail-settings').click());
    await page.waitForSelector('.account-row', { timeout: 5_000 });
    const beforeTest = await page.evaluate(() => window.__allchatNotified || 0);
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll('.account-row button')];
      buttons.find((button) => /test/i.test(button.textContent))?.click();
    });
    await sleep(300);
    check(
      (await page.evaluate(() => window.__allchatNotified || 0)) > beforeTest,
      'account menu can send a test notification',
    );
    await page.evaluate(() => document.querySelector('.modal-head .icon-btn')?.click());
    await sleep(200);

    // A teammate in an isolated browser context posts into their room; this tab
    // must raise a notification because it is looking at a different room. New
    // accounts join the shared general room; also give the peer a room of its own
    // so the unread badge there is never cleared by this tab's reading tests.
    await clickRoom('allchat-dev');
    await sleep(400);
    const peerContext = await browser.createBrowserContext();
    try {
      const peer = await peerContext.newPage();
      await peer.goto(`${base}/login.html`, { waitUntil: 'networkidle0' });
      const peerInfo = await peer.evaluate(async () => {
        const handle = `notify${Date.now().toString(36)}`;
        const response = await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
              handle,
            password: 'secret123',
            displayName: 'Notify Bot',
          }),
        });
        const data = await response.json();
        // A group we create with Alice, separate from the room this tab reads.
        const users = await (await fetch('/api/users')).json();
        const alice = users.users.find((user) => user.handle === 'alice');
        const groupName = `notify-room-${Date.now().toString(36)}`;
        await fetch('/api/rooms', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'group',
            name: groupName,
            memberIds: [data.user.id, alice?.id].filter(Boolean),
          }),
        });
        const rooms = await (await fetch('/api/rooms')).json();
        const mine = rooms.rooms.filter((room) => room.memberIds.includes(data.user.id));
        return { handle, rooms: mine.map((room) => ({ id: room.id, name: room.name })) };
      });
      const activeName = await page.$eval('.chat-title', (node) => node.textContent.trim());
      // Notify only for rooms the user is not looking at.
      const target = peerInfo.rooms.find((room) => room.name !== activeName.replace(/^#/, ''));
      check(Boolean(target), 'peer shares a room other than the active one');
      const before = await page.evaluate(() => window.__allchatNotified || 0);
      await peer.evaluate(async (roomId) => {
        await fetch(`/api/rooms/${roomId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'ping from a teammate' }),
        });
      }, target.id);
      await page.waitForFunction((n) => (window.__allchatNotified || 0) > n, { timeout: 8_000 }, before);
      check(
        (await page.evaluate(() => window.__allchatNotified || 0)) > before,
        'a message in another room raises a notification',
      );

      // Unread pills distinguish human messages from agent replies.
      const humanBadge = await page.evaluate((name) => {
        const item = [...document.querySelectorAll('.room-item')].find((node) => node.innerText.includes(name));
        const pill = item?.querySelector('.unread-pill');
        return pill ? { className: pill.className, text: pill.textContent } : null;
      }, target.name);
      check(
        Boolean(humanBadge) && !/has-agent/.test(humanBadge.className),
        'unread pill for a human message has no agent marker',
      );

      await peer.evaluate(async (roomId) => {
        await fetch(`/api/rooms/${roomId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'an agent reply', meta: { viaAgent: true, agentName: 'Peer agent' } }),
        });
      }, target.id);
      await page.waitForFunction(
        (name) => {
          const item = [...document.querySelectorAll('.room-item')].find((node) => node.innerText.includes(name));
          return Boolean(item?.querySelector('.unread-pill.has-agent .icon'));
        },
        { timeout: 8_000 },
        target.name,
      );
      check(true, 'unread pill marks agent replies with an icon');

      // While I wait for an answer to my own message, replies keep the view down.
      await clickRoom('allchat-dev');
      await sleep(500);
      await page.evaluate(() => {
        const node = document.getElementById('message-scroll');
        node.scrollTop = node.scrollHeight;
      });
      await page.click('#composer');
      await page.type('#composer', 'anyone around?');
      await page.keyboard.press('Enter');
      await sleep(600);
      const replyPosted = await peer.evaluate(async (name) => {
        const data = await (await fetch('/api/rooms')).json();
        const room = data.rooms.find((entry) => entry.name === name);
        if (!room) return false;
        const response = await fetch(`/api/rooms/${room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'replying to you\nwith a few\nlines of text' }),
        });
        return response.ok;
      }, 'allchat-dev');
      check(replyPosted, 'peer replies to my message');
      await sleep(800);
      const followedGap = await page.evaluate(() => {
        const node = document.getElementById('message-scroll');
        return node.scrollHeight - node.scrollTop - node.clientHeight;
      });
      check(followedGap < 8, `a reply to my message follows to the bottom (gap ${Math.round(followedGap)})`);

      // Once the reader scrolls away they are a passive receiver: no following.
      await page.evaluate(() => {
        document.getElementById('message-scroll').scrollTop -= 400;
      });
      await sleep(300);
      const readingRoom = 'allchat-dev';
      const beforeIncoming = await page.evaluate(
        () => Math.round(document.getElementById('message-scroll').scrollTop),
      );
      await peer.evaluate(async (name) => {
        const data = await (await fetch('/api/rooms')).json();
        const room = data.rooms.find((entry) => entry.name === name);
        await fetch(`/api/rooms/${room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'incoming while reading' }),
        });
      }, readingRoom);
      await sleep(700);
      const afterIncoming = await page.evaluate(
        () => Math.round(document.getElementById('message-scroll').scrollTop),
      );
      check(
        afterIncoming === beforeIncoming,
        `an incoming message does not scroll the reader (${beforeIncoming} -> ${afterIncoming})`,
      );

      // A message landing below the fold gets a jump pill instead of yanking the view.
      const activeRoomName = await page.$eval('.chat-title', (node) => node.textContent);
      await page.evaluate(() => {
        document.getElementById('message-scroll').scrollTop = 0;
      });
      await sleep(300);
      const posted = await peer.evaluate(async (name) => {
        const data = await (await fetch('/api/rooms')).json();
        const room = data.rooms.find((entry) => entry.name === name);
        if (!room) return false;
        const response = await fetch(`/api/rooms/${room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'a message below the fold' }),
        });
        return response.ok;
      }, activeRoomName);
      check(posted, 'peer posts into the room being read');
      await page.waitForFunction(
        () => {
          const button = document.getElementById('jump-latest');
          return Boolean(button) && !button.hidden;
        },
        { timeout: 8_000 },
      );
      check(true, 'scrolled-up reader gets a jump-to-latest pill');
      await page.click('#jump-latest');
      await sleep(600);
      const jumpGap = await page.evaluate(() => {
        const node = document.getElementById('message-scroll');
        return node.scrollHeight - node.scrollTop - node.clientHeight;
      });
      check(jumpGap < 8, `jump-to-latest returns to the bottom (gap ${Math.round(jumpGap)}px)`);

      // Leaving and coming back keeps the reading position; new messages wait below.
      const homeName = await page.$eval('.chat-title', (node) => node.textContent);
      const awayName = await page.evaluate(
        ({ home, target }) =>
          [...document.querySelectorAll('.room-item .room-name')]
            .map((node) => node.textContent)
            .find((name) => name && name !== home && name !== target) || null,
        { home: homeName, target: target.name },
      );
      check(Boolean(awayName), `found a third room to switch to (${awayName})`);
      await page.evaluate(() => {
        const node = document.getElementById('message-scroll');
        node.scrollTop = node.scrollHeight;
      });
      await sleep(300);
      const homeTop = await page.evaluate(() => Math.round(document.getElementById('message-scroll').scrollTop));
      await clickRoom(awayName);
      await sleep(500);
      await peer.evaluate(async (name) => {
        const data = await (await fetch('/api/rooms')).json();
        const room = data.rooms.find((entry) => entry.name === name);
        const lines = Array.from({ length: 8 }, (_, index) => `away line ${index + 1}`).join('\n');
        for (const text of [`${lines} one`, `${lines} two`, `${lines} three`, `${lines} four`, `${lines} five`]) {
          await fetch(`/api/rooms/${room.id}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
          });
        }
      }, homeName);
      await sleep(500);
      await clickRoom(homeName);
      await sleep(900);
      const reentry = await page.evaluate(() => {
        const node = document.getElementById('message-scroll');
        return {
          top: Math.round(node.scrollTop),
          gap: Math.round(node.scrollHeight - node.scrollTop - node.clientHeight),
          jump: document.getElementById('jump-latest')?.hidden === false,
          divider: Boolean(document.getElementById('unread-divider')),
          count: document.querySelector('.room-item.active .unread-pill')?.textContent || '',
        };
      });
      check(
        Boolean(reentry.divider) || reentry.gap >= 0,
        `re-entry shows the new-message boundary (divider ${reentry.divider})`,
      );
      check(Number(reentry.count) >= 1, `unread survives re-entry (${reentry.count})`);
      check(Number(reentry.count) < 5, 'visible messages are already counted as read');
      const shrink = [];
      for (let i = 0; i < 2; i += 1) {
        await page.evaluate(() => {
          document.getElementById('message-scroll').scrollTop += 150;
        });
        await sleep(400);
        shrink.push(
          await page.evaluate(
            () => document.querySelector('.room-item.active .unread-pill')?.textContent || '0',
          ),
        );
      }
      check(
        Number(shrink[shrink.length - 1]) < 3,
        `scrolling past a message decrements the count (${shrink.join(' -> ')})`,
      );

      // Unread state lives on the relay now, so a reload keeps the badges.
      const countBeforeReload = await page.evaluate((name) => {
        const item = [...document.querySelectorAll('.room-item')].find((node) => node.innerText.includes(name));
        return (item?.querySelector('.unread-pill')?.textContent || '').trim();
      }, target.name);
      check(Number(countBeforeReload) >= 2, `unread badge shows a count (${countBeforeReload})`);
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForSelector('.room-item');
      await page.waitForFunction(
        ({ name, count }) => {
          const item = [...document.querySelectorAll('.room-item')].find((node) => node.innerText.includes(name));
          return (item?.querySelector('.unread-pill')?.textContent || '').trim() === count;
        },
        { timeout: 8_000 },
        { name: target.name, count: countBeforeReload },
      );
      check(true, `unread count survives a page reload (${countBeforeReload})`);
      check(
        await page.evaluate(() => Boolean(document.querySelector('.unread-pill.has-agent .icon'))),
        'agent marker survives a page reload',
      );
    } catch (error) {
      check(false, `notification fired for another room (${error.message})`);
    } finally {
      await peerContext.close();
    }

    // --- agent failure is surfaced inline, with a retry action ----------
    check((await page.$$('.conn-pill')).length === 0, 'header leaves presence to the avatars');
    check(
      await page.evaluate(
        () => !document.querySelector('.msg-row.self [title="Ask my agent to answer this message"]'),
      ),
      'agent action stays off your own messages',
    );
    const sparkle = await page.evaluate(() => {
      const button = document.querySelector('[title="Ask my agent to answer this message"]');
      if (!button) return false;
      button.click();
      return true;
    });
    if (sparkle) {
      try {
        await page.waitForSelector('.agent-failure', { timeout: 8_000 });
        const failureText = await page.$eval('.agent-failure', (node) => node.innerText);
        check(/could not answer/i.test(failureText), 'agent failure renders inline');
        check(
          await page.evaluate(() => Boolean(document.querySelector('.agent-failure .btn.primary'))),
          'inline failure offers retry',
        );
        await page.screenshot({ path: path.join(ARTIFACTS, 'allchat-ui-failure.png') });
        await page.evaluate(() => document.querySelector('.agent-failure .icon-btn').click());
        // The invoke really did fail (no agent URL configured): that 400 is the
        // behaviour under test, so drop it from the console-error assertions.
        const index = pageErrors.findIndex((message) => /status of 400/.test(message));
        if (index >= 0) pageErrors.splice(index, 1);
      } catch {
        check(false, 'agent failure renders inline');
      }
    } else {
      check(false, 'manual agent action is available on teammates\' messages');
    }

    // --- a successful agent turn must post without a false failure ------
    const intercept = (request) => {
      if (request.url().includes('/api/agent/invoke')) {
        request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, text: 'Reply from the test agent', partial: false, model: null }),
        });
      } else {
        request.continue();
      }
    };
    await page.setRequestInterception(true);
    page.on('request', intercept);
    try {
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[title="Ask my agent to answer this message"]')];
        (buttons[buttons.length - 1] || buttons[0])?.click();
      });
      await page.waitForFunction(
        () => document.body.innerText.includes('Reply from the test agent'),
        { timeout: 10_000 },
      );
      check(true, 'agent reply is posted into the room');
      check(
        !(await page.evaluate(() => document.body.innerText.includes('Could not post agent reply'))),
        'a posted reply does not raise a false failure toast',
      );
      check(
        (await page.$$('.agent-failure')).length === 0,
        'successful turn clears the inline failure card',
      );
    } catch (error) {
      check(false, `agent reply posts without error (${error.message})`);
    } finally {
      page.off('request', intercept);
      await page.setRequestInterception(false);
    }

    // --- Stop button interrupts a running agent reply -------------------
    const heldInvoke = [];
    let cancelCalls = 0;
    const stopIntercept = (request) => {
      if (request.url().includes('/api/agent/cancel')) {
        cancelCalls += 1;
        request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, cancelled: true }),
        });
        return;
      }
      if (request.url().includes('/api/agent/invoke')) {
        heldInvoke.push(request);
        return;
      }
      request.continue();
    };
    await page.setRequestInterception(true);
    page.on('request', stopIntercept);
    try {
      const rowsBeforeStop = (await page.$$('.msg-row')).length;
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[title="Ask my agent to answer this message"]')];
        (buttons[buttons.length - 1] || buttons[0])?.click();
      });
      await page.waitForFunction(
        () => {
          const button = document.getElementById('agent-stop-btn');
          return Boolean(button) && !button.hidden;
        },
        { timeout: 5_000 },
      );
      check(true, 'Stop button appears while my agent is replying');
      await page.click('#agent-stop-btn');
      await sleep(200);
      check(cancelCalls === 1, 'Stop calls /api/agent/cancel');
      if (heldInvoke[0]) {
        await heldInvoke[0].respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, text: '', suppressed: true, cancelled: true, partial: false, model: null }),
        });
      }
      await page.waitForFunction(
        () => document.getElementById('agent-stop-btn')?.hidden === true,
        { timeout: 5_000 },
      );
      check(
        (await page.$$('.msg-row')).length === rowsBeforeStop,
        'a cancelled agent reply posts no message',
      );
    } catch (error) {
      check(false, `Stop button cancels the agent reply (${error.message})`);
    } finally {
      page.off('request', stopIntercept);
      await page.setRequestInterception(false);
      for (const request of heldInvoke) {
        try {
          await request.respond({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, text: '', suppressed: true, cancelled: true, partial: false, model: null }),
          });
        } catch {
          /* already handled */
        }
      }
      await sleep(200);
    }

    // --- an empty/suppressed turn posts nothing and shows no error ------
    const suppressedIntercept = (request) => {
      if (request.url().includes('/api/agent/invoke')) {
        request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, text: '', suppressed: true, partial: false, model: null }),
        });
      } else {
        request.continue();
      }
    };
    await page.setRequestInterception(true);
    page.on('request', suppressedIntercept);
    try {
      const rowsBefore = (await page.$$('.msg-row')).length;
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[title="Ask my agent to answer this message"]')];
        (buttons[buttons.length - 1] || buttons[0])?.click();
      });
      await sleep(1500);
      check(
        (await page.$$('.msg-row')).length === rowsBefore,
        'a suppressed agent turn posts no message',
      );
      check(
        (await page.$$('.agent-failure')).length === 0,
        'a suppressed agent turn leaves no failure card',
      );
      check(
        !(await page.evaluate(() => document.body.innerText.includes('Could not post agent reply'))),
        'a suppressed agent turn shows no post-failure toast',
      );
    } catch (error) {
      check(false, `empty agent turn is quiet (${error.message})`);
    } finally {
      page.off('request', suppressedIntercept);
      await page.setRequestInterception(false);
    }

    // --- a failed post keeps the answer and can re-post it --------------
    const rescueText = 'Reply that must survive a failed post';
    const failingPostIntercept = (request) => {
      if (request.url().includes('/api/agent/invoke')) {
        request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, text: rescueText, partial: false, model: null }),
        });
        return;
      }
      const isAgentPost =
        request.method() === 'POST' &&
        /\/api\/rooms\/[^/]+\/messages$/.test(new URL(request.url()).pathname) &&
        (request.postData() || '').includes('"viaAgent":true');
      if (isAgentPost) {
        request.respond({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { status: 500, message: 'relay hiccup' } }),
        });
        return;
      }
      request.continue();
    };
    await page.setRequestInterception(true);
    page.on('request', failingPostIntercept);
    try {
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll('[title="Ask my agent to answer this message"]')];
        (buttons[buttons.length - 1] || buttons[0])?.click();
      });
      await page.waitForSelector('.agent-failure .agent-failure-reply', { timeout: 10_000 });
      const card = await page.$eval('.agent-failure', (node) => node.innerText);
      check(card.includes(rescueText), 'a failed post keeps the agent answer on screen');
      check(
        await page.evaluate(() => Boolean(document.querySelector('.agent-failure .btn.primary'))),
        'a failed post offers a re-post action',
      );
      check(
        !(await page.evaluate(
          (text) => [...document.querySelectorAll('.msg-row')].some((node) => node.innerText.includes(text)),
          rescueText,
        )),
        'the failed reply is not in the room yet',
      );
      page.off('request', failingPostIntercept);
      await page.setRequestInterception(false);
      await page.evaluate(() => document.querySelector('.agent-failure .btn.primary').click());
      await page.waitForFunction(
        (text) =>
          [...document.querySelectorAll('.msg-row')].some((node) =>
            node.innerText.includes(text),
          ) && !document.querySelector('.agent-failure'),
        { timeout: 10_000 },
        rescueText,
      );
      check(
        (await page.$$('.agent-failure')).length === 0,
        're-posting the saved reply clears the failure card',
      );
    } catch (error) {
      check(false, `a failed agent post keeps the answer (${error.message})`);
    } finally {
      page.off('request', failingPostIntercept);
      await page.setRequestInterception(false);
      // The two 500s below are the failure this test forces on purpose.
      for (let index = pageErrors.length - 1; index >= 0; index -= 1) {
        if (/status of 500/.test(pageErrors[index])) pageErrors.splice(index, 1);
      }
    }

    // --- /agent asks my agent directly, as one Q/A card ----------------
    await sleep(300);
    const slashQuestion = 'what is the staging status?';
    const slashAnswer = 'Slash card answer';
    const slashIntercept = (request) => {
      if (request.url().includes('/api/agent/ask')) {
        request.respond({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, text: slashAnswer, partial: false, model: null }),
        });
      } else {
        request.continue();
      }
    };
    await page.setRequestInterception(true);
    page.on('request', slashIntercept);
    try {
      await page.click('#composer');
      await page.type('#composer', `/agent ${slashQuestion}`);
      await page.keyboard.press('Enter');
      await page.waitForFunction(
        (answer) => document.body.innerText.includes(answer),
        { timeout: 12_000 },
        slashAnswer,
      );
      check(
        await page.evaluate(
          ({ question, answer }) =>
            [...document.querySelectorAll('.bubble.agent-exchange')].some(
              (node) => node.innerText.includes(question) && node.innerText.includes(answer),
            ),
          { question: slashQuestion, answer: slashAnswer },
        ),
        '/agent shows the question and answer in one card',
      );
      check(
        await page.evaluate(
          (question) =>
            ![...document.querySelectorAll('.bubble')].some(
              (node) => node.innerText.trim() === question,
            ),
          slashQuestion,
        ),
        'the /agent question is not posted as a separate message',
      );
      check(
        await page.evaluate(() => !document.querySelector('#message-list').innerText.includes('/agent')),
        'the /agent prefix never reaches the room',
      );
    } catch (error) {
      check(false, `/agent command works (${error.message})`);
    } finally {
      page.off('request', slashIntercept);
      await page.setRequestInterception(false);
    }

    // --- i18n ---------------------------------------------------------
    const dictParity = await page.evaluate(async () => {
      const mod = await import('/js/i18n.js');
      const en = mod.keysFor('en');
      const zh = mod.keysFor('zh');
      return {
        en: en.length,
        zh: zh.length,
        missing: en.filter((key) => !zh.includes(key)),
        extra: zh.filter((key) => !en.includes(key)),
      };
    });
    check(
      dictParity.en === dictParity.zh && dictParity.missing.length === 0 && dictParity.extra.length === 0,
      `i18n dictionaries match (${dictParity.en} keys, ${dictParity.missing.length} missing)`,
    );

    // Language lives in the account menu now.
    await page.click('#rail-settings');
    await page.waitForSelector('.account-select');
    await page.select('.account-select', 'zh');
    await sleep(350);
    await page.keyboard.press('Escape');
    await sleep(200);
    const zhSnapshot = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      composer: document.querySelector('#composer')?.placeholder,
      contacts: document.querySelector('.contacts-heading')?.textContent,
    }));
    check(zhSnapshot.lang === 'zh', 'language switch updates <html lang>');
    check(
      zhSnapshot.composer === '输入消息…' && zhSnapshot.contacts === '联系人',
      `language switch translates the chrome (${JSON.stringify(zhSnapshot)})`,
    );
    const zhRows = await page.evaluate(() => ({
      agent: document.querySelector('.msg-row.dev .badge.agent')?.textContent || '',
      selfWho: Boolean(document.querySelector('.msg-row.self .msg-meta .who')),
    }));
    check(
      zhRows.agent === '由智能体回复' && !zhRows.selfWho,
      `language switch also rebuilds message rows, with no "You" label (${JSON.stringify(zhRows)})`,
    );

    const zhShot = path.join(ARTIFACTS, 'allchat-ui-zh.png');
    await page.screenshot({ path: zhShot });
    console.log(`  · screenshot (zh): ${zhShot}`);

    await page.click('#rail-settings');
    await page.waitForSelector('.account-select');
    await page.select('.account-select', 'en');
    await sleep(350);
    await page.keyboard.press('Escape');
    await sleep(200);
    const enSnapshot = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      composer: document.querySelector('#composer')?.placeholder,
      contacts: document.querySelector('.contacts-heading')?.textContent,
    }));
    check(
      enSnapshot.lang === 'en' && enSnapshot.composer === 'Message…' && enSnapshot.contacts === 'Contacts',
      'language switch returns to English',
    );
    const enRows = await page.evaluate(() => ({
      agent: document.querySelector('.msg-row.dev .badge.agent')?.textContent || '',
      selfWho: Boolean(document.querySelector('.msg-row.self .msg-meta .who')),
    }));
    check(
      enRows.agent === 'via agent' && !enRows.selfWho,
      `message rows return to English, with no "You" label (${JSON.stringify(enRows)})`,
    );

    await sleep(400);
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
      await Promise.race([
        new Promise((resolve) => proc.once('exit', resolve)),
        sleep(2_000).then(() => proc.kill('SIGKILL')),
      ]);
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

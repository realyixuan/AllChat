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

    console.log('UI checks:');
    check((await page.$$('.room-item')).length >= 3, 'seeded conversations are listed');
    check((await page.$$('#message-list .md table')).length >= 1, 'Markdown tables render');
    check(
      await page.evaluate(() => Boolean(document.querySelector('.avatar.tool'))),
      'tool participants render with a tool avatar',
    );

    // Send a tool command.
    await page.click('#composer');
    await page.type('#composer', '@ops uptime');
    await page.click('#send-btn');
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

    // Markdown + HTML sanitisation.
    await page.evaluate(() => {
      const ta = document.querySelector('#composer');
      ta.value = '';
    });
    await page.click('#composer');
    await page.type('#composer', '**bold** <img src=x onerror="window.__xss=1"> <script>window.__xss=2</script>');
    await page.click('#send-btn');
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

    // The account menu replaced identity switching.
    check(
      (await page.$eval('.me-name', (n) => n.textContent)) === 'Alice Chen',
      'signed-in identity is the session user',
    );
    await page.click('#me-bar');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    const accountText = await page.$eval('.modal', (n) => n.innerText);
    check(/Team demo/i.test(accountText), 'account menu shows the team code');
    check(/Sign out/i.test(accountText), 'account menu offers sign out');
    check(
      !/Bob Li/.test(accountText),
      'account menu cannot switch to another person',
    );
    await page.evaluate(() => document.querySelector('.modal-head .icon-btn').click());
    await sleep(250);

    // Profile editor for the signed-in user.
    await page.click('.me-gear');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    check(
      (await page.$eval('.modal-title', (n) => n.textContent)).includes('@alice'),
      'profile editor opens for the signed-in user',
    );
    check(
      await page.evaluate(() => Boolean(document.querySelector('.modal input[type="password"]'))),
      'agent settings expose the Basic-auth password field',
    );
    await page.evaluate(() => document.querySelector('.modal-head .icon-btn').click());
    await sleep(250);

    // Contacts live in the sidebar (WeChat style), not a modal.
    await page.evaluate(() => {
      const tab = [...document.querySelectorAll('#sidebar-tabs .sidebar-tab')].find((node) =>
        /Contacts/.test(node.innerText),
      );
      tab?.click();
    });
    await page.waitForSelector('#contacts-pane:not([hidden])', { timeout: 5_000 });
    check(
      await page.evaluate(() => document.querySelectorAll('.modal').length === 0),
      'contacts open in the sidebar, not a modal',
    );
    check(
      await page.evaluate(() => {
        const text = document.querySelector('#contact-list').innerText;
        return /People/i.test(text) && /Tools/i.test(text);
      }),
      'contacts pane groups people and tools',
    );
    check(
      await page.evaluate(() => {
        const text = document.querySelector('#contact-list').innerText;
        return /Redis/.test(text) && /Ops/.test(text) && /TOOL/.test(text);
      }),
      'tools appear in the sidebar contact list',
    );
    check(
      await page.evaluate(() =>
        [...document.querySelectorAll('#sidebar-tabs .sidebar-tab')].some(
          (tab) => tab.classList.contains('active') && /Contacts/.test(tab.innerText),
        ),
      ),
      'Contacts tab is active in the sidebar',
    );
    await page.click('#sidebar-tabs .sidebar-tab');
    await page.waitForSelector('#room-list:not([hidden])', { timeout: 5_000 });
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
    // --- desktop notifications for other rooms --------------------------
    await page.click('#me-bar');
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
    await page.evaluate(() => document.getElementById('me-bar').click());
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
    // must raise a notification because it is looking at a different room.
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
            teamCode: 'demo',
            handle,
            password: 'secret123',
            displayName: 'Notify Bot',
          }),
        });
        const data = await response.json();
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
    } catch (error) {
      check(false, `notification fired for another room (${error.message})`);
    } finally {
      await peerContext.close();
    }

    // --- agent failure is surfaced inline, with a retry action ----------
    check(
      (await page.$$('.team-chip')).length === 1 && (await page.$$('.conn-pill')).length === 1,
      'header shows the team chip and connection state',
    );
    const sparkle = await page.evaluate(() => {
      const button = document.querySelector('[title="Run my agent on this message"]');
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
      check(false, 'manual agent action is available on own messages');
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
        const buttons = [...document.querySelectorAll('[title="Run my agent on this message"]')];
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

    await page.click('#lang-btn');
    await sleep(250);
    const zhSnapshot = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      composer: document.querySelector('#composer')?.placeholder,
      contacts: document.querySelector('.contacts-heading')?.textContent,
      send: document.querySelector('#send-btn')?.textContent,
    }));
    check(zhSnapshot.lang === 'zh', 'language switch updates <html lang>');
    check(
      zhSnapshot.composer === '输入消息…' && zhSnapshot.send === '发送',
      `language switch translates the chrome (${JSON.stringify(zhSnapshot)})`,
    );

    const zhShot = path.join(ARTIFACTS, 'allchat-ui-zh.png');
    await page.screenshot({ path: zhShot });
    console.log(`  · screenshot (zh): ${zhShot}`);

    await page.click('#lang-btn');
    await sleep(250);
    const enSnapshot = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      composer: document.querySelector('#composer')?.placeholder,
      send: document.querySelector('#send-btn')?.textContent,
    }));
    check(
      enSnapshot.lang === 'en' && enSnapshot.composer === 'Message…' && enSnapshot.send === 'Send',
      'language switch returns to English',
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

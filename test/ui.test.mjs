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
  const relayProc = spawn(python, ['-m', 'allchat', 'relay'], {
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
      ['-m', 'allchat', 'client', '--relay', relayBase, '--port', String(clientPort), '--host', '127.0.0.1'],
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

    await page.goto(base, { waitUntil: 'networkidle0', timeout: 30_000 });
    await page.waitForSelector('.room-item', { timeout: 10_000 });
    await page.waitForFunction(() => document.querySelectorAll('.msg-row').length > 5, { timeout: 10_000 });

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

    // Identity switch + tools in the participant list.
    await page.click('#me-bar');
    await page.waitForSelector('.modal .list-row', { timeout: 5_000 });
    check(
      await page.evaluate(() => /tools/i.test(document.querySelector('.modal').innerText)),
      'identity panel lists tools alongside people',
    );
    check(
      await page.evaluate(() => /Redis/.test(document.querySelector('.modal').innerText)),
      'Redis is visible as a user in the identity panel',
    );
    const switched = await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.modal .list-row')];
      const row = rows.find((node) => node.innerText.includes('Bob Li'));
      if (!row) return false;
      row.click();
      return true;
    });
    await sleep(600);
    check(switched && (await page.$eval('.me-name', (n) => n.textContent)) === 'Bob Li', 'identity switches to Bob');

    // Profile editor.
    await page.click('.me-gear');
    await page.waitForSelector('.modal', { timeout: 5_000 });
    check(
      (await page.$eval('.modal-title', (n) => n.textContent)).includes('@bob'),
      'profile editor opens for the current identity',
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

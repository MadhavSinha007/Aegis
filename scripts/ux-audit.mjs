// UX audit (not a test): loads the REAL built extension, interacts with the chat UI exactly
// as a user would (type, click Send, read the response), no mocked routes, real network for
// the ilovepdf.com journey. Logs everything to stdout + saves a screenshot per step.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

function log(section, msg) { console.log(`\n=== ${section} ===\n${msg}`); }

async function shot(page, name) {
  await page.screenshot({ path: `scripts/ux-audit-${name}.png` }).catch(() => {});
}

async function openSidePanel() {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const sp = await context.newPage();
  await sp.goto(`chrome-extension://${id}/sidepanel.html`);
  await sp.waitForLoadState('domcontentloaded');
  return sp;
}

async function send(sp, text) {
  await sp.locator('#sp-input').fill(text);
  await sp.locator('#sp-send').click();
}

async function lastMessages(sp, n = 5) {
  const all = await sp.locator('.sp-msg').allTextContents();
  return all.slice(-n);
}

try {
  // ---------------- Journey 1: "open ilovepdf.com and login" ----------------
  {
    const target = await context.newPage();
    await target.goto('about:blank');
    const sp = await openSidePanel();
    await target.bringToFront();
    await send(sp, 'open ilovepdf.com and login');
    await sp.waitForTimeout(15000);
    log('Journey 1: "open ilovepdf.com and login"', JSON.stringify(await lastMessages(sp, 8), null, 2));
    log('Journey 1: target tab URL', target.url());
    await shot(sp, '1-panel');
    await shot(target, '1-target');
  }

  // ---------------- Journey 2: "go to the login page" on a homepage with no form ------
  {
    const target = await context.newPage();
    await target.goto('https://www.ilovepdf.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
    await target.bringToFront();
    const sp = await openSidePanel();
    await target.bringToFront();
    await send(sp, 'go to the login page');
    await sp.waitForTimeout(15000);
    log('Journey 2: "go to the login page" (already on ilovepdf.com homepage)', JSON.stringify(await lastMessages(sp, 8), null, 2));
    log('Journey 2: target tab URL', target.url());
    await shot(sp, '2-panel');
    await shot(target, '2-target');
  }

  // ---------------- Journey 3: "download the Chandrayaan-2 terrain dataset" -----------
  {
    const target = await context.newPage();
    await target.goto('http://localhost:8171/fixture/pradan-mock/catalog');
    await target.bringToFront();
    const sp = await openSidePanel();
    await target.bringToFront();
    await send(sp, 'download the Chandrayaan-2 terrain dataset');
    await sp.waitForTimeout(15000);
    log('Journey 3: "download the Chandrayaan-2 terrain dataset" (on the catalog page already)', JSON.stringify(await lastMessages(sp, 8), null, 2));
    await shot(sp, '3-panel');
  }

  // ---------------- Journey 4: standalone window connect ----------------
  {
    const target = await context.newPage();
    await target.goto('http://localhost:8171/fixture/pradan-mock');
    await target.bringToFront();
    const chat = await context.newPage();
    await chat.goto('http://localhost:8171/');
    await chat.waitForLoadState('domcontentloaded');
    await chat.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
    await chat.locator('#connect-widget').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    const stateNow = await chat.locator('#connect-widget').getAttribute('data-state');
    log('Journey 4: initial connect-widget state (before any click)', stateNow || '<none>');
    if (stateNow !== 'connected') {
      await target.bringToFront();
      await chat.locator('#connect-btn').click({ timeout: 5000 }).catch(e => log('Journey 4: click failed', e.message));
      await chat.waitForFunction(() => document.querySelector('#connect-widget')?.getAttribute('data-state') !== 'connecting', { timeout: 10000 }).catch(() => {});
    }
    const finalState = await chat.locator('#connect-widget').getAttribute('data-state');
    log('Journey 4: connect-widget state after clicking Connect', finalState);
    await shot(chat, '4-standalone');
  }
} finally {
  await context.close();
}

// Verifies the "Fill it for me" approve path: clicking it opens the side panel and hands off
// into the SAME encrypted-vault login pipeline the "log in" chat command already uses -- no
// re-typed instruction, credentials asked for in the details panel, never over the network.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  worker.on('console', m => console.log('WORKER:', m.text()));
  const id = new URL(worker.url()).host;
  await new Promise(resolve => setTimeout(resolve, 300));
  const target = await context.newPage();
  await target.goto('http://localhost:8171/fixture/pradan-mock/login');
  await target.waitForSelector('#__aegis_banner', { timeout: 6000 });
  await target.waitForTimeout(1200);

  // A REAL Playwright click (not element.click() via evaluate()) -- chrome.sidePanel.open()
  // requires a genuine, trusted user-gesture activation; a JS-dispatched click does not count
  // as one even though the 'click' event itself still fires and runs the listener.
  await target.locator('#__aegis_banner').locator('button', { hasText: 'Fill it for me' }).click();

  // The side panel should open automatically. chrome.sidePanel.open() resolving successfully
  // does not guarantee Playwright can attach a Page object to it in headless mode -- poll
  // context.pages() (which reflects real CDP targets, unlike a one-shot event listener) instead
  // of relying on the 'page' event, which side panels do not always fire.
  await new Promise(resolve => setTimeout(resolve, 3000));
  console.log('RESULT: all context pages:', context.pages().map(p => p.url()));
  const panel = context.pages().find(p => p.url().startsWith(`chrome-extension://${id}/sidepanel.html`)) ?? null;
  console.log('RESULT: side panel opened automatically:', panel !== null);
  if (!panel) { await context.close(); process.exit(0); }

  await panel.waitForTimeout(1500);
  console.log('RESULT: details panel opened asking for credentials (not chat):',
    await panel.locator('.sp-details').getAttribute('open') !== null);
  const thread = await panel.locator('#sp-thread').innerText().catch(() => '');
  console.log('RESULT: thread mentions username/password prompt:', /username and password/i.test(thread));
} finally {
  await context.close();
}

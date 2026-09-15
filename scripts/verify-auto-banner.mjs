// Verifies the new auto-trigger, on-page "sign-in form detected" banner: navigating a tab to a
// real login page (no chat command, no user action) should, within a few seconds, show a
// scanning state then an approve/dismiss card -- entirely local, never touching the network for
// the detection itself. Real running server, real built extension, local pradan-mock fixture.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  // Give the extension's service worker a moment to actually start and register its listeners
  // before navigating -- matches a real already-running browser, where the SW has long since
  // spun up from prior activity (this fresh, cold-launched test profile is the unrealistic case).
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  worker.on('console', m => console.log('WORKER:', m.text()));
  await new Promise(resolve => setTimeout(resolve, 300));
  const target = await context.newPage();
  await target.goto('http://localhost:8171/fixture/pradan-mock/login');

  console.log('RESULT: banner host appears within 6s:',
    await target.waitForSelector('#__aegis_banner', { timeout: 6000 }).then(() => true).catch(() => false));

  // Read the shadow DOM text over time to observe the scanning -> found transition.
  const readText = () => target.evaluate(() => {
    const host = document.getElementById('__aegis_banner');
    return host?.shadowRoot?.querySelector('.card')?.textContent ?? null;
  });
  console.log('RESULT: initial banner text:', await readText());
  await target.waitForTimeout(1200);
  const foundText = await readText();
  console.log('RESULT: banner text after ~1.2s:', foundText);
  console.log('RESULT: shows approve/dismiss buttons:', /Fill it for me/.test(foundText || '') && /Not now/.test(foundText || ''));

  // Clicking "Not now" should remove the banner locally, no network call needed.
  await target.evaluate(() => {
    const host = document.getElementById('__aegis_banner');
    const btn = [...(host?.shadowRoot?.querySelectorAll('button') ?? [])].find(b => b.textContent === 'Not now');
    btn?.click();
  });
  await target.waitForTimeout(300);
  console.log('RESULT: banner removed after Not now:', await target.$('#__aegis_banner') === null);

  // A second, unrelated page (no login form) should never show the banner at all.
  const plain = await context.newPage();
  await plain.goto('http://localhost:8171/fixture/pradan-mock/catalog');
  await plain.waitForTimeout(2000);
  console.log('RESULT: no banner on a non-login page:', await plain.$('#__aegis_banner') === null);
} finally {
  await context.close();
}

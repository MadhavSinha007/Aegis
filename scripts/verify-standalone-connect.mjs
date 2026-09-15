// One-off manual verification script (not part of the test suite): opens the REAL standalone
// chat window against the ACTUAL running dev server + built extension, connects to a real
// target tab, sends a page-aware instruction, and saves screenshots as tangible evidence.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const target = await context.newPage();
  await target.goto('http://localhost:8171/fixture/pradan-mock');
  await target.bringToFront();

  const chat = await context.newPage();
  await chat.goto('http://localhost:8171/');
  await chat.waitForLoadState('domcontentloaded');
  await chat.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await chat.locator('#connect-widget').waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});

  await target.bringToFront();
  const stateNow = await chat.locator('#connect-widget').getAttribute('data-state');
  console.log('initial connect-widget data-state:', stateNow);
  if (stateNow !== 'connected') {
    await chat.locator('#connect-btn').click({ timeout: 5000 }).catch(async e => {
      console.log('connect-btn click failed:', e.message);
    });
  }
  await chat.waitForFunction(
    () => document.querySelector('#connect-widget')?.getAttribute('data-state') !== 'connecting',
    { timeout: 10000 },
  ).catch(() => {});
  const finalState = await chat.locator('#connect-widget').getAttribute('data-state');
  console.log('connect-widget data-state:', finalState);
  await chat.screenshot({ path: 'scripts/verify-standalone-connect-1-after-connect.png' });

  if (finalState === 'connected') {
    await chat.locator('#prompt').fill('scan this page');
    await chat.locator('#send').click();
    await chat.waitForTimeout(6000);
    await chat.screenshot({ path: 'scripts/verify-standalone-connect-2-after-action.png' });
  }
} finally {
  await context.close();
}

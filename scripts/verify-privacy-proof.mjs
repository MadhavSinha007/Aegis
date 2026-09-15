// Drives a real scan/fill against the local pradan-mock fixture, then opens the new full-tab
// "Privacy proof" report and screenshots it -- proof the report renders real data from an
// actual scan (Schema A payload, disclosure counts, redaction result, field overlay), not
// placeholder content.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  worker.on('console', m => { if (/DEBUG/.test(m.text())) console.log('WORKER:', m.text()); });
  const id = new URL(worker.url()).host;

  const target = await context.newPage();
  await target.goto('http://localhost:8171/fixture/pradan-mock/login');

  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);

  await panel.locator('.sp-details summary').click();
  await panel.locator('#sp-username').fill('demo.researcher');
  await panel.locator('#sp-password').fill('tr0ub4dor&3-hunter2-do-not-leak-me');
  await panel.locator('#sp-username').dispatchEvent('change');
  await panel.locator('#sp-password').dispatchEvent('change');

  await panel.locator('#sp-input').fill('log in');
  await target.bringToFront();
  await panel.locator('#sp-send').click();
  await panel.locator('#sp-step-confirm-dialog[open]').waitFor({ timeout: 20_000 }).catch(() => {});
  if (await panel.locator('#sp-step-confirm-approve').isVisible().catch(() => false)) {
    await panel.locator('#sp-step-confirm-approve').click();
  }
  await panel.waitForTimeout(4000);

  console.log('RESULT: fill completed (thread text):', (await panel.locator('#sp-thread').innerText()).slice(-200));

  const [report] = await Promise.all([
    context.waitForEvent('page'),
    panel.locator('#sp-privacy-proof').click(),
  ]);
  await report.waitForLoadState('networkidle');
  await report.waitForTimeout(500);

  const bannerText = await report.locator('#rp-banner').textContent();
  const statsText = await report.locator('#rp-stats').innerText();
  const payloadText = await report.locator('#rp-payload').textContent();
  console.log('RESULT: banner:', bannerText);
  console.log('RESULT: stats:', statsText.replace(/\n/g, ' | '));
  console.log('RESULT: payload has real fields (contains "kind"):', (payloadText || '').includes('"kind"'));
  console.log('RESULT: payload never contains the real username/password:',
    !(payloadText || '').includes('demo.researcher') && !(payloadText || '').includes('tr0ub4dor'));

  const overlayInfo = await report.evaluate(() => document.querySelectorAll('#rp-overlay-boxes .rp-box').length);
  console.log('RESULT: overlay boxes drawn:', overlayInfo);

  await report.screenshot({ path: 'scripts/verify-privacy-proof-report.png', fullPage: true });
  console.log('RESULT: screenshot saved to scripts/verify-privacy-proof-report.png');
} finally {
  await context.close();
}

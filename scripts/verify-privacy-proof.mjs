// Drives a real scan/fill against the local pradan-mock fixture, then opens the new "Privacy
// proof" panel and screenshots it -- proof the panel renders real data from an actual scan
// (Schema A payload, disclosure counts, redaction result), not placeholder content.
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, viewport: { width: 460, height: 900 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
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

  await panel.locator('#sp-privacy-proof').click();
  await panel.locator('#sp-privacy-proof-dialog[open]').waitFor({ timeout: 5000 });
  await panel.waitForTimeout(300);

  const bannerText = await panel.locator('#sp-proof-banner').textContent();
  const statsText = await panel.locator('#sp-proof-stats').innerText();
  const payloadText = await panel.locator('#sp-proof-payload').textContent();
  console.log('RESULT: banner:', bannerText);
  console.log('RESULT: stats:', statsText.replace(/\n/g, ' | '));
  console.log('RESULT: payload has real fields (contains "kind"):', (payloadText || '').includes('"kind"'));
  console.log('RESULT: payload never contains the real username/password:',
    !(payloadText || '').includes('demo.researcher') && !(payloadText || '').includes('tr0ub4dor'));

  const imgInfo = await panel.evaluate(() => {
    const orig = document.getElementById('sp-proof-original');
    const red = document.getElementById('sp-proof-redacted');
    const imagesBox = document.getElementById('sp-proof-images');
    return {
      imagesHidden: imagesBox?.hidden,
      origSrcLen: orig?.getAttribute('src')?.length ?? 0, origNatW: orig?.naturalWidth ?? 0, origNatH: orig?.naturalHeight ?? 0,
      redSrcLen: red?.getAttribute('src')?.length ?? 0, redNatW: red?.naturalWidth ?? 0, redNatH: red?.naturalHeight ?? 0,
    };
  });
  console.log('RESULT: image diagnostics:', JSON.stringify(imgInfo));

  await panel.screenshot({ path: 'scripts/verify-privacy-proof-panel.png' });
  console.log('RESULT: screenshot saved to scripts/verify-privacy-proof-panel.png');
} finally {
  await context.close();
}

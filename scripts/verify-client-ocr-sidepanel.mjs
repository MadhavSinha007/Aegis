// The side panel's vision gate (sidepanel.ts's inspectCapture(), used by the "log in" chat flow
// / the auto-detect banner's hand-off) is the one that actually calls analyzeScene() -- NOT the
// popup's multi-field "Scan this form" tab, which uses a separate, older inspectScreenshot()
// check unrelated to the client-OCR migration. This verifies client-side OCR engages on THAT
// real path, using the local pradan-mock fixture (matches the actual PRADAN demo flow).
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
const analyzerCalls = [];
context.on('request', req => {
  const url = req.url();
  if (url.startsWith('http://localhost:8271/')) {
    const pathname = new URL(url).pathname;
    analyzerCalls.push(pathname);
    if (pathname === '/analyze/scene') {
      const body = req.postData() || '';
      console.log('DEBUG /analyze/scene body has imageBase64:', body.includes('"imageBase64"'), 'length:', body.length);
    }
  }
});
try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  worker.on('console', m => console.log('WORKER:', m.text()));

  const target = await context.newPage();
  await target.goto('http://localhost:8171/fixture/pradan-mock/login');

  const id = new URL(worker.url()).host;
  const panel = await context.newPage();
  panel.on('console', m => console.log('PANEL:', m.text()));
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);

  // Save credentials first -- "log in" with nothing saved short-circuits client-side (asking
  // for details) before it ever reaches the vision gate this script means to exercise.
  await panel.locator('.sp-details summary').click();
  await panel.locator('#sp-username').fill('demo.researcher');
  await panel.locator('#sp-password').fill('tr0ub4dor&3-hunter2-do-not-leak-me');
  await panel.locator('#sp-username').dispatchEvent('change');
  await panel.locator('#sp-password').dispatchEvent('change');

  await panel.locator('#sp-input').fill('log in');
  await target.bringToFront();
  await panel.locator('#sp-send').click();
  await panel.waitForTimeout(6000);

  console.log('RESULT: analyzer calls observed:', JSON.stringify(analyzerCalls));
  console.log('RESULT: old combined /analyze/scene (image+OCR) never called:', !analyzerCalls.includes('/analyze/scene'));
  console.log('RESULT: /analyze/scene-text-only (client-OCR text) called:', analyzerCalls.includes('/analyze/scene-text-only'));
  console.log('RESULT: /analyze/faces-only (still server-side) called:', analyzerCalls.includes('/analyze/faces-only'));
} finally {
  await context.close();
}

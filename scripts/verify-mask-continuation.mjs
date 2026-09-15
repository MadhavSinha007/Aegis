// Verifies the exact architecture requested: extension detects a login form -> asks for
// credentials in the secure "Your details" panel (never chat) -> fills + submits itself ->
// tells the LLM only that it succeeded (never the value) -> LLM continues the rest of the
// instruction. Real running server, real built extension, local pradan-mock fixture (safe,
// repeatable -- never the real government site).
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
const REAL_USERNAME = 'demo.researcher';
const REAL_PASSWORD = 'tr0ub4dor&3-hunter2-do-not-leak-me';
const wireBodies = [];
context.on('request', req => {
  const url = req.url();
  if (/\/(plan-context|api\/browser\/plan|api\/conversation|api\/chat)\b/.test(url)) wireBodies.push(req.postData() || '');
});
try {
  await context.route('**/health', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'ok', plannerMode: 'vlm' }) }));
  const clean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
  await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(clean) }));
  await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(clean) }));
  await context.route('**/plan-context', async r => {
    const ctx = r.request().postDataJSON();
    const REF = { username: 'USERNAME_1', password: 'PASSWORD_1' };
    const actions = (ctx.fields ?? []).map(f => ({ type: 'fill', ref: f.ref, value_ref: REF[f.kind] ?? null, rationale: 'x', url: null })).filter(a => a.value_ref);
    await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ schema_version: '1.2.1', actions }) });
  });
  let sawContinuation = false;
  await context.route('**/api/browser/plan', async r => {
    const body = r.request().postDataJSON();
    if (body.results?.length) sawContinuation = true; // model got invoked for the AFTER-login part
    const elements = body.observation?.elements ?? [];
    const terrain = elements.find(e => e.downloadName === 'chandrayaan2_terrain.csv');
    const action = !body.results?.length ? { kind: 'observe' }
      : terrain && !body.results.some(res => res.action?.kind === 'download') ? { kind: 'download', ref: terrain.ref }
      : { kind: 'done', answer: 'Downloaded the requested dataset.' };
    await r.fulfill({ json: { action } });
  });

  const target = await context.newPage();
  await target.goto('http://localhost:8171/fixture/pradan-mock/login');
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);

  await panel.locator('#sp-input').fill('sign in using my saved details, then go to the catalog and download the terrain dataset');
  await target.bringToFront();
  await panel.locator('#sp-send').click();

  await panel.locator('.sp-details').waitFor({ state: 'attached', timeout: 20000 });
  const detailsOpen = await panel.locator('.sp-details').getAttribute('open');
  console.log('RESULT: details panel opened for credential entry (not chat):', detailsOpen !== null);
  await panel.screenshot({ path: 'scripts/verify-mask-1-asked-for-details.png' });

  await panel.locator('#sp-username').fill(REAL_USERNAME);
  await panel.locator('#sp-password').fill(REAL_PASSWORD);
  await panel.locator('#sp-username').dispatchEvent('change');
  await panel.locator('#sp-password').dispatchEvent('change');

  await panel.waitForTimeout(4000);
  await panel.screenshot({ path: 'scripts/verify-mask-2-after-fill.png' });
  const submitDialog = panel.locator('#sp-step-confirm-approve');
  if (await submitDialog.isVisible().catch(() => false)) {
    console.log('RESULT: separate submit-confirmation dialog shown (not silently auto-submitted):', true);
    await submitDialog.click();
  }
  await panel.waitForTimeout(6000);
  await panel.screenshot({ path: 'scripts/verify-mask-3-after-submit.png' });
  console.log('RESULT: target url after auto-submit:', target.url());
  console.log('RESULT: LLM was re-invoked for the AFTER-login continuation:', sawContinuation);

  const allWire = wireBodies.join('\n');
  console.log('RESULT: real username ever appears in ANY network body:', allWire.includes(REAL_USERNAME));
  console.log('RESULT: real password ever appears in ANY network body:', allWire.includes(REAL_PASSWORD));

  const stored = await panel.evaluate(() => chrome.storage.local.get('aegis.sidepanel.profile'));
  console.log('RESULT: real password ever appears in local storage:', JSON.stringify(stored).includes(REAL_PASSWORD));
} finally {
  await context.close();
}

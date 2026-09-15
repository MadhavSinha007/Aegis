// Fresh, no-mock UX replay through the built extension side-panel UI and live local Qwen.
// It types every instruction a judge would type and writes a value-free evidence trace.
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const outDir = resolve('fixtures/pradan-mock/results');
await mkdir(outDir, { recursive: true });
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, acceptDownloads: true,
  args: [`--disable-extensions-except=${resolve('dist')}`, `--load-extension=${resolve('dist')}`],
});
const trace = { startedAt: new Date().toISOString(), liveQwen: true, steps: [], privacy: {} };
const USERNAME = 'ux.audit.researcher';
const PASSWORD = 'Aegis-audit-only-9!';
let target;

async function snap(page, name) {
  await page.screenshot({ path: resolve(outDir, `${name}.png`), fullPage: true });
}
async function record(step, panel, extra = {}) {
  const messages = await panel.locator('.sp-msg').allTextContents();
  trace.steps.push({ step, messages: messages.slice(-6), targetUrl: target?.url() || '', ...extra });
  await snap(panel, `${String(trace.steps.length).padStart(2, '0')}-${step}-panel`);
  if (target && !target.isClosed()) await snap(target, `${String(trace.steps.length).padStart(2, '0')}-${step}-page`);
}
async function send(panel, text) {
  await panel.locator('#sp-input').fill(text);
  await panel.locator('#sp-send').click();
}
async function waitForBrowserDialogOrUrl(panel, urlPart) {
  await Promise.race([
    panel.getByRole('dialog').waitFor({ state: 'visible', timeout: 60_000 }),
    target.waitForURL(url => url.href.includes(urlPart), { timeout: 60_000 }),
  ]).catch(() => {});
  if (await panel.getByRole('dialog').isVisible().catch(() => false)) {
    const description = await panel.getByRole('dialog').innerText();
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    return description;
  }
  return '';
}

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  target = await context.newPage();
  await target.goto('about:blank');
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await panel.evaluate(() => chrome.storage.local.clear());
  await panel.locator('#sp-new').click();
  // Let the shared-history clear response and one background resync settle before the first
  // typed turn, so the evidence trace is a truly fresh conversation.
  await panel.waitForTimeout(2200);
  if (await panel.locator('.sp-msg.user').count()) throw new Error('Shared conversation did not clear before audit.');

  await send(panel, 'open PRADAN');
  await panel.locator('#sp-send').waitFor({ state: 'visible' });
  await panel.waitForFunction(() => !document.querySelector('#sp-send')?.disabled, null, { timeout: 60_000 });
  target = context.pages().find(p => p.url().includes('/fixture/pradan-mock'));
  if (!target) throw new Error('PRADAN landing page did not open from about:blank.');
  await record('open-pradan', panel);

  await target.bringToFront();
  await send(panel, 'go to the login page');
  const loginConfirmation = await waitForBrowserDialogOrUrl(panel, '/fixture/pradan-mock/login');
  await target.waitForURL(url => url.href.includes('/fixture/pradan-mock/login'), { timeout: 60_000 });
  await panel.waitForFunction(() => !document.querySelector('#sp-send')?.disabled, null, { timeout: 60_000 });
  await record('click-login', panel, { confirmation: loginConfirmation });

  await send(panel, 'log in');
  await panel.locator('.sp-msg.system').last().waitFor({ state: 'visible' });
  const credentialPrompt = await panel.locator('.sp-msg.system').last().innerText();
  if (!credentialPrompt.includes('Add the missing username and password')) throw new Error('Secure credential prompt was not shown.');
  await record('credential-prompt', panel, { promptShownInDetailsPanel: true });

  await panel.locator('#sp-username').fill(USERNAME);
  await panel.locator('#sp-password').fill(PASSWORD);
  await panel.locator('#sp-username').dispatchEvent('change');
  await panel.locator('#sp-password').dispatchEvent('change');
  await panel.waitForTimeout(500);
  const stored = JSON.stringify(await panel.evaluate(() => chrome.storage.local.get('aegis.sidepanel.profile')));
  trace.privacy.encryptedAtRest = !stored.includes(USERNAME) && !stored.includes(PASSWORD);

  await target.bringToFront();
  await send(panel, 'log in');
  await panel.locator('#sp-step-confirm-dialog').waitFor({ state: 'visible', timeout: 90_000 });
  const submitConfirmation = await panel.locator('#sp-step-confirm-detail').innerText();
  await panel.locator('#sp-step-confirm-approve').click();
  await target.waitForURL(url => url.href.includes('/fixture/pradan-mock/catalog'), { timeout: 60_000 });
  await record('reference-fill-and-submit', panel, { submitConfirmation, refsOnly: true });

  await target.bringToFront();
  await send(panel, 'download the Chandrayaan-2 terrain dataset from this catalog');
  await panel.getByRole('dialog').waitFor({ state: 'visible', timeout: 90_000 });
  const downloadConfirmation = await panel.getByRole('dialog').innerText();
  const downloadPromise = target.waitForEvent('download', { timeout: 60_000 });
  await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
  const download = await downloadPromise;
  await panel.waitForFunction(() => !document.querySelector('#sp-send')?.disabled, null, { timeout: 90_000 });
  await record('single-download', panel, {
    confirmation: downloadConfirmation,
    filename: download.suggestedFilename(),
  });

  trace.privacy.credentialsAbsentFromTrace = !JSON.stringify(trace).includes(USERNAME) && !JSON.stringify(trace).includes(PASSWORD);
  trace.completedAt = new Date().toISOString();
  await writeFile(resolve(outDir, 'ux-audit-live-qwen.json'), JSON.stringify(trace, null, 2));
  console.log(JSON.stringify(trace, null, 2));
} catch (error) {
  trace.failure = error instanceof Error ? error.message : String(error);
  trace.failedAt = new Date().toISOString();
  const panel = context.pages().find(p => p.url().includes('sidepanel.html'));
  if (panel) {
    trace.visibleMessagesAtFailure = await panel.locator('.sp-msg').allTextContents().catch(() => []);
    await snap(panel, 'failure-panel').catch(() => {});
  }
  await writeFile(resolve(outDir, 'ux-audit-live-qwen.json'), JSON.stringify(trace, null, 2));
  throw error;
} finally {
  await context.close();
}

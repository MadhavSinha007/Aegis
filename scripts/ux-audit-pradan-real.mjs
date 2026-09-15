// Real-site smoke replay through the built extension and live local Qwen. It reaches ISSDC
// SSO and proves reference filling, then DENIES submit because this audit has no user account.
import { chromium } from 'playwright';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true, timeout: 30000,
  args: [`--disable-extensions-except=${resolve('dist')}`, `--load-extension=${resolve('dist')}`],
});
const trace = { startedAt: new Date().toISOString(), site: 'https://pradan.issdc.gov.in/', liveQwen: true, steps: [] };
context.setDefaultTimeout(15000);
trace.plannerInputs = [];
const DUMMY_USER = 'aegis-real-site-smoke';
const DUMMY_PASSWORD = 'not-a-real-account-9!';
try {
  context.on('request', request => {
    if (!request.url().endsWith('/api/browser/plan')) return;
    try {
      const body = request.postDataJSON();
      trace.plannerInputs.push({
        pageRoles: body.observation?.pageRoles ?? [],
        semanticElements: (body.observation?.elements ?? []).map(element => ({ tag: element.tag, type: element.type, label: element.label })),
        verifiedKinds: (body.results ?? []).map(result => result.action?.kind),
      });
    } catch { /* diagnostics are best effort */ }
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  await context.newPage();
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.evaluate(() => chrome.storage.local.clear());
  await panel.locator('#sp-new').click();
  await panel.waitForTimeout(2000);
  const send = async text => { console.log('Instruction:', text); await panel.locator('#sp-input').fill(text); await panel.locator('#sp-send').click(); };

  await send('open PRADAN');
  await panel.waitForFunction(() => !document.querySelector('#sp-send')?.disabled, null, { timeout: 60_000 });
  const openError = panel.locator('.sp-msg.error').last();
  if (await openError.isVisible()) throw new Error(await openError.innerText());
  const target = context.pages().find(p => p.url().startsWith('https://pradan.issdc.gov.in/'));
  if (!target) throw new Error('The real PRADAN portal did not open.');
  trace.steps.push({ instruction: 'open PRADAN', finalUrl: target.url() });

  await send('log in');
  await panel.locator('.sp-msg.system').last().waitFor({ state: 'visible' });
  if (!(await panel.locator('.sp-msg.system').last().innerText()).includes('Add the missing username')) {
    throw new Error('The secure credential prompt was not shown.');
  }
  trace.steps.push({ instruction: 'log in', secureDetailsPrompt: true });

  await panel.locator('#sp-username').fill(DUMMY_USER);
  await panel.locator('#sp-password').fill(DUMMY_PASSWORD);
  await panel.locator('#sp-username').dispatchEvent('change');
  await panel.locator('#sp-password').dispatchEvent('change');
  await panel.waitForTimeout(500);
  const stored = JSON.stringify(await panel.evaluate(() => chrome.storage.local.get('aegis.sidepanel.profile')));

  await target.bringToFront();
  await send('log in');
  // Qwen owns the route discovery. The auditor only approves the concrete semantic clicks it
  // proposes; it never clicks a PRADAN link or navigates to an internal URL itself.
  const plannerChosenActions = [];
  trace.plannerChosenActions = plannerChosenActions;
  const deadline = Date.now() + 120_000;
  while (!(await panel.locator('#sp-step-confirm-dialog').isVisible().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('Qwen did not reach the login form before the audit deadline.');
    const error = panel.locator('.sp-msg.error').last();
    if (await error.isVisible().catch(() => false)) throw new Error(await error.innerText());
    const browserDialog = panel.locator('dialog[open]');
    const allow = panel.getByRole('button', { name: 'Allow action', exact: true });
    if (await allow.isVisible().catch(() => false)) {
      plannerChosenActions.push((await browserDialog.innerText()).slice(0, 500));
      console.log('Agent proposed:', plannerChosenActions.at(-1));
      await allow.click();
    }
    await panel.waitForTimeout(250);
  }
  const ssoHeading = await target.getByRole('heading', { name: 'Sign in to your account' }).isVisible().catch(() => false);
  const usernameFilled = await target.getByLabel('Username or email').inputValue().catch(() => '');
  const passwordFilled = await target.getByLabel('Password').inputValue().catch(() => '');
  const confirmation = await panel.locator('#sp-step-confirm-detail').innerText();
  await panel.locator('#sp-step-confirm-deny').click();
  trace.steps.push({
    instruction: 'log in', reachedIssdcSso: ssoHeading,
    usernameReferenceResolved: usernameFilled === DUMMY_USER,
    passwordReferenceResolved: passwordFilled === DUMMY_PASSWORD,
    plannerChosenActions,
    submitConfirmationShown: /submit/i.test(confirmation), submitDeniedForSmokeAudit: true,
  });
  trace.encryptedAtRest = !stored.includes(DUMMY_USER) && !stored.includes(DUMMY_PASSWORD);
  trace.dummyCredentialsAbsentFromTrace = !JSON.stringify(trace).includes(DUMMY_USER) && !JSON.stringify(trace).includes(DUMMY_PASSWORD);
  trace.completedAt = new Date().toISOString();
  await panel.screenshot({ path: resolve('fixtures/pradan-mock/results/real-pradan-sso-panel.png'), fullPage: true });
  await target.screenshot({ path: resolve('fixtures/pradan-mock/results/real-pradan-sso-page.png'), fullPage: true });
  await writeFile(resolve('fixtures/pradan-mock/results/ux-audit-real-pradan.json'), JSON.stringify(trace, null, 2));
  console.log(JSON.stringify(trace, null, 2));
} catch (error) {
  trace.failure = error instanceof Error ? error.message : String(error);
  await writeFile(resolve('fixtures/pradan-mock/results/ux-audit-real-pradan.json'), JSON.stringify(trace, null, 2));
  throw error;
} finally {
  await context.close();
}

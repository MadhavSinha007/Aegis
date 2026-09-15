import { test, expect, chromium } from '@playwright/test';
import { resolve } from 'node:path';

/**
 * Full demo loop (GOAL: build one complete, narrow, confirmed automation loop):
 *   Part A -- capture username/password ONCE, encrypted, via the dedicated "Your details"
 *             panel (never through chat).
 *   Part B -- deterministic navigation to the mock PRADAN login page, then reference-resolved
 *             login (TYPE_REFERENCE fill for username/password, no raw value on the wire).
 *   Part B.3 -- submission via the existing agent-actions continuation, its own confirm.
 *   Part C -- catalog page (this mock's login redirects straight there -- no extra menu
 *             navigation needed for this demo site).
 *   Part D -- exactly one confirmed download, verified via chrome.downloads.
 *   Part E -- full-chain no-plaintext-leak check across every network body captured above.
 *
 * The mock PRADAN replica (fixtures/pradan-mock/) is a local, offline, repeatable stand-in --
 * this suite never touches the real government site.
 */
async function browser() {
  const extension = resolve(process.env.E2E_EXT_DIR || 'dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true, acceptDownloads: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return { context, id: new URL(worker.url()).host };
}

async function expectDatasetDownload(extensionPage: import('@playwright/test').Page) {
  await expect.poll(async () => extensionPage.evaluate(async () =>
    (await chrome.downloads.search({ orderBy: ['-startTime'], limit: 1 }))[0]?.state,
  ), { timeout: 20_000 }).toBe('complete');
  const items = await extensionPage.evaluate(() => chrome.downloads.search({ orderBy: ['-startTime'], limit: 5 }));
  expect(items).toHaveLength(1);
  // Playwright's headless download directory may replace Chrome's save path with a GUID.
  // The API call's approved filename is checked in browser-tools.test.ts; here assert
  // the actual completed bytes came from the exact confirmed dataset URL.
  expect(items[0].finalUrl || items[0].url).toContain('/fixture/pradan-mock/download/chandrayaan2_terrain.csv');
  expect(items[0].bytesReceived).toBeGreaterThan(0);
  return items[0];
}

test('full demo loop: encrypted one-time credential capture -> reference-resolved login -> catalog -> one confirmed download', async ({ baseURL }) => {
  test.setTimeout(90_000);
  const { context, id } = await browser();
  const REAL_USERNAME = 'demo.researcher';
  const REAL_PASSWORD = 'tr0ub4dor&3-hunter2-do-not-leak-me';
  const wireBodies: string[] = [];
  context.on('request', req => {
    const url = req.url();
    if (/\/(plan-context|api\/browser\/plan|api\/conversation|api\/chat|autofill)\b/.test(url)) {
      wireBodies.push(req.postData() || '');
    }
  });

  try {
    await context.route('**/health', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'ok', plannerMode: 'vlm' }) }));
    // The local vision gate (device-local analyzer, loopback :8271) -- a liveness/sanitization
    // check, not a "screenshot is safe" check (the /plan-context path never sends an image
    // either way). A clean/empty response lets the gate pass, same as other e2e tests here.
    const analyzerClean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(analyzerClean) }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(analyzerClean) }));

    // Part B: the model proposes TYPE_REFERENCE fills for username/password -- it only ever
    // sees the enum kind + has_local_value, never the value.
    let ctxSent: { fields?: Array<{ ref: string; kind: string }> } | undefined;
    await context.route('**/plan-context', async r => {
      ctxSent = r.request().postDataJSON();
      const REF: Record<string, string> = { username: 'USERNAME_1', password: 'PASSWORD_1' };
      const actions = (ctxSent?.fields ?? [])
        .map(f => ({ type: 'fill', ref: f.ref, value_ref: REF[f.kind] ?? null, rationale: 'has a stored value', url: null }))
        .filter(a => a.value_ref !== null);
      await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ schema_version: '1.2.1', actions }) });
    });

    let target = await context.newPage();
    await target.goto('about:blank');

    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);

    // --- Part B: the judge-style typed flow starts from a new blank tab. The PRADAN alias
    //     resolves locally to the mock landing page; Qwen never guesses a destination URL.
    await panel.locator('#sp-input').fill('open PRADAN');
    await target.bringToFront();
    await target.waitForTimeout(150);
    await panel.locator('#sp-send').click();
    // In production chrome.sidePanel does not become a tab. The E2E harness hosts it in an
    // extension tab, so Chrome may create the destination beside the blank tab; follow the
    // resulting page while still proving the command began from about:blank.
    await expect.poll(() => context.pages().some(p => p.url().includes('/fixture/pradan-mock')), { timeout: 20_000 }).toBe(true);
    target = context.pages().find(p => p.url().includes('/fixture/pradan-mock'))!;
    await expect(target.locator('a', { hasText: 'Log in' })).toBeVisible();

    // In-page navigation must use a real observed login link. The planner sees only the
    // login_link semantic role and opaque ref; the click has its own confirmation.
    await context.route('**/api/browser/plan', async r => {
      const body = r.request().postDataJSON() as { observation?: { elements?: Array<{ ref: string; label: string; downloadName?: string }> }; results: unknown[] };
      const elements = body.observation?.elements ?? [];
      if (body.results.length === 0) { await r.fulfill({ json: { action: { kind: 'observe' } } }); return; }
      const login = elements.find(e => e.label === 'login_link');
      if (body.results.length === 1 && login) { await r.fulfill({ json: { action: { kind: 'click', ref: login.ref } } }); return; }
      const terrain = elements.find(e => e.downloadName === 'chandrayaan2_terrain.csv');
      if (body.results.length === 1 && terrain) { await r.fulfill({ json: { action: { kind: 'download', ref: terrain.ref } } }); return; }
      await r.fulfill({ json: { action: { kind: 'done', answer: terrain ? 'Downloaded the requested dataset.' : 'Reached the login page.' } } });
    });
    await panel.locator('#sp-input').fill('go to the login page');
    await target.bringToFront();
    await panel.locator('#sp-send').click();
    await expect(panel.getByRole('dialog')).toContainText(/login/i, { timeout: 20_000 });
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock/login');

    // --- Part A: no saved credentials. "log in" asks once in the secure details panel and
    //     does not send a planner request or ask for secrets in the chat composer.
    await panel.locator('#sp-input').fill('log in');
    await panel.locator('#sp-send').click();
    await expect(panel.locator('.sp-msg.system').last()).toContainText('Add the missing username and password');
    await expect(panel.locator('.sp-details')).toHaveAttribute('open', '');
    await panel.locator('#sp-username').fill(REAL_USERNAME);
    await panel.locator('#sp-password').fill(REAL_PASSWORD);
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').dispatchEvent('change');
    const stored = await panel.evaluate(() => chrome.storage.local.get('aegis.sidepanel.profile'));
    const storedJson = JSON.stringify(stored);
    expect(storedJson).not.toContain(REAL_PASSWORD);
    expect(storedJson).not.toContain(REAL_USERNAME);

    // The credentials now exist, so the repeated direct instruction scans the actual form and
    // sends only refs. Submission follows automatically through its own confirmation gate.
    // Submission follows automatically, but always through its own confirmation gate.
    await panel.locator('#sp-input').fill('log in');
    await target.bringToFront();
    await panel.locator('#sp-send').click();
    await expect(target.locator('#username')).toHaveValue(REAL_USERNAME, { timeout: 20_000 });
    await expect(target.locator('#password')).toHaveValue(REAL_PASSWORD, { timeout: 20_000 });
    expect(ctxSent?.fields?.some(f => f.kind === 'username')).toBe(true);
    expect(ctxSent?.fields?.some(f => f.kind === 'password')).toBe(true);

    // --- Part B.3: submission gets its OWN, separate confirmation ------------------------
    await expect(panel.locator('#sp-step-confirm-dialog')).toBeVisible({ timeout: 20_000 });
    await expect(panel.locator('#sp-step-confirm-detail')).toContainText(/submit/i);
    await panel.locator('#sp-step-confirm-approve').click();

    // --- Part C: catalog (this mock's login redirects straight there) -------------------
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock/catalog');

    // --- Part D: exactly one confirmed download, via the browser-agent chat path --------
    await panel.locator('#sp-input').fill('download the Chandrayaan-2 terrain dataset from this catalog');
    await target.bringToFront();
    await target.waitForTimeout(150);
    await panel.locator('#sp-send').click();

    await expect(panel.getByRole('dialog')).toContainText(/chandrayaan2_terrain\.csv/i, { timeout: 20_000 });
    await expect(panel.getByRole('dialog')).toContainText(/CSV file/i);
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expectDatasetDownload(panel);
    await expect(panel.locator('.sp-msg.assistant').last()).toContainText('Downloaded the requested dataset.');

    // --- Part E: full-chain no-plaintext-leak check across EVERY captured request body --
    const allWire = wireBodies.join('\n');
    expect(allWire).not.toContain(REAL_PASSWORD);
    expect(allWire).not.toContain(REAL_USERNAME);
    expect(JSON.stringify(ctxSent)).not.toContain(REAL_PASSWORD);
    expect(JSON.stringify(ctxSent)).not.toContain(REAL_USERNAME);
  } finally {
    await context.close();
  }
});

for (const variant of [
  { name: 'open and login, then download', order: (baseURL: string) => `go to ${baseURL}/fixture/pradan-mock/login and login, then navigate to chandrayaan 2 and download the terrain dataset` },
  { name: 'login and download from the current form', order: (_baseURL: string) => 'log in, then navigate to chandrayaan 2 and download the terrain dataset' },
]) test(`regression: ${variant.name} continues only after the confirmed submit`, async ({ baseURL }) => {
  test.setTimeout(60_000);
  const { context, id } = await browser();
  const REAL_USERNAME = 'demo.researcher';
  const REAL_PASSWORD = 'tr0ub4dor&3-hunter2-do-not-leak-me';
  try {
    await context.route('**/health', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'ok', plannerMode: 'vlm' }) }));
    const analyzerClean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(analyzerClean) }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ contentType: 'application/json', body: JSON.stringify(analyzerClean) }));
    await context.route('**/plan-context', async r => {
      const ctx = r.request().postDataJSON() as { fields?: Array<{ ref: string; kind: string }> };
      const REF: Record<string, string> = { username: 'USERNAME_1', password: 'PASSWORD_1' };
      const actions = (ctx.fields ?? []).map(f => ({ type: 'fill', ref: f.ref, value_ref: REF[f.kind] ?? null, rationale: 'x', url: null })).filter(a => a.value_ref);
      await r.fulfill({ contentType: 'application/json', body: JSON.stringify({ schema_version: '1.2.1', actions }) });
    });
    // The login half must first observe the page so the extension can prove the form exists.
    // The later continuation is free-form text handed back to the browser agent after submit.
    let browserPlanCalls = 0;
    const browserGoals: string[] = [];
    await context.route('**/api/browser/start', async r => {
      browserGoals.push((r.request().postDataJSON() as { text: string }).text);
      await r.fallback();
    });
    await context.route('**/api/browser/plan', async r => {
      browserPlanCalls++;
      const body = r.request().postDataJSON() as {
        results?: Array<{ action?: { kind?: string } }>;
        observation?: { elements?: Array<{ ref: string; downloadName?: string }> };
      };
      const terrain = body.observation?.elements?.find(element => element.downloadName === 'chandrayaan2_terrain.csv');
      const action = (body.results?.length ?? 0) === 0 ? { kind: 'observe' }
        : terrain && !body.results?.some(result => result.action?.kind === 'download')
          ? { kind: 'download', ref: terrain.ref }
          : { kind: 'done', answer: 'Downloaded the requested dataset.' };
      await r.fulfill({ json: { action } });
    });

    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock/login`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);

    await panel.locator('.sp-details > summary').click();
    await panel.locator('#sp-username').fill(REAL_USERNAME);
    await panel.locator('#sp-password').fill(REAL_PASSWORD);
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').dispatchEvent('change');

    await panel.locator('#sp-input').fill(variant.order(baseURL!));
    await target.bringToFront();
    await target.waitForTimeout(150);
    await panel.locator('#sp-send').click();

    // Login half still completes exactly as the split-message flow does.
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock');
    await expect(target.locator('#username')).toHaveValue(REAL_USERNAME, { timeout: 20_000 });
    await expect(target.locator('#password')).toHaveValue(REAL_PASSWORD, { timeout: 20_000 });

    await expect(panel.locator('#sp-step-confirm-dialog')).toBeVisible({ timeout: 20_000 });
    await panel.locator('#sp-step-confirm-approve').click();

    // The same one-shot order reaches the catalog and downloads exactly one observed slice.
    await expect.poll(() => browserPlanCalls, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
    expect(browserGoals[0]).toBe('log in');
    expect(browserGoals.some(goal => /chandrayaan.*download/i.test(goal))).toBe(true);
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock/catalog');
    await expect(panel.getByRole('dialog')).toContainText(/chandrayaan2_terrain\.csv/i, { timeout: 20_000 });
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expectDatasetDownload(panel);
    await expect(panel.locator('.sp-msg.assistant').last()).toContainText('Downloaded the requested dataset.', { timeout: 20_000 });
  } finally {
    await context.close();
  }
});

test('connected web chat uses extension-owned credential refs for sign in, then one confirmed Chandrayaan-2 download', async ({ baseURL }) => {
  test.setTimeout(90_000);
  const { context, id } = await browser();
  const username = 'connected.researcher';
  const password = 'web-chat-must-never-see-this-password';
  const wireBodies: string[] = [];
  context.on('request', request => {
    if (/\/(plan-context|api\/browser\/(?:start|plan)|api\/conversation)\b/.test(request.url())) wireBodies.push(request.postData() || '');
  });
  try {
    await context.route('**/health', r => r.fulfill({ json: { status: 'ok', plannerMode: 'vlm' } }));
    const clean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ json: clean }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ json: clean }));
    let sanitizedContext: unknown;
    await context.route('**/plan-context', async r => {
      sanitizedContext = r.request().postDataJSON();
      const fields = (sanitizedContext as { fields?: Array<{ ref: string; kind: string }> }).fields || [];
      const refs: Record<string, string> = { username: 'USERNAME_1', password: 'PASSWORD_1' };
      await r.fulfill({ json: { schema_version: '1.2.1', actions: fields
        .map(field => ({ type: 'fill', ref: field.ref, value_ref: refs[field.kind] || null, rationale: 'local saved reference', url: null }))
        .filter(action => action.value_ref) } });
    });
    const goals: string[] = [];
    await context.route('**/api/browser/start', async r => { goals.push(r.request().postDataJSON().text); await r.fallback(); });
    await context.route('**/api/browser/plan', async r => {
      const body = r.request().postDataJSON() as {
        results?: Array<{ action?: { kind?: string } }>;
        observation?: { elements?: Array<{ ref: string; downloadName?: string }> };
      };
      const file = body.observation?.elements?.find(element => element.downloadName === 'chandrayaan2_terrain.csv');
      const action = !body.results?.length ? { kind: 'observe' }
        : file && !body.results.some(result => result.action?.kind === 'download')
          ? { kind: 'download', ref: file.ref }
          : { kind: 'done', answer: 'Downloaded the requested Chandrayaan-2 dataset.' };
      await r.fulfill({ json: { action } });
    });

    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock/login`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.locator('.sp-details > summary').click();
    await panel.locator('#sp-username').fill(username);
    await panel.locator('#sp-password').fill(password);
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').dispatchEvent('change');
    const chat = await context.newPage();
    await chat.goto(`${baseURL}/`);
    await chat.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
    await chat.locator('#connect-widget').waitFor({ state: 'visible', timeout: 5000 });
    await target.bringToFront();
    if (await chat.locator('#connect-widget').getAttribute('data-state') !== 'connected') await chat.locator('#connect-btn').click();
    await expect(chat.locator('#connect-widget')).toHaveAttribute('data-state', 'connected', { timeout: 10_000 });

    await chat.locator('#prompt').fill('First sign in, then go to Chandrayaan 2 and download one dataset');
    await chat.locator('#send').click();
    await expect(target.locator('#username')).toHaveValue(username, { timeout: 20_000 });
    await expect(target.locator('#password')).toHaveValue(password, { timeout: 20_000 });
    await expect(chat.getByRole('dialog')).toContainText(/Submit the locally filled login form/i, { timeout: 20_000 });
    await chat.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock/catalog');
    await expect(chat.getByRole('dialog')).toContainText(/chandrayaan2_terrain\.csv/i, { timeout: 20_000 });
    await chat.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expectDatasetDownload(panel);
    await expect(chat.locator('#notice')).toContainText(/completed/i, { timeout: 20_000 });
    expect(goals).toContain('log in');
    expect(goals.some(goal => /Chandrayaan 2.*download/i.test(goal))).toBe(true);
    expect(JSON.stringify(sanitizedContext)).not.toContain(username);
    expect(JSON.stringify(sanitizedContext)).not.toContain(password);
    expect(wireBodies.join('\n')).not.toContain(username);
    expect(wireBodies.join('\n')).not.toContain(password);
    expect(await chat.evaluate(() => localStorage.getItem('aegis.standalone.profile'))).toBeNull();
    // Details saved from the connected page and later side-panel edits must coexist in the
    // extension-owned vault. Credentials remain ciphertext there.
    await chat.locator('#open-settings').click();
    await chat.locator('.setting-profile-grid input[data-ref="EMAIL_1"]').fill('researcher@example.test');
    await chat.locator('#save-settings').click();
    await panel.locator('#sp-username').fill(username + '.updated');
    await panel.locator('#sp-username').dispatchEvent('change');
    await expect.poll(async () => panel.evaluate(async () =>
      (await chrome.storage.local.get('aegis.sidepanel.profile'))['aegis.sidepanel.profile'] as { EMAIL_1?: string } | undefined,
    ).then(v => v?.EMAIL_1)).toBe('researcher@example.test');
    const stored = await panel.evaluate(async () =>
      (await chrome.storage.local.get('aegis.sidepanel.profile'))['aegis.sidepanel.profile'],
    );
    expect(JSON.stringify(stored)).not.toContain(username);
    expect(JSON.stringify(stored)).not.toContain(password);
  } finally {
    await context.close();
  }
});

test('SSO scan asks for missing credentials in extension details and automatically resumes without an example-email fill', async ({ baseURL }) => {
  test.setTimeout(90_000);
  const { context, id } = await browser();
  const username = 'real-user-kept-local';
  const password = 'real-password-kept-local';
  const wireBodies: string[] = [];
  context.on('request', request => {
    if (/\/(plan-context|api\/browser\/(?:start|plan))\b/.test(request.url())) wireBodies.push(request.postData() || '');
  });
  try {
    await context.route('**/health', r => r.fulfill({ json: { status: 'ok', plannerMode: 'vlm' } }));
    const clean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ json: clean }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ json: clean }));
    await context.route('**/fixture/pradan-mock/login', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
      <form id="sso" onsubmit="event.preventDefault(); location.href='${baseURL}/fixture/pradan-mock/catalog';">
        <label for="principal">Username or email</label><input id="principal" type="text">
        <label for="secret">Password</label><input id="secret" type="password">
        <button type="submit">Sign In</button>
      </form></body></html>` }));
    await context.route('**/plan-context', async r => {
      const fields = (r.request().postDataJSON() as { fields?: Array<{ ref: string; kind: string }> }).fields || [];
      const refs: Record<string, string> = { username: 'USERNAME_1', password: 'PASSWORD_1' };
      await r.fulfill({ json: { schema_version: '1.2.1', actions: fields
        .map(field => ({ type: 'fill', ref: field.ref, value_ref: refs[field.kind] || null, rationale: 'saved handle', url: null }))
        .filter(action => action.value_ref) } });
    });
    const goals: string[] = [];
    const planCalls: Record<string, number> = {};
    await context.route('**/api/browser/start', async r => { goals.push(r.request().postDataJSON().text); await r.fallback(); });
    await context.route('**/api/browser/plan', async r => {
      const body = r.request().postDataJSON() as {
        results?: Array<{ action?: { kind?: string } }>;
        observation?: { elements?: Array<{ ref: string; downloadName?: string }> };
      };
      const goal = goals.at(-1) || '';
      planCalls[goal] = (planCalls[goal] || 0) + 1;
      const file = body.observation?.elements?.find(element => element.downloadName === 'chandrayaan2_terrain.csv');
      const action = !body.results?.length ? { kind: 'observe' }
        : /^log in$/i.test(goal) ? { kind: 'fill', ref: 'example-email-unissued', text: 'your_email@example.com' }
          : file && !body.results.some(result => result.action?.kind === 'download')
            ? { kind: 'download', ref: file.ref }
            : { kind: 'done', answer: 'Downloaded the requested dataset.' };
      await r.fulfill({ json: { action } });
    });

    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock/login`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.locator('#sp-input').fill('log in, then download the first Chandrayaan-2 dataset file');
    await target.bringToFront();
    await panel.locator('#sp-send').click();
    await expect(panel.locator('.sp-details')).toHaveAttribute('open', '', { timeout: 20_000 });
    await expect(panel.locator('.sp-msg.system').last()).toContainText(/username and password/i);
    // The extension scans the real form before opening its local credential area. Qwen
    // does not get another planner turn in which it could propose a placeholder email.
    expect(goals).toContain('log in');
    expect(planCalls['log in']).toBe(1);
    // Filling BOTH fields resumes at the scanned login page; the user never retypes it.
    await panel.locator('#sp-username').fill(username);
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').fill(password);
    await panel.locator('#sp-password').dispatchEvent('change');
    await expect.poll(() => goals, { timeout: 20_000 }).toContain('log in');
    expect(planCalls['log in']).toBe(1);
    await expect(target.locator('#principal')).toHaveValue(username, { timeout: 20_000 });
    await expect(target.locator('#secret')).toHaveValue(password, { timeout: 20_000 });
    await expect(panel.locator('#sp-step-confirm-dialog')).toBeVisible({ timeout: 20_000 });
    await panel.locator('#sp-step-confirm-approve').click();
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock/catalog');
    await expect(panel.getByRole('dialog')).toContainText(/chandrayaan2_terrain\.csv/i, { timeout: 20_000 });
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expectDatasetDownload(panel);
    expect(wireBodies.join('\n')).not.toContain(username);
    expect(wireBodies.join('\n')).not.toContain(password);
    expect(wireBodies.join('\n')).not.toContain('your_email@example.com');
  } finally {
    await context.close();
  }
});

test('SSO freshness ignores unrelated page chatter but rejects a changed login field without a Chrome content-script error', async ({ baseURL }) => {
  const { context, id } = await browser();
  try {
    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock/login`);
    const errors: string[] = [];
    target.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    const tabId = await panel.evaluate(async url => {
      const tab = (await chrome.tabs.query({})).find(t => t.url === url);
      if (!tab?.id) throw new Error('Login tab was not found');
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['autofill-content.js'] });
      return tab.id;
    }, `${baseURL}/fixture/pradan-mock/login`);
    const observationId = crypto.randomUUID();
    const observed = await panel.evaluate(async ({ tabId, observationId }) =>
      chrome.tabs.sendMessage(tabId, { type: 'AF_OBSERVE', observationId }), { tabId, observationId });
    expect(observed.ok).toBe(true);
    await target.evaluate(() => {
      const widget = document.createElement('div'); widget.id = 'unrelated-sso-timer';
      document.body.appendChild(widget);
    });
    const stable = await panel.evaluate(async ({ tabId, observationId }) =>
      chrome.tabs.sendMessage(tabId, { type: 'AF_CHECK', observationId }), { tabId, observationId });
    expect(stable.ok).toBe(true);
    await target.locator('#username').evaluate(el => el.setAttribute('placeholder', 'Changed login field'));
    const stale = await panel.evaluate(async ({ tabId, observationId }) =>
      chrome.tabs.sendMessage(tabId, { type: 'AF_CHECK', observationId }), { tabId, observationId });
    expect(stale).toMatchObject({ ok: false, reason: 'stale' });
    expect(errors.some(msg => msg.includes('[Aegis] content-script handler failed'))).toBe(false);
  } finally {
    await context.close();
  }
});

test('public Chandrayaan page routes a sign-in order through Login/Signup to the credential handoff', async ({ baseURL }) => {
  const { context, id } = await browser();
  const planInputs: unknown[] = [];
  context.on('request', request => {
    if (/\/api\/browser\/(?:plan|start)$/.test(request.url())) planInputs.push({ url: request.url(), body: request.postDataJSON() });
  });
  try {
    await context.route('**/health', r => r.fulfill({ json: { status: 'ok', plannerMode: 'vlm' } }));
    const clean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ json: clean }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ json: clean }));
    await context.route('**/plan-context', async r => {
      const fields = (r.request().postDataJSON() as { fields?: Array<{ ref: string; kind: string }> }).fields || [];
      await r.fulfill({ json: { schema_version: '1.2.1', actions: fields
        .filter(f => ['username', 'password'].includes(f.kind))
        .map(f => ({ type: 'fill', ref: f.ref, value_ref: f.kind === 'username' ? 'USERNAME_1' : 'PASSWORD_1', rationale: '', url: null })) } });
    });
    let browsed = false;
    await context.route('**/fixture/pradan-mock/catalog', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
      <h1>Chandrayaan-II</h1>
      <a href="${baseURL}/fixture/pradan-mock/login">Login/Signup</a>
      <a href="${baseURL}/fixture/pradan-mock/browse">Browse and Download</a>
    </body></html>` }));
    await context.route('**/fixture/pradan-mock/browse', r => { browsed = true; return r.fulfill({ body: 'Wrong route' }); });
    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock/catalog`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.locator('.sp-details summary').click();
    await panel.locator('#sp-username').fill('local-researcher');
    await panel.locator('#sp-password').fill('local-password');
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').dispatchEvent('change');
    await panel.locator('#sp-input').fill('log in');
    await target.bringToFront();
    await panel.locator('#sp-send').click();
    await target.waitForURL(/fixture\/pradan-mock\/login/, { timeout: 20_000 }).catch(async error => {
      throw new Error(`${error}; messages=${JSON.stringify(await panel.locator('.sp-msg').allTextContents())}; target=${target.url()}; plans=${JSON.stringify(planInputs)}`);
    });
    await expect(target.locator('#username')).toHaveValue('local-researcher', { timeout: 20_000 });
    await expect(target.locator('#password')).toHaveValue('local-password', { timeout: 20_000 });
    expect(browsed).toBe(false);
    await expect(panel.locator('#sp-step-confirm-dialog')).toBeVisible({ timeout: 20_000 });
    expect(await panel.locator('.sp-msg').allTextContents()).not.toContain('The task of logging in has been completed');
  } finally {
    await context.close();
  }
});

test('RED TEAM (regression): a single compound "open X and log in" instruction reuses the side panel\'s active tab instead of rejecting it as its own excluded tab', async ({ baseURL }) => {
  // navigateThenFill() (background.ts) reuses the tab the side panel says is currently active
  // (message.targetTabId, captured client-side at send time) to navigate -- but ALSO excluded
  // that exact tab id (port.sender.tab.id) from ever being an allowed automation target, to stop
  // automation from hijacking a tab that hosts the automation UI itself. For the real side panel
  // those are typically the SAME tab (a side panel is not a tab itself; it follows whichever tab
  // is active) -- self-excluding the very tab it had just decided to reuse rejected the tab the
  // user meant, surfacing as "Selected tab is unavailable or protected." The exclusion must not
  // apply when it would exclude the tab we were just asked to act on.
  test.setTimeout(90_000);
  const { context, id } = await browser();
  const REAL_USERNAME = 'demo.researcher';
  const REAL_PASSWORD = 'tr0ub4dor&3-hunter2-do-not-leak-me';
  try {
    await context.route('**/health', r => r.fulfill({ json: { status: 'ok', plannerMode: 'vlm' } }));
    const clean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ json: clean }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ json: clean }));
    await context.route('**/plan-context', async r => {
      const fields = (r.request().postDataJSON() as { fields?: Array<{ ref: string; kind: string }> }).fields || [];
      const refs: Record<string, string> = { username: 'USERNAME_1', password: 'PASSWORD_1' };
      await r.fulfill({ json: { schema_version: '1.2.1', actions: fields
        .map(field => ({ type: 'fill', ref: field.ref, value_ref: refs[field.kind] || null, rationale: 'saved handle', url: null }))
        .filter(action => action.value_ref) } });
    });
    // A single "observe" is all the planner should need to reach a real, structurally-detected
    // login_form -- the agent hands off to the credential pipeline before ever asking again.
    await context.route('**/api/browser/plan', async r => { await r.fulfill({ json: { action: { kind: 'observe' } } }); });

    // A decoy tab is active at send time -- the tab the side panel resolves as
    // message.targetTabId and the one it must actually navigate and fill.
    const decoy = await context.newPage();
    await decoy.goto('about:blank');
    await decoy.bringToFront();

    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await decoy.bringToFront();

    // Save credentials FIRST so the compound instruction is not intercepted client-side for
    // missing details -- it should go straight to the background's navigate-then-login path.
    await panel.locator('.sp-details summary').click();
    await panel.locator('#sp-username').fill(REAL_USERNAME);
    await panel.locator('#sp-password').fill(REAL_PASSWORD);
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').dispatchEvent('change');

    await panel.locator('#sp-input').fill(`open ${baseURL}/fixture/pradan-mock/login and log in, then go to the catalog`);
    await panel.locator('#sp-send').click();

    // The decoy is navigated and filled directly -- no "unavailable or protected" rejection,
    // and no orphaned extra tab left behind.
    await decoy.waitForURL(/fixture\/pradan-mock\/login/, { timeout: 20_000 });
    await expect(panel.locator('.sp-msg.error')).toHaveCount(0);
    await expect(decoy.locator('#username')).toHaveValue(REAL_USERNAME, { timeout: 20_000 });
    await expect(decoy.locator('#password')).toHaveValue(REAL_PASSWORD, { timeout: 20_000 });
  } finally {
    await context.close();
  }
});

test('privacy proof panel: renders real Schema A / redaction data from an actual login fill, never the raw credentials', async ({ baseURL }) => {
  // Presentation-only feature: the panel must show data the pipeline ALREADY produced for this
  // run (AUTOFILL_SCHEMA_A's context/reasoning, AUTOFILL_CAPTURE's SceneAnalysis), not recompute
  // anything -- so this test drives a REAL login fill first, then opens the panel and checks its
  // content matches that run, not a mock.
  test.setTimeout(60_000);
  const { context, id } = await browser();
  const REAL_USERNAME = 'demo.researcher';
  const REAL_PASSWORD = 'tr0ub4dor&3-hunter2-do-not-leak-me';
  try {
    // The analyzer service does not run in e2e -- mock its two endpoints with a clean scene, same
    // as every other test in this file that exercises a real fill.
    await context.route('**/health', r => r.fulfill({ json: { status: 'ok', plannerMode: 'vlm' } }));
    const analyzerClean = { protocol: 1, ocrEngine: null, lines: [], textFindings: [], redactions: [], faces: [], faceDetection: 'ok' };
    await context.route('http://localhost:8271/analyze/scene', r => r.fulfill({ json: analyzerClean }));
    await context.route('http://localhost:8271/analyze/scene-text-only', r => r.fulfill({ json: analyzerClean }));
    await context.route('**/plan-context', async r => {
      const ctx = r.request().postDataJSON() as { fields?: Array<{ ref: string; kind: string }> };
      const REF: Record<string, string> = { username: 'USERNAME_1', password: 'PASSWORD_1' };
      const actions = (ctx.fields ?? []).map(f => ({ type: 'fill', ref: f.ref, value_ref: REF[f.kind] ?? null, rationale: 'x', url: null })).filter(a => a.value_ref);
      await r.fulfill({ json: { schema_version: '1.2.1', actions } });
    });

    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock/login`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);

    await panel.locator('.sp-details summary').click();
    await panel.locator('#sp-username').fill(REAL_USERNAME);
    await panel.locator('#sp-password').fill(REAL_PASSWORD);
    await panel.locator('#sp-username').dispatchEvent('change');
    await panel.locator('#sp-password').dispatchEvent('change');

    await panel.locator('#sp-input').fill('log in');
    await target.bringToFront();
    await panel.locator('#sp-send').click();
    await expect(target.locator('#username')).toHaveValue(REAL_USERNAME, { timeout: 20_000 });
    await expect(panel.locator('#sp-step-confirm-dialog')).toBeVisible({ timeout: 20_000 });
    await panel.locator('#sp-step-confirm-approve').click();
    await expect.poll(() => target.url(), { timeout: 20_000 }).toContain('/fixture/pradan-mock/catalog');

    // Opened via the button as a dedicated full-tab report -- reachable without disrupting the
    // chat above.
    const [report] = await Promise.all([
      context.waitForEvent('page'),
      panel.locator('#sp-privacy-proof').click(),
    ]);
    await report.waitForLoadState('domcontentloaded');
    await expect(report.locator('#rp-banner')).toContainText('PRIVACY GATE: PASS');
    await expect(report.locator('#rp-banner')).toContainText('raw PII in payload sent to the planner: 0');
    await expect(report.locator('#rp-stats')).toContainText('2');
    const payload = await report.locator('#rp-payload').textContent();
    expect(payload).toContain('"kind"');
    expect(payload).not.toContain(REAL_USERNAME);
    expect(payload).not.toContain(REAL_PASSWORD);
    await report.close();

    // The chat-command trigger reopens the SAME data, without sending anything over the wire.
    await panel.locator('#sp-input').fill('privacy proof');
    const [report2] = await Promise.all([
      context.waitForEvent('page'),
      panel.locator('#sp-send').click(),
    ]);
    await report2.waitForLoadState('domcontentloaded');
    await expect(report2.locator('#rp-payload')).toContainText('"kind"');
  } finally {
    await context.close();
  }
});

test('RED TEAM (regression): a plain "browse and download" instruction (no "log in" mentioned) still hands off to credentials instead of accepting a false "done" on a real login wall', async ({ baseURL }) => {
  // Real government catalogs often gate a protected page behind an SSO redirect the user never
  // explicitly asked to navigate through -- "browse and download the Chandrayaan-2 data" can
  // land on a genuine login form mid-task even though "log in" never appears in the text. Before
  // this fix, only instructions the client-side regex recognised as login-shaped got
  // onLoginForm wired in at all -- a plain instruction like this one had NO guard, so the
  // browser-agent planner saying `{kind:'done', answer:'...'}` while sitting on an actual login
  // form was accepted verbatim as a false success.
  test.setTimeout(60_000);
  const { context, id } = await browser();
  try {
    const target = await context.newPage();
    await target.goto(`${baseURL}/fixture/pradan-mock`);
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);

    await context.route('**/api/browser/start', r => r.fallback());
    await context.route('**/api/browser/plan', async r => {
      const body = r.request().postDataJSON() as { results?: Array<{ action?: { kind?: string } }>;
        observation?: { elements?: Array<{ ref: string; label: string }>; pageRoles?: string[] } };
      if (!body.results?.length) { await r.fulfill({ json: { action: { kind: 'observe' } } }); return; }
      if (body.observation?.pageRoles?.includes('login_form')) {
        // The planner itself wrongly believes the task is finished, even though it is looking
        // straight at an unresolved login form -- the SYSTEM, not the model, must catch this.
        await r.fulfill({ json: { action: { kind: 'done', answer: 'The task has been completed successfully.' } } });
        return;
      }
      const link = body.observation?.elements?.find(e => e.label === 'login_link');
      await r.fulfill({ json: { action: link ? { kind: 'click', ref: link.ref } : { kind: 'done', answer: 'No further links found.' } } });
    });

    await panel.locator('#sp-input').fill('browse and download the Chandrayaan-2 data');
    await target.bringToFront();
    await panel.locator('#sp-send').click();

    // The home page's only login control is a real <a href> -- clicking it still goes
    // through the browser-agent's own per-action confirmation gate, same as any other click.
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();

    // Never the model's own false-success text -- the system's own handoff message instead.
    await expect(panel.locator('.sp-msg.system').last()).toContainText(/username and password/i, { timeout: 20_000 });
    await expect(panel.locator('.sp-msg.assistant').filter({ hasText: 'completed successfully' })).toHaveCount(0);
  } finally {
    await context.close();
  }
});

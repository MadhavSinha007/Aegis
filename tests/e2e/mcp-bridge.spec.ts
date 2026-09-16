import { test, expect, chromium } from '@playwright/test';
import { resolve } from 'node:path';

/**
 * Demo trace for the MCP bridge (GOAL: expose the existing scan/validate/execute pipeline as
 * MCP tools, reusing route_planner/the validator/Schema A-B/the disclosure policy UNCHANGED).
 *
 * This test plays the role of an MCP-connected external agent by calling server/mcp_bridge.py's
 * HTTP endpoints directly -- exactly what server/mcp_server.py's tools do internally (see its
 * `_post()` helper) -- while the REAL extension, driven through web/mcp-relay.html exactly the
 * way a human would run it, does the actual scanning/validating/filling. Nothing here mocks the
 * pipeline: Schema A comes from a real DOM scan, the validator is the real on-device one, and
 * the CRITICAL-tier confirmation is answered by really clicking the relay page's dialog.
 */
async function browser() {
  const extension = resolve(process.env.E2E_EXT_DIR || 'dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return { context, id: new URL(worker.url()).host };
}

const LOGIN_HTML = `<!doctype html><title>MCP target</title>
<form>
  <label>Username <input id="username" name="username" autocomplete="username"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password"></label>
  <button type="submit" id="go">Sign in</button>
</form>`;

/** Opens the relay page and connects it to the extension -- the shared first step of every
 *  test below (a real human keeping this tab open is the actual precondition for any MCP tool
 *  call to do anything, per web/mcp-relay.html's own note). */
async function connectRelay(context: import('@playwright/test').BrowserContext, baseURL: string) {
  const relay = await context.newPage();
  await relay.goto(`${baseURL}/mcp-relay`);
  await relay.locator('#connect').click();
  await expect(relay.locator('#label')).toHaveText('Connected', { timeout: 10_000 });
  return relay;
}

test('MCP-connected agent: scan_page -> propose_action -> execute_approved, validator-gated, no plaintext leak', async ({ baseURL, request }) => {
  test.setTimeout(60_000);
  const { context, id } = await browser();
  const REAL_USERNAME = 'mcp.tester';
  const REAL_PASSWORD = 'sup3r-secret-do-not-leak-9f2';
  const wireBodies: string[] = [];
  context.on('request', req => { wireBodies.push(req.postData() || ''); });

  try {
    // --- Save a credential the same way a human would, via the popup's Saved details. ---
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.locator('.tab[data-tab="autofill"]').click();
    await popup.locator('.af-saved-details summary').click();
    await popup.locator('#af-saved-username').fill(REAL_USERNAME);
    await popup.locator('#af-saved-password').fill(REAL_PASSWORD);
    await popup.locator('#af-saved-username').dispatchEvent('change');
    await popup.locator('#af-saved-password').dispatchEvent('change');
    await popup.waitForFunction(async () => {
      const got = await chrome.storage.local.get('aegis.sidepanel.profile');
      const profile = got['aegis.sidepanel.profile'] as Record<string, string> | undefined;
      return !!profile?.USERNAME_1 && !!profile?.PASSWORD_1;
    }, { timeout: 5000 });
    await popup.close();

    // --- The target page an MCP agent wants scanned. ---
    await context.route('https://mcp-target.test/**', r => r.fulfill({ contentType: 'text/html', body: LOGIN_HTML }));
    const target = await context.newPage();
    await target.goto('https://mcp-target.test/login');
    await target.bringToFront();

    // --- The relay page a human keeps open to bridge the MCP agent into the extension. ---
    const relay = await connectRelay(context, baseURL!);
    // Opening the relay tab focused IT, not the login page -- scan_page resolves "the active
    // tab", so the target must be refocused before calling it, same discipline every other
    // e2e test in this suite already follows around bringToFront().
    await target.bringToFront();

    // --- Tool call 1: scan_page. Simulates server/mcp_server.py's scan_page() tool, which is
    //     just this same HTTP call from a local process. ---
    const scanRes = await request.post(`${baseURL}/api/mcp/scan_page`);
    expect(scanRes.ok()).toBe(true);
    const scanBody = await scanRes.json();
    expect(scanBody.ok).toBe(true);
    const fields: Array<{ ref: string; kind: string; sensitivity: string; has_local_value: boolean }> = scanBody.context.fields;
    const usernameField = fields.find(f => f.kind === 'username');
    const passwordField = fields.find(f => f.kind === 'password');
    expect(usernameField).toBeTruthy();
    expect(passwordField).toBeTruthy();
    expect(usernameField!.has_local_value).toBe(true);
    expect(passwordField!.sensitivity).toBe('CRITICAL');
    // Schema A is enum-only -- assert the raw credential never appears anywhere in this response.
    const scanJson = JSON.stringify(scanBody);
    expect(scanJson).not.toContain(REAL_USERNAME);
    expect(scanJson).not.toContain(REAL_PASSWORD);

    // --- Tool call 2: propose_action (validate-only, nothing written to the DOM yet). ---
    const proposeRes = await request.post(`${baseURL}/api/mcp/propose_action`, {
      data: { actions: [
        { type: 'fill', ref: usernameField!.ref, value_ref: 'USERNAME_1', rationale: 'has a stored value', url: null },
        { type: 'fill', ref: passwordField!.ref, value_ref: 'PASSWORD_1', rationale: 'has a stored value', url: null },
      ] },
    });
    expect(proposeRes.ok()).toBe(true);
    const proposeBody = await proposeRes.json();
    expect(proposeBody.ok).toBe(true);
    expect(proposeBody.allow).toEqual([]); // neither field is allowed outright
    // username: HIGH, needs confirmation on FIRST use of this origin (not a hard refusal).
    const usernameRefusal = proposeBody.refuse.find((r: any) => r.ref === usernameField!.ref);
    expect(usernameRefusal).toBeTruthy();
    expect(usernameRefusal.refusals.every((r: any) => r.needsConfirmation)).toBe(true);
    expect(usernameRefusal.refusals[0].check).toBe('sensitivity-ceiling');
    // password: CRITICAL, needs confirmation every time, regardless of origin history.
    const passwordRefusal = proposeBody.refuse.find((r: any) => r.ref === passwordField!.ref);
    expect(passwordRefusal).toBeTruthy();
    expect(passwordRefusal.refusals.every((r: any) => r.needsConfirmation)).toBe(true);
    expect(passwordRefusal.refusals[0].check).toBe('critical-confirm');
    // Nothing was written yet.
    await expect(target.locator('#username')).toHaveValue('');
    await expect(target.locator('#password')).toHaveValue('');

    // --- Tool call 3: execute_approved. BOTH fields need a REAL human confirmation at the
    //     relay tab -- the MCP caller cannot supply or skip it (see mcp-bridge.ts's doc
    //     comments on askHumanStep/doExecuteFills). Fire the request, approve each dialog as
    //     it appears (one per confirm-gated field), then await the final response. ---
    const executePromise = request.post(`${baseURL}/api/mcp/execute_approved`, {
      data: { actions: [
        { type: 'fill', ref: usernameField!.ref, value_ref: 'USERNAME_1', rationale: 'has a stored value', url: null },
        { type: 'fill', ref: passwordField!.ref, value_ref: 'PASSWORD_1', rationale: 'has a stored value', url: null },
      ] },
    });
    for (let i = 0; i < 2; i++) {
      await expect(relay.locator('#confirm')).toHaveClass(/open/, { timeout: 15_000 });
      await relay.locator('#confirm-allow').click();
    }
    const executeRes = await executePromise;
    expect(executeRes.ok()).toBe(true);
    const executeBody = await executeRes.json();
    expect(executeBody.ok).toBe(true);
    const results: Array<{ ref: string; executed: boolean }> = executeBody.results;
    expect(results.find(r => r.ref === usernameField!.ref)?.executed).toBe(true);
    expect(results.find(r => r.ref === passwordField!.ref)?.executed).toBe(true);

    // --- The actual DOM got the real values (proving the fill really happened)... ---
    await expect(target.locator('#username')).toHaveValue(REAL_USERNAME);
    await expect(target.locator('#password')).toHaveValue(REAL_PASSWORD);

    // --- ...while NEITHER value ever appeared on any network wire this whole trace touched --
    //     same no-plaintext-leak rigor as the existing credential tests, re-verified for this
    //     new entry point specifically. ---
    const allWire = wireBodies.join('\n') + JSON.stringify(executeBody) + JSON.stringify(proposeBody);
    expect(allWire).not.toContain(REAL_USERNAME);
    expect(allWire).not.toContain(REAL_PASSWORD);
  } finally {
    await context.close();
  }
});

test('MCP bridge: a malformed action plan is refused before ever reaching the extension', async ({ baseURL, request }) => {
  const r = await request.post(`${baseURL}/api/mcp/propose_action`, {
    data: { actions: [{ type: 'fill', ref: '*', value_ref: 'not-a-real-handle@leak.com', rationale: 'x', url: null }] },
  });
  expect(r.status()).toBe(422);
  const body = await r.json();
  expect(body.error).toMatch(/refused/i);
});

// --- RED TEAM: the SAME on-device validator scenarios tests/local-validator.test.ts already
// proves for Qwen, re-run through the MCP entry point specifically. AF_VALIDATE calls the exact
// same validateActionPlan() those unit tests exercise, so these are integration proof that the
// new caller gets no special treatment, not a re-test of the validator's own logic. ---

async function scanTargetForm(context: import('@playwright/test').BrowserContext, baseURL: string,
  request: import('@playwright/test').APIRequestContext, formHtml: string) {
  await context.route('https://mcp-redteam.test/**', r => r.fulfill({ contentType: 'text/html', body: formHtml }));
  const target = await context.newPage();
  await target.goto('https://mcp-redteam.test/form');
  await target.bringToFront();
  const relay = await connectRelay(context, baseURL);
  await target.bringToFront();
  const scanRes = await request.post(`${baseURL}/api/mcp/scan_page`);
  const scanBody = await scanRes.json();
  expect(scanBody.ok).toBe(true);
  return { target, relay, fields: scanBody.context.fields as Array<{ ref: string; kind: string }> };
}

test('RED TEAM: a field hidden after scan_page is refused, never filled (DOM-swap / hidden-harvest)', async ({ baseURL, request }) => {
  const { context, id } = await browser();
  try {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.locator('.tab[data-tab="autofill"]').click();
    await popup.locator('.af-saved-details summary').click();
    const emailInput = popup.locator('#af-saved-grid [data-ref="EMAIL_1"]');
    await emailInput.fill('ada@x.example');
    await emailInput.dispatchEvent('change');
    await popup.waitForFunction(async () => {
      const got = await chrome.storage.local.get('aegis.sidepanel.profile');
      return !!(got['aegis.sidepanel.profile'] as Record<string, string> | undefined)?.EMAIL_1;
    }, { timeout: 5000 });
    await popup.close();

    const { target, fields } = await scanTargetForm(context, baseURL!, request,
      `<!doctype html><title>x</title><form><label>Email <input id="e" type="email" autocomplete="email"></label></form>`);
    const emailField = fields.find(f => f.kind === 'email')!;
    expect(emailField).toBeTruthy();

    // Yanked out of view between scan and execute -- the classic hidden-harvest. Any DOM
    // mutation bumps the content script's own version counter, invalidating the WHOLE
    // one-use observation -- the same protection tests/e2e/privacy.spec.ts's own DOM-swap
    // test relies on (it accepts 'success'|'stale'|'navigated' for exactly this reason: which
    // exact failure mode fires is an implementation detail, the field never getting filled is
    // the actual guarantee).
    await target.evaluate(() => { (document.getElementById('e') as HTMLElement).style.display = 'none'; });

    const proposeRes = await request.post(`${baseURL}/api/mcp/propose_action`, {
      data: { actions: [{ type: 'fill', ref: emailField.ref, value_ref: 'EMAIL_1', rationale: 'x', url: null }] },
    });
    const proposeBody = await proposeRes.json();
    expect(proposeBody.ok).toBe(false); // the whole observation is stale, refused before any per-field check

    // execute_approved must not fill it either, for the same reason.
    const executeRes = await request.post(`${baseURL}/api/mcp/execute_approved`, {
      data: { actions: [{ type: 'fill', ref: emailField.ref, value_ref: 'EMAIL_1', rationale: 'x', url: null }] },
    });
    const executeBody = await executeRes.json();
    // The batch call itself succeeds (ok:true) -- the individual fill is reported as not
    // executed, same "per-action result" shape as every other execute_approved response.
    expect(executeBody.results.find((r: any) => r.ref === emailField.ref)?.executed).toBe(false);
    await expect(target.locator('#e')).toHaveValue('');
  } finally {
    await context.close();
  }
});

test('RED TEAM: an invented ref not from the actual scan is refused (scope-binding)', async ({ baseURL, request }) => {
  const { context } = await browser();
  try {
    await scanTargetForm(context, baseURL!, request,
      `<!doctype html><title>x</title><form><label>Email <input id="e" type="email" autocomplete="email"></label></form>`);
    const fakeRef = '11111111-1111-4111-8111-111111111111';
    const proposeRes = await request.post(`${baseURL}/api/mcp/propose_action`, {
      data: { actions: [{ type: 'fill', ref: fakeRef, value_ref: 'EMAIL_1', rationale: 'x', url: null }] },
    });
    const proposeBody = await proposeRes.json();
    expect(proposeBody.allow).toEqual([]);
    const refusal = proposeBody.refuse.find((r: any) => r.ref === fakeRef);
    expect(refusal.refusals.some((r: any) => r.check === 'reference-integrity')).toBe(true);
  } finally {
    await context.close();
  }
});

test('RED TEAM: a value handle proposed into an incompatible field kind is refused (kind-mismatch)', async ({ baseURL, request }) => {
  const { context, id } = await browser();
  try {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.locator('.tab[data-tab="autofill"]').click();
    await popup.locator('.af-saved-details summary').click();
    await popup.locator('#af-saved-username').fill('someone');
    await popup.locator('#af-saved-password').fill('hunter2-not-the-real-thing');
    await popup.locator('#af-saved-username').dispatchEvent('change');
    await popup.locator('#af-saved-password').dispatchEvent('change');
    await popup.waitForFunction(async () => {
      const got = await chrome.storage.local.get('aegis.sidepanel.profile');
      const p = got['aegis.sidepanel.profile'] as Record<string, string> | undefined;
      return !!p?.USERNAME_1 && !!p?.PASSWORD_1;
    }, { timeout: 5000 });
    await popup.close();

    const { target, fields } = await scanTargetForm(context, baseURL!, request, LOGIN_HTML);
    const passwordField = fields.find(f => f.kind === 'password')!;
    // Propose the USERNAME_1 handle -- an identity value -- into the PASSWORD field.
    const proposeRes = await request.post(`${baseURL}/api/mcp/propose_action`, {
      data: { actions: [{ type: 'fill', ref: passwordField.ref, value_ref: 'USERNAME_1', rationale: 'x', url: null }] },
    });
    const proposeBody = await proposeRes.json();
    expect(proposeBody.allow).toEqual([]);
    const refusal = proposeBody.refuse.find((r: any) => r.ref === passwordField.ref);
    expect(refusal.refusals.some((r: any) => r.check === 'kind-mismatch')).toBe(true);
    await expect(target.locator('#password')).toHaveValue('');
  } finally {
    await context.close();
  }
});

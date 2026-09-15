import { test, expect } from '@playwright/test';

// Every chat test stubs /api/models so readiness (which otherwise probes the real :8973) is
// deterministic; individual tests that care about the unavailable path override this.
test.beforeEach(async ({ page }) => {
  await page.route('**/api/conversation', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { history: [] } });
    return route.fallback();
  });
  await page.route('**/api/models', route =>
    route.fulfill({ json: { models: [{ id: 'qwen-local', name: 'Qwen', location: 'local', ready: true }] } }));
});
test('local chat sends conversation and renders model text without executing HTML', async ({ page }) => {
  const bodies: Array<{ text: string }> = [];
  let sharedHistory: Array<{ role: string; content: string }> = [];
  await page.route('**/api/conversation', async route => {
    if (route.request().method() === 'DELETE') sharedHistory = [];
    if (route.request().method() !== 'POST') return route.fulfill({ json: { history: sharedHistory } });
    bodies.push(route.request().postDataJSON());
    const reply = '<img src=x onerror="window.compromised=true">Hello';
    sharedHistory = bodies.flatMap(b => [{ role: 'user', content: b.text }, { role: 'assistant', content: reply }]);
    await route.fulfill({ json: { provider: 'qwen-local', reply, history: sharedHistory } });
  });
  await page.goto('/');
  // The first-load onboarding overlay covers the composer with no localStorage "seen it" gate
  // (see web/app.js's Onboarding class) -- skip it the same way tests/e2e/privacy.spec.ts's
  // openStandaloneChat() does, or every fill()/click() below blocks on a hidden #prompt.
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await page.getByLabel('Message Qwen').fill('Hello');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message.assistant')).toContainText('<img src=x');
  await expect(page.locator('.message.assistant img')).toHaveCount(0);
  await page.getByLabel('Message Qwen').fill('Remember my greeting?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message.assistant')).toHaveCount(2);
  expect(bodies.map(b => b.text)).toEqual(['Hello', 'Remember my greeting?']);
  await page.locator('#new-chat').click();
  // Pre-existing behavior this test never accounted for (unrelated to this task): with a
  // non-empty history, #new-chat only opens a confirmation modal (requestNewConversation()) --
  // it does not clear immediately. Confirm it to actually proceed.
  await page.locator('#proceed-confirm').click();
  await expect(page.locator('.message')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
});

test('model failure restores input for retry and stop suppresses late replies', async ({ page }) => {
  let release: () => void = () => {};
  let first = true;
  await page.route('**/api/conversation', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    if (first) {
      first = false;
      await route.fulfill({ status: 502, json: { error: 'unavailable' } });
    } else {
      await new Promise<void>(resolve => { release = resolve; });
      await route.fulfill({ json: { provider: 'qwen-local', reply: 'Late reply' } }).catch(() => {});
    }
  });
  await page.goto('/');
  // The first-load onboarding overlay covers the composer with no localStorage "seen it" gate
  // (see web/app.js's Onboarding class) -- skip it the same way tests/e2e/privacy.spec.ts's
  // openStandaloneChat() does, or every fill()/click() below blocks on a hidden #prompt.
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await page.getByLabel('Message Qwen').fill('Retry me');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('#notice')).toContainText('unavailable');
  await expect(page.getByLabel('Message Qwen')).toHaveValue('Retry me');
  const pending = page.waitForRequest('**/api/conversation');
  await page.getByRole('button', { name: 'Send message' }).click();
  await pending;
  await page.getByRole('button', { name: 'Stop generating response', exact: true }).click();
  release();
  await expect(page.locator('#notice')).toContainText('Stopped waiting');
  await expect(page.locator('.message.assistant')).toHaveCount(0);
  await expect(page.getByLabel('Message Qwen')).toBeEnabled();
});

test('backend unreachable (connection refused) shows a distinct message from "Qwen unavailable"', async ({ page }) => {
  // route.abort() makes fetch() itself throw (a real network-level failure, matching
  // server.main:app simply not running / not listening) -- distinct from route.fulfill({status:
  // 502}) below, which simulates the backend being UP but reporting Qwen itself as unavailable.
  await page.route('**/api/conversation', route => route.abort('connectionrefused'));
  await page.goto('/');
  // The first-load onboarding overlay covers the composer with no localStorage "seen it" gate
  // (see web/app.js's Onboarding class) -- skip it the same way tests/e2e/privacy.spec.ts's
  // openStandaloneChat() does, or every fill()/click() below blocks on a hidden #prompt.
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await page.getByLabel('Message Qwen').fill('hello');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('#notice')).toContainText("Can't reach the local server");
  // The old, misleading text (and the raw "Failed to fetch" browser error) must NOT appear.
  await expect(page.locator('#notice')).not.toContainText('Failed to fetch');
  await expect(page.locator('#notice')).not.toContainText('unavailable or busy');
  await expect(page.getByLabel('Message Qwen')).toHaveValue('hello'); // ready to retry, unchanged
});

test('backend reachable but Qwen erroring (502) keeps the "unavailable or busy" message', async ({ page }) => {
  // The backend DID answer (a real HTTP response, not a thrown fetch) -- this is the OTHER
  // failure mode, and must read differently from the connection-refused case above.
  await page.route('**/api/conversation', route => route.fulfill({ status: 502, json: { error: 'unavailable' } }));
  await page.goto('/');
  // The first-load onboarding overlay covers the composer with no localStorage "seen it" gate
  // (see web/app.js's Onboarding class) -- skip it the same way tests/e2e/privacy.spec.ts's
  // openStandaloneChat() does, or every fill()/click() below blocks on a hidden #prompt.
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await page.getByLabel('Message Qwen').fill('hello');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('#notice')).toContainText('unavailable or busy');
  await expect(page.locator('#notice')).not.toContainText("Can't reach the local server");
});

test('unavailable blocks send (button AND keyboard); explicit "Check again" recovers without a generation call', async ({ page }) => {
  let probe = 0;
  await page.route('**/api/models', route => {
    probe++;
    route.fulfill({ json: { models: [{ id: 'qwen-local', name: 'Qwen', location: 'local', ready: probe > 1 }] } });
  });
  let chatCalls = 0;
  await page.route('**/api/conversation', route => { if (route.request().method() !== 'POST') return route.fallback(); chatCalls++; route.fulfill({ json: { provider: 'qwen-local', reply: 'ok', history: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'ok' }] } }); });

  await page.goto('/');
  // The first-load onboarding overlay covers the composer with no localStorage "seen it" gate
  // (see web/app.js's Onboarding class) -- skip it the same way tests/e2e/privacy.spec.ts's
  // openStandaloneChat() does, or every fill()/click() below blocks on a hidden #prompt.
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await expect(page.locator('#status-dot')).toHaveAttribute('data-state', 'unavailable');
  await expect(page.locator('#model-state')).toHaveText('unavailable');
  await expect(page.getByRole('button', { name: 'Send message' })).toBeDisabled();

  // Keyboard submission must also be blocked while unavailable -- no /api/chat, just guidance.
  await page.getByLabel('Message Qwen').fill('hi');
  await page.keyboard.press('Enter');
  await expect(page.locator('#notice')).toContainText('Check again');
  expect(chatCalls).toBe(0);

  // The explicit re-probe control only re-checks /health -- it never sends a generation.
  await page.getByRole('button', { name: 'Check local model status' }).click();
  await expect(page.locator('#status-dot')).toHaveAttribute('data-state', 'ready', { timeout: 5000 });
  await expect(page.getByRole('button', { name: 'Send message' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Check local model status' })).toBeHidden();
  expect(chatCalls).toBe(0); // recovery issued no chat request

  // and now a real send works
  await page.getByLabel('Message Qwen').fill('hi');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.locator('.message.assistant')).toContainText('ok');
  expect(chatCalls).toBe(1);
});

test('mobile workspace has usable composer and reset without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  // The first-load onboarding overlay covers the composer with no localStorage "seen it" gate
  // (see web/app.js's Onboarding class) -- skip it the same way tests/e2e/privacy.spec.ts's
  // openStandaloneChat() does, or every fill()/click() below blocks on a hidden #prompt.
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await expect(page.getByLabel('Message Qwen')).toBeVisible();
  await page.locator('#mobile-new').click();
  await expect(page.locator('#notice')).toContainText('New conversation');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

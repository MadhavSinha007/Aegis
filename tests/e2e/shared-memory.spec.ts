import { test, expect, chromium } from '@playwright/test';
import { resolve } from 'node:path';

test('web and side panel share Qwen memory and reset across both surfaces @vlm', async ({ baseURL }) => {
  const extension = resolve(process.env.E2E_EXT_DIR || 'dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
    const id = new URL(worker.url()).host;
    const web = await context.newPage();
    await web.goto(baseURL!);
    await web.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
    await web.request.delete(`${baseURL}/api/conversation`);
    await web.getByLabel('Message Qwen').fill('Remember this code word: cobalt. Reply briefly.');
    await web.getByRole('button', { name: 'Send message' }).click();
    await expect(web.locator('.message.assistant')).toHaveCount(1, { timeout: 40000 });
    const panel = await context.newPage();
    await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.bringToFront();
    await expect(panel.locator('.sp-msg.user')).toContainText('cobalt');
    await panel.locator('#sp-input').fill('What code word did I ask you to remember?');
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(panel.locator('.sp-msg.assistant')).toHaveCount(2, { timeout: 40000 });
    await expect(panel.locator('.sp-msg.assistant').last()).toContainText(/cobalt/i);
    await web.bringToFront();
    await expect(web.locator('.message.assistant')).toHaveCount(2);
    await panel.bringToFront();
    await panel.getByRole('button', { name: 'New', exact: true }).click();
    await web.bringToFront();
    await expect(web.locator('.message')).toHaveCount(0);
  } finally { await context.close(); }
});


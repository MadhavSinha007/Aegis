import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { resolve } from 'node:path';

async function browser() {
  const extension = resolve(process.env.E2E_EXT_DIR || 'dist');
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return { context, id: new URL(worker.url()).host };
}
async function app(context: BrowserContext, baseURL: string) {
  const page = await context.newPage(); await page.goto(baseURL);
  await page.locator('#onboarding-skip').click({ timeout: 5000 }).catch(() => {});
  await page.request.delete(`${baseURL}/api/conversation`);
  await expect(page.locator('#disconnect-btn')).toBeVisible();
  return page;
}
const html = `<!doctype html><title>Agent test form</title><label>Search <input aria-label="Search" id="query"></label>
<button onclick="document.querySelector('output').textContent='Result: '+document.querySelector('input').value">Search now</button><output></output>`;

test('single open follows an SSO-style redirect and finishes without a second plan', async ({ baseURL }) => {
  const { context } = await browser();
  let planRequests = 0;
  try {
    await context.route('**/api/browser/plan', r => {
      planRequests++;
      return r.fulfill({ json: {
        action: { kind: 'open', url: baseURL + '/fixture/sso-start' }, completeAfterAction: true,
      } });
    });
    const web = await app(context, baseURL!);
    await web.getByLabel('Message Qwen').fill('open ' + baseURL + '/fixture/sso-start');
    await web.getByRole('button', { name: 'Send message' }).click();
    await expect.poll(() => context.pages().some(p => p.url() === baseURL + '/fixture/sso-final')).toBe(true);
    await expect(web.locator('.message.assistant')).toContainText('Opened the requested page.');
    expect(planRequests).toBe(1);
  } finally { await context.close(); }
});

test('plain main-chat command opens a site and syncs the result to the side panel', async ({ baseURL }) => {
  const { context, id } = await browser();
  try {
    await context.route('https://agent.test/**', r => r.fulfill({ contentType: 'text/html', body: html }));
    await context.route('**/api/browser/plan', r => {
      const body = r.request().postDataJSON();
      return r.fulfill({ json: { action: body.results.length ? { kind: 'done', answer: 'Opened the requested site.' } : { kind: 'open', url: baseURL + '/fixture' } } });
    });
    const web = await app(context, baseURL!);
    await web.getByLabel('Message Qwen').fill('open ' + baseURL + '/fixture');
    await web.getByRole('button', { name: 'Send message' }).click();
    await expect.poll(() => context.pages().some(p => p.url() === baseURL + '/fixture')).toBe(true);
    await web.bringToFront();
    await expect(web.locator('.message.assistant')).toContainText('Opened the requested site.');
    const panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await expect(panel.locator('.sp-msg.assistant')).toContainText('Opened the requested site.');
  } finally { await context.close(); }
});

test('side-panel multi-step task observes, confirms, fills and clicks without saved details', async ({ baseURL }) => {
  const { context, id } = await browser();
  try {
    await context.route('https://agent.test/**', r => r.fulfill({ contentType: 'text/html', body: html }));
    const target = await context.newPage(); await target.goto('https://agent.test/form');
    await target.request.delete(`${baseURL}/api/conversation`);
    await context.route('**/api/browser/plan', r => {
      const { observation, results } = r.request().postDataJSON();
      const n = results.length;
      const action = n === 0 ? { kind: 'observe' }
        : n === 1 ? { kind: 'fill', ref: observation.elements.find((e: any) => e.tag === 'input').ref, text: 'cobalt' }
        : n === 2 ? { kind: 'click', ref: observation.elements.find((e: any) => e.tag === 'button').ref }
        : { kind: 'done', answer: 'Searched for cobalt.' };
      return r.fulfill({ json: { action } });
    });
    const panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.locator('#sp-input').fill('Search this page for cobalt');
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(panel.getByRole('dialog')).toContainText('cobalt');
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expect(target.locator('#query')).toHaveValue('cobalt');
    await expect(panel.getByRole('dialog')).toContainText('Search now');
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expect(target.locator('output')).toHaveText('Result: cobalt');
    await expect(panel.locator('.sp-msg.assistant')).toContainText('Searched for cobalt.');
  } finally { await context.close(); }
});

test('declining an action leaves the page unchanged and releases the task', async ({ baseURL }) => {
  const { context, id } = await browser();
  try {
    await context.route('https://agent.test/**', r => r.fulfill({ contentType: 'text/html', body: html }));
    const target = await context.newPage(); await target.goto('https://agent.test/form');
    await target.request.delete(`${baseURL}/api/conversation`);
    await context.route('**/api/browser/plan', r => {
      const b = r.request().postDataJSON();
      return r.fulfill({ json: { action: b.results.length ? { kind: 'fill', ref: b.observation.elements.find((e: any) => e.tag === 'input').ref, text: 'do not fill' } : { kind: 'observe' } } });
    });
    const panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.locator('#sp-input').fill('Fill the search box');
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await panel.getByRole('button', { name: 'Cancel action', exact: true }).click();
    await expect(target.locator('#query')).toHaveValue('');
    await expect(panel.locator('.sp-msg.assistant')).toContainText('declined');
    await expect(panel.locator('#sp-input')).toBeEnabled();
  } finally { await context.close(); }
});

test('local Qwen opens a requested URL from a natural-language order @vlm', async ({ baseURL }) => {
  test.setTimeout(90000);
  const { context } = await browser();
  try {
    await context.route('https://agent.test/**', r => r.fulfill({ contentType: 'text/html', body: '<title>Opened test site</title><h1>Requested site is open</h1>' }));
    const web = await app(context, baseURL!);
    await web.getByLabel('Message Qwen').fill('Can you open ' + baseURL + '/fixture please?');
    await web.getByRole('button', { name: 'Send message' }).click();
    await expect.poll(() => context.pages().some(p => p.url() === baseURL + '/fixture'), { timeout: 40000 }).toBe(true);
    await web.bringToFront();
    await expect(web.locator('.message.assistant')).toContainText('Browser activity:', { timeout: 40000 });
  } finally { await context.close(); }
});



test('local Qwen completes a confirmed multi-step form task @vlm', async ({ baseURL }) => {
  test.setTimeout(120000);
  const { context, id } = await browser();
  try {
    await context.route('https://agent.test/**', r => r.fulfill({ contentType: 'text/html', body: html }));
    const target = await context.newPage(); await target.goto('https://agent.test/form');
    await target.request.delete(`${baseURL}/api/conversation`);
    const panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
    await panel.locator('#sp-input').fill('Fill Search with cobalt and click Search now. Stop when Result: cobalt appears.');
    await panel.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(panel.getByRole('dialog')).toContainText('cobalt', { timeout: 40000 });
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expect(target.locator('#query')).toHaveValue('cobalt');
    await expect(panel.getByRole('dialog')).toContainText('Search now', { timeout: 40000 });
    await panel.getByRole('button', { name: 'Allow action', exact: true }).click();
    await expect(target.locator('output')).toHaveText('Result: cobalt');
    await expect(panel.locator('.sp-msg.assistant')).toContainText('Browser activity:', { timeout: 40000 });
  } finally { await context.close(); }
});

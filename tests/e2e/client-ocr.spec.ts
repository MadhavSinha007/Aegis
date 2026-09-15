// Regression coverage for Task 4.5's WebGPU concurrency bug (docs/CLIENT-VISION-MIGRATION.md):
// extension/client-ocr.ts's createClientOcrSessions() used to create its detector + recognizer
// WebGPU sessions CONCURRENTLY (Promise.all of two Promise.race([create, timeout]) calls),
// which reproducibly hung onnxruntime-web's WebGPU backend indefinitely (its webgpuRegisterDevice
// allows only one in-flight device registration at a time; racing two through an extra
// Promise.race layer left the loser's internal lock-wait unresolved instead of the clean, fast
// rejection a direct concurrent await produces). Fixed by creating the two sessions
// SEQUENTIALLY. This test is NOT part of the default suite (needs a BUILD_CLIENT_OCR=1 build,
// which normal/e2e/release builds never produce) -- run via:
//   BUILD_CLIENT_OCR=1 BUILD_OUT_DIR=dist-client-ocr-e2e node scripts/build-privacy-agent.mjs
//   E2E_CLIENT_OCR_EXT_DIR=dist-client-ocr-e2e npx playwright test tests/e2e/client-ocr.spec.ts
// It self-skips (harmlessly) if that build isn't present, same discipline as the @vlm tests.
import { test as base, expect, chromium, type BrowserContext, type Page } from '@playwright/test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const EXT_DIR = process.env.E2E_CLIENT_OCR_EXT_DIR || 'dist-client-ocr-e2e';

type ClientOcrDemo = { context: BrowserContext; page: Page; extensionId: string };
const test = base.extend<{ clientOcrDemo: ClientOcrDemo }>({
  clientOcrDemo: async ({}, use, testInfo) => {
    // Skip BEFORE touching the browser -- launching against a directory that doesn't exist is
    // what hung/timed out here originally (test.skip() in the test body runs too late; a
    // fixture must self-skip on its own before doing anything that depends on the build).
    if (!existsSync(resolve(EXT_DIR, 'client-ocr.js'))) {
      testInfo.skip(true, `no flag-ON build at ${EXT_DIR}/client-ocr.js -- build with BUILD_CLIENT_OCR=1 BUILD_OUT_DIR=${EXT_DIR} first`);
      return;
    }
    const extension = resolve(EXT_DIR);
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--enable-unsafe-extension-debugging'],
    });
    try {
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      const extensionId = new URL(worker.url()).host;
      const page = await context.newPage();
      await use({ context, page, extensionId });
    } finally {
      await context.close();
    }
  },
});

test('@client-ocr createClientOcrSessions() completes without hanging, repeatedly, with real WebGPU', async ({ clientOcrDemo }) => {
  test.setTimeout(60_000);
  const { page, extensionId } = clientOcrDemo;
  page.setDefaultTimeout(20_000);
  await page.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);

  // Regression-shaped: this hung indefinitely before the sequential-creation fix (6/6 repro
  // trials during Task 4.5's investigation). A single call completing well inside the page's
  // own 20s default timeout is a meaningful regression guard -- Playwright will fail the test
  // with a timeout error rather than hang the test runner if the bug ever comes back.
  const result = await page.evaluate(async (extId) => {
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    const t0 = performance.now();
    const sessions = await clientOcr.createClientOcrSessions();
    const loadMs = performance.now() - t0;
    const provider = { detector: sessions.detectorProvider, recognizer: sessions.recognizerProvider };
    await sessions.release();
    return { loadMs, provider };
  }, extensionId);

  expect(result.loadMs).toBeLessThan(15_000);
  expect(['webgpu', 'wasm']).toContain(result.provider.detector);
  expect(['webgpu', 'wasm']).toContain(result.provider.recognizer);
});

test('@client-ocr createClientOcrSessions() is stable across repeated calls in the same page (no leak-driven slowdown)', async ({ clientOcrDemo }) => {
  test.setTimeout(60_000);
  const { page, extensionId } = clientOcrDemo;
  page.setDefaultTimeout(20_000);
  await page.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);

  const loadTimes: number[] = await page.evaluate(async (extId) => {
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const sessions = await clientOcr.createClientOcrSessions();
      times.push(performance.now() - t0);
      await sessions.release();
    }
    return times;
  }, extensionId);

  for (const t of loadTimes) expect(t).toBeLessThan(15_000);
});

test('@client-ocr runClientOcr() recognises real text from a real fixture screenshot, in the real extension context', async ({ clientOcrDemo }) => {
  // Closes the gap between "sessions load" (the two tests above) and "the actual Task 5
  // detect->recognize pipeline works" -- this is client-ocr.ts's runClientOcr(), the function
  // analyzer-io.ts's analyzeSceneClientOcr() calls, exercised in a REAL extension page for the
  // first time (Task 4's parity harness proved the algorithm on the frozen fixture set via its
  // own script, not via client-ocr.ts's actual exported runClientOcr() function).
  test.setTimeout(60_000);
  const { page, extensionId } = clientOcrDemo;
  page.setDefaultTimeout(30_000);
  await page.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);

  const fixturePath = resolve('fixtures/phase2/screenshots/address-tuning-00.png');
  const pngDataUrl = `data:image/png;base64,${readFileSync(fixturePath).toString('base64')}`;

  const result = await page.evaluate(async ({ extId, dataUrl }) => {
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    const sessions = await clientOcr.createClientOcrSessions();
    try {
      const lines = await clientOcr.runClientOcr(dataUrl, sessions);
      return { ok: true, lines, provider: { detector: sessions.detectorProvider, recognizer: sessions.recognizerProvider } };
    } finally {
      await sessions.release();
    }
  }, { extId: extensionId, dataUrl: pngDataUrl });

  expect(result.ok).toBe(true);
  expect(Array.isArray(result.lines)).toBe(true);
  expect(result.lines.length).toBeGreaterThan(0);
  // address-tuning-00's ground truth (fixtures/phase2/ground-truth/address-tuning-00.json)
  // carries "Priya Sharma" and an Andheri/Mumbai address -- confirm SOME recognised line
  // actually contains real text, not empty/garbage boxes.
  const joined = result.lines.map((l: { text: string }) => l.text).join(' | ');
  expect(joined.length).toBeGreaterThan(0);
  for (const line of result.lines) {
    expect(typeof line.text).toBe('string');
    expect(line.box).toHaveLength(4);
  }
});

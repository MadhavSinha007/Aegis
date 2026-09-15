// Client-vision migration Task 3 (docs/CLIENT-VISION-MIGRATION.md): load the existing PP-OCRv4
// ONNX models via extension/client-ocr.ts's createClientOcrSessions() and run ONE dummy inference
// through each session, isolated from the real pipeline. This script does NOT touch fixtures,
// the Python analyzer, or any real extension surface (popup/sidepanel/background) -- it loads the
// flag-ON build's own dedicated client-ocr.js entry point in a bare extension page and calls only
// the one exported factory function.
//
// Usage: BUILD_CLIENT_OCR=1 node scripts/build-privacy-agent.mjs --outdir (see below), then:
//   node scripts/client-ocr-smoke.mjs
import { chromium } from '@playwright/test';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';

const outDir = 'dist-client-ocr-smoke';
execSync('node scripts/build-privacy-agent.mjs', {
  stdio: 'inherit',
  env: { ...process.env, BUILD_CLIENT_OCR: '1', BUILD_OUT_DIR: outDir },
});

const extension = resolve(outDir);
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [
    `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    '--enable-unsafe-extension-debugging',
    // --disable-webgpu: WebGPU adapter/device creation in this sandboxed, GPU-less environment
    // is UNRELIABLE -- one run completed with the detector landing on 'webgpu' in ~1.7s, a repeat
    // run instead spun a Chrome renderer process for 500+ CPU-seconds with no result (killed
    // manually). That is upstream Chromium/SwiftShader flakiness in this sandbox, not something
    // client-ocr.ts's own webgpu-then-wasm fallback can paper over -- and a smoke test that hangs
    // nondeterministically is worse than one that deterministically proves the wasm path. wasm is
    // the guaranteed-available EP (same one vision.ts/recognize.ts already use in production), so
    // disabling webgpu here makes THIS script's result repeatable; the one-time webgpu success is
    // reported separately as a positive data point, not re-chased.
    '--disable-webgpu',
  ],
});

try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;

  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`); // blank host page, built only when the flag is on

  page.setDefaultTimeout(45_000);
  const result = await page.evaluate(async (extId) => {
    const withTimeout = (p, ms, label) => Promise.race([
      p, new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out: ${label}`)), ms)),
    ]);
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    // The identical already-loaded onnxruntime-web/webgpu instance client-ocr.ts uses internally
    // (bare specifiers like 'onnxruntime-web/webgpu' don't resolve outside a bundled entry point,
    // so client-ocr.ts exposes the module it already resolved instead of re-importing it here).
    const ort = await clientOcr.getClientOcrRuntime();

    const t0 = performance.now();
    const sessions = await withTimeout(clientOcr.createClientOcrSessions(), 30_000, 'createClientOcrSessions');
    const loadMs = performance.now() - t0;

    // ONE dummy inference per model, isolated -- shapes match each model's real input contract
    // (NCHW float32; detector accepts any multiple-of-32 H/W, recognizer is fixed-height-48 for
    // the CTC head -- see extension/vision.ts and extension/recognize-bounds.ts). No screenshot
    // decode, no real image: pure shape/dtype-correct zero tensors, purely to prove the runtime
    // executes a real forward pass end-to-end on this build's actual model files.
    let detectorRan = false, recognizerRan = false, detOutShape = null, recOutShape = null;
    try {
      const detIn = new ort.Tensor('float32', new Float32Array(1 * 3 * 32 * 32), [1, 3, 32, 32]);
      const detFeeds = {}; detFeeds[sessions.detector.inputNames[0]] = detIn;
      const t1 = performance.now();
      const detOut = await sessions.detector.run(detFeeds);
      const detMs = performance.now() - t1;
      detectorRan = true;
      detOutShape = Object.values(detOut)[0]?.dims ?? null;

      const recIn = new ort.Tensor('float32', new Float32Array(1 * 3 * 48 * 320), [1, 3, 48, 320]);
      const recFeeds = {}; recFeeds[sessions.recognizer.inputNames[0]] = recIn;
      const t2 = performance.now();
      const recOut = await sessions.recognizer.run(recFeeds);
      const recMs = performance.now() - t2;
      recognizerRan = true;
      recOutShape = Object.values(recOut)[0]?.dims ?? null;

      await sessions.release();
      return {
        ok: true, loadMs, detMs, recMs,
        detectorProvider: sessions.detectorProvider, recognizerProvider: sessions.recognizerProvider,
        detectorRan, recognizerRan, detOutShape, recOutShape,
      };
    } catch (e) {
      return { ok: false, error: String(e?.stack || e), detectorRan, recognizerRan };
    }
  }, extensionId);

  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
} finally {
  await context.close();
}

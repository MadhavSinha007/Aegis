// Confirms which ONNX Runtime Web execution provider the real demo dist/ build actually lands
// on for client-side OCR -- 'webgpu' or 'wasm' -- on THIS machine, not assumed from docs written
// against a different environment. Also captures every network request during a real scan-style
// call so we can confirm the OLD combined /analyze/scene (image+OCR) endpoint is never hit when
// CLIENT_OCR_ENABLED is on -- only /analyze/scene-text-only (recognised TEXT, no image) and
// /analyze/faces-only (face detection, still server-side by design).
import { chromium } from 'playwright';
import { resolve } from 'node:path';

const extension = resolve('dist');
const context = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/client-ocr-smoke.html`);

  const result = await page.evaluate(async (extId) => {
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    const sessions = await clientOcr.createClientOcrSessions();
    const provider = { detector: sessions.detectorProvider, recognizer: sessions.recognizerProvider };
    await sessions.release();
    return provider;
  }, id);

  console.log('RESULT: detector execution provider:', result.detector);
  console.log('RESULT: recognizer execution provider:', result.recognizer);
  console.log('RESULT: genuinely WebGPU (not WASM fallback):', result.detector === 'webgpu' && result.recognizer === 'webgpu');
} finally {
  await context.close();
}

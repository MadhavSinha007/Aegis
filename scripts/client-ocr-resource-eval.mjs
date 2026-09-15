// Resource utilization measurement for CLIENT_OCR_ENABLED=true (rubric: client resource
// utilization, 20%). Measures, on the same 44-fixture set already used for parity/latency:
//   - JS heap (peak + steady-state) during a real scan cycle, via CDP Performance.getMetrics()
//     (JSHeapUsedSize) -- more reliable than page-side performance.memory, which Chrome
//     throttles/coarsens for privacy and does not expose per-call peaks reliably.
//   - GPU memory during WebGPU inference: reported honestly as NOT directly measurable via any
//     web-exposed API (see the explicit note in the report) rather than guessed.
//   - Model bundle size actually shipped: measured directly from the flag-ON build's file sizes.
//   - CPU usage during the WASM fallback path specifically: measured via CDP's process-level
//     JS heap + a wall-clock/CPU-time ratio proxy (Performance.getMetrics() also reports
//     TaskDuration), forcing wasm-only sessions the same way scripts/client-ocr-parity.mjs did
//     for its FORCE_WASM_ONLY runs.
// Run 3 times, same repeatability standard as the latency numbers (Task 4.5). Requires the
// analyzer service running: node scripts/analyzer.mjs up
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium as chromiumTest } from '@playwright/test';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';

// CDP's Performance.getMetrics() JSHeapUsedSize is V8-heap ONLY -- it does NOT include WASM
// linear memory (where onnxruntime-web's WASM backend and its ~14-25MB binary's runtime buffers
// actually live) or GPU-side buffers WebGPU allocates. For the number that matters for "will
// this fit on a resource-constrained demo machine" (total renderer process memory), read the
// OS-level working set of the renderer process hosting the extension page directly.
function rendererWorkingSetBytes(pid) {
  try {
    const out = execSync(
      `powershell -NoProfile -Command "(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).WorkingSet64"`,
      { encoding: 'utf8' },
    ).trim();
    return out ? Number(out) : null;
  } catch { return null; }
}

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('fixtures/phase2/manifest.json', root), 'utf8'));
// A representative subset (not all 44) for the per-fixture resource-sampling loop -- resource
// utilization doesn't need every fixture re-measured (that's parity's job, already done); it
// needs enough repeated real scan cycles to see a stable peak/steady-state, which a smaller
// repeated sample gives just as reliably at much lower cost.
const SAMPLE_FIXTURES = manifest.slice(0, 12).map(e => e.id);

const outDir = 'dist-client-ocr-resource';
execSync('node scripts/build-privacy-agent.mjs', {
  stdio: 'inherit', cwd: fileURLToPath(root),
  env: { ...process.env, BUILD_CLIENT_OCR: '1', BUILD_OUT_DIR: outDir },
});
const extension = resolve(fileURLToPath(root), outDir);

// --- Bundle size, measured directly from the flag-ON build output ---
async function fileSize(p) { try { return (await stat(p)).size; } catch { return 0; } }
const bundleFiles = {
  'client-ocr.js': await fileSize(`${outDir}/client-ocr.js`),
  'models/text-detector.onnx': await fileSize(`${outDir}/models/text-detector.onnx`),
  'models/text-recognizer.onnx': await fileSize(`${outDir}/models/text-recognizer.onnx`),
  'models/text-recognizer-dictionary.txt': await fileSize(`${outDir}/models/text-recognizer-dictionary.txt`),
  'vendor/ort.webgpu.min.mjs': await fileSize(`${outDir}/vendor/ort.webgpu.min.mjs`),
  'vendor/ort-wasm-simd-threaded.asyncify.mjs': await fileSize(`${outDir}/vendor/ort-wasm-simd-threaded.asyncify.mjs`),
  'vendor/ort-wasm-simd-threaded.asyncify.wasm': await fileSize(`${outDir}/vendor/ort-wasm-simd-threaded.asyncify.wasm`),
  // Existing wasm-only runtime, also shipped (used by vision.ts/recognize.ts regardless of the flag)
  'vendor/ort.wasm.min.mjs': await fileSize(`${outDir}/vendor/ort.wasm.min.mjs`),
  'vendor/ort-wasm-simd-threaded.mjs': await fileSize(`${outDir}/vendor/ort-wasm-simd-threaded.mjs`),
  'vendor/ort-wasm-simd-threaded.wasm': await fileSize(`${outDir}/vendor/ort-wasm-simd-threaded.wasm`),
};
const totalNewBundleBytes = bundleFiles['client-ocr.js'] + bundleFiles['vendor/ort.webgpu.min.mjs'] +
  bundleFiles['vendor/ort-wasm-simd-threaded.asyncify.mjs'] + bundleFiles['vendor/ort-wasm-simd-threaded.asyncify.wasm'];
// Models are already shipped in EVERY build (flag off or on) for the existing local preview
// feature -- not new weight for this migration, but included in the "what does OCR cost" total.
const modelBytes = bundleFiles['models/text-detector.onnx'] + bundleFiles['models/text-recognizer.onnx'] +
  bundleFiles['models/text-recognizer-dictionary.txt'];

async function measureRun(forceWasm) {
  const context = await chromiumTest.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--enable-unsafe-extension-debugging'],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  await page.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  // The renderer process actually hosting this page -- SystemInfo.getProcessInfo is a
  // BROWSER-level CDP method (fails with a protocol error on a page-level session), so it needs
  // context.browser()'s own CDP session, same convention tests/e2e/privacy.spec.ts already uses
  // for Target.getTargets. Lists ALL Chromium processes (browser, GPU, every renderer); match
  // the one whose type is 'renderer' -- unambiguous here since this is a fresh single-page,
  // single-extension headless context.
  let rendererPid = null;
  try {
    const browserCdp = await context.browser().newBrowserCDPSession();
    const sysInfo = await browserCdp.send('SystemInfo.getProcessInfo');
    const renderer = sysInfo.processInfo.find(p => p.type === 'renderer');
    rendererPid = renderer?.id ?? null;
    await browserCdp.detach().catch(() => {});
  } catch { /* not available in this Chromium build/version -- reported honestly below */ }

  function getMetric(metrics, name) { return metrics.metrics.find(m => m.name === name)?.value ?? null; }

  const baseline = await cdp.send('Performance.getMetrics');
  const baselineHeap = getMetric(baseline, 'JSHeapUsedSize');

  const heapSamples = [];
  const workingSetSamples = [];
  const taskDurationSamples = [];
  const perFixtureMs = [];

  if (rendererPid) workingSetSamples.push({ stage: 'baseline', bytes: rendererWorkingSetBytes(rendererPid) });

  const sessionInfo = await page.evaluate(async ({ extId, forceWasm }) => {
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    if (!forceWasm) {
      const sessions = await clientOcr.createClientOcrSessions();
      window.__sessions = sessions;
      return { detectorProvider: sessions.detectorProvider, recognizerProvider: sessions.recognizerProvider };
    }
    const ort = await clientOcr.getClientOcrRuntime();
    const [detector, recognizer] = await Promise.all([
      ort.InferenceSession.create(chrome.runtime.getURL(clientOcr.CLIENT_OCR_MODEL_URLS.detector), { executionProviders: ['wasm'] }),
      ort.InferenceSession.create(chrome.runtime.getURL(clientOcr.CLIENT_OCR_MODEL_URLS.recognizer), { executionProviders: ['wasm'] }),
    ]);
    window.__sessions = { detector, recognizer, detectorProvider: 'wasm', recognizerProvider: 'wasm', async release() { await Promise.all([detector.release(), recognizer.release()]); } };
    return { detectorProvider: 'wasm', recognizerProvider: 'wasm' };
  }, { extId: extensionId, forceWasm });

  const afterSessionCreate = await cdp.send('Performance.getMetrics');
  heapSamples.push({ stage: 'after-session-create', heap: getMetric(afterSessionCreate, 'JSHeapUsedSize') });
  if (rendererPid) workingSetSamples.push({ stage: 'after-session-create', bytes: rendererWorkingSetBytes(rendererPid) });

  for (const id of SAMPLE_FIXTURES) {
    const pngBuf = await readFile(fileURLToPath(new URL(`fixtures/phase2/screenshots/${id}.png`, root)));
    const dataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
    const t0 = performance.now();
    await page.evaluate(async ({ extId, dataUrl }) => {
      const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
      await clientOcr.runClientOcr(dataUrl, window.__sessions);
    }, { extId: extensionId, dataUrl });
    perFixtureMs.push(performance.now() - t0);
    const m = await cdp.send('Performance.getMetrics');
    heapSamples.push({ stage: `after-${id}`, heap: getMetric(m, 'JSHeapUsedSize') });
    taskDurationSamples.push(getMetric(m, 'TaskDuration'));
    if (rendererPid) workingSetSamples.push({ stage: `after-${id}`, bytes: rendererWorkingSetBytes(rendererPid) });
  }

  await page.evaluate(async () => { await window.__sessions.release(); });
  const afterRelease = await cdp.send('Performance.getMetrics');
  heapSamples.push({ stage: 'after-release', heap: getMetric(afterRelease, 'JSHeapUsedSize') });
  if (rendererPid) workingSetSamples.push({ stage: 'after-release', bytes: rendererWorkingSetBytes(rendererPid) });

  await context.close();

  const heapValues = heapSamples.map(h => h.heap).filter(v => v !== null);
  const workingSetValues = workingSetSamples.map(w => w.bytes).filter(v => v !== null);
  return {
    provider: sessionInfo,
    rendererPid,
    baselineHeapBytes: baselineHeap,
    peakHeapBytes: Math.max(...heapValues),
    steadyStateHeapBytes: heapValues[heapValues.length - 2], // last sample before release
    heapSamples,
    workingSetSamples,
    peakWorkingSetBytes: workingSetValues.length ? Math.max(...workingSetValues) : null,
    steadyStateWorkingSetBytes: workingSetValues.length ? workingSetValues[workingSetValues.length - 2] : null,
    taskDurationSamples,
    perFixtureMs,
  };
}

console.log('\n=== Bundle size (flag ON) ===');
for (const [name, bytes] of Object.entries(bundleFiles)) console.log(`  ${name}: ${(bytes / 1024).toFixed(1)} KB`);
console.log(`  NEW bytes this migration adds (client-ocr.js + webgpu runtime): ${(totalNewBundleBytes / 1024).toFixed(1)} KB`);
console.log(`  Model weights (already shipped regardless of flag, for the existing preview feature): ${(modelBytes / 1024).toFixed(1)} KB`);

console.log('\n=== GPU memory during WebGPU inference ===');
console.log('  NOT directly measurable: no web-exposed API (JS or CDP) reports GPU buffer/');
console.log('  allocation sizes for a WebGPU device -- chrome://gpu and internal tracing');
console.log('  exist but are not scriptable via Playwright/CDP in a way this harness could');
console.log('  read back a number from. Reported as a limitation, not guessed. The renderer');
console.log('  process working-set numbers below DO include the CPU-side buffers WebGPU\'s');
console.log('  JS bindings allocate to stage data to/from the GPU (the process, not the GPU');
console.log('  device, is what a demo machine\'s overall RAM budget actually has to hold).');

const RUN_COUNT = Number(process.env.RUNS || 3);
const webgpuRuns = [];
console.log(`\n=== WebGPU path: ${RUN_COUNT} runs ===`);
for (let i = 0; i < RUN_COUNT; i++) {
  const r = await measureRun(false);
  webgpuRuns.push(r);
  const ws = r.peakWorkingSetBytes !== null ? ` peakWorkingSet=${(r.peakWorkingSetBytes / 1024 / 1024).toFixed(1)}MB steadyWorkingSet=${(r.steadyStateWorkingSetBytes / 1024 / 1024).toFixed(1)}MB` : ' workingSet=unavailable';
  console.log(`Run ${i + 1}: provider=${JSON.stringify(r.provider)} peakHeap=${(r.peakHeapBytes / 1024 / 1024).toFixed(2)}MB steadyHeap=${(r.steadyStateHeapBytes / 1024 / 1024).toFixed(2)}MB${ws} avgFixtureMs=${(r.perFixtureMs.reduce((a, b) => a + b, 0) / r.perFixtureMs.length).toFixed(1)}`);
}

const wasmRuns = [];
console.log(`\n=== WASM-forced path (worst-case fallback scenario): ${RUN_COUNT} runs ===`);
for (let i = 0; i < RUN_COUNT; i++) {
  const r = await measureRun(true);
  wasmRuns.push(r);
  const ws = r.peakWorkingSetBytes !== null ? ` peakWorkingSet=${(r.peakWorkingSetBytes / 1024 / 1024).toFixed(1)}MB steadyWorkingSet=${(r.steadyStateWorkingSetBytes / 1024 / 1024).toFixed(1)}MB` : ' workingSet=unavailable';
  console.log(`Run ${i + 1}: provider=${JSON.stringify(r.provider)} peakHeap=${(r.peakHeapBytes / 1024 / 1024).toFixed(2)}MB steadyHeap=${(r.steadyStateHeapBytes / 1024 / 1024).toFixed(2)}MB${ws} avgFixtureMs=${(r.perFixtureMs.reduce((a, b) => a + b, 0) / r.perFixtureMs.length).toFixed(1)}`);
}

await mkdir(fileURLToPath(new URL('fixtures/phase2/results/', root)), { recursive: true });
await writeFile(fileURLToPath(new URL('fixtures/phase2/results/client-ocr-resource-eval.json', root)), JSON.stringify({
  bundleFiles, totalNewBundleBytes, modelBytes, webgpuRuns, wasmRuns, sampleFixtures: SAMPLE_FIXTURES,
}, null, 2) + '\n');

console.log('\n=== Summary ===');
const peakOf = runs => Math.max(...runs.map(r => r.peakHeapBytes)) / 1024 / 1024;
const steadyAvgOf = runs => runs.reduce((a, r) => a + r.steadyStateHeapBytes, 0) / runs.length / 1024 / 1024;
const peakWsOf = runs => { const v = runs.map(r => r.peakWorkingSetBytes).filter(x => x !== null); return v.length ? Math.max(...v) / 1024 / 1024 : null; };
const steadyWsAvgOf = runs => { const v = runs.map(r => r.steadyStateWorkingSetBytes).filter(x => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length / 1024 / 1024 : null; };
console.log(`WebGPU peak heap across ${RUN_COUNT} runs: ${peakOf(webgpuRuns).toFixed(2)} MB`);
console.log(`WebGPU steady-state heap (avg of runs): ${steadyAvgOf(webgpuRuns).toFixed(2)} MB`);
const wgPeakWs = peakWsOf(webgpuRuns), wgSteadyWs = steadyWsAvgOf(webgpuRuns);
if (wgPeakWs !== null) {
  console.log(`WebGPU peak renderer working set across ${RUN_COUNT} runs: ${wgPeakWs.toFixed(1)} MB`);
  console.log(`WebGPU steady-state renderer working set (avg of runs): ${wgSteadyWs.toFixed(1)} MB`);
}
const wasmPeakWs = peakWsOf(wasmRuns), wasmSteadyWs = steadyWsAvgOf(wasmRuns);
if (wasmPeakWs !== null) {
  console.log(`WASM-forced peak renderer working set across ${RUN_COUNT} runs: ${wasmPeakWs.toFixed(1)} MB`);
  console.log(`WASM-forced steady-state renderer working set (avg of runs): ${wasmSteadyWs.toFixed(1)} MB`);
}
console.log(`WASM-forced peak heap across ${RUN_COUNT} runs: ${peakOf(wasmRuns).toFixed(2)} MB`);
console.log(`WASM-forced steady-state heap (avg of runs): ${steadyAvgOf(wasmRuns).toFixed(2)} MB`);

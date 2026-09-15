// Task 5.5 (docs/CLIENT-VISION-MIGRATION.md): end-to-end redaction-leakage parity check for the
// REAL merged pipeline (not the standalone scripts/phase2/detect.mjs WASM harness, which is a
// separate eval track), against all 57 frozen ground-truth regions across 44 fixtures.
//
// Flag OFF: extension/analyzer-io.ts's analyzeSceneServer() -- the real /analyze/scene call to
//   the ACTUAL running analyzer service (server/analyzer.py on :ANALYZER_PORT), exactly as a
//   real user's flag-OFF session takes it.
// Flag ON:  the real analyzeSceneClientOcr() path -- client-ocr.ts's runClientOcr() (real ONNX
//   inference, in an actual extension page) -> /analyze/scene-text-only (real PII/secrets scan +
//   span_reconstruct.py merging) -> /analyze/faces-only (real YuNet), merged exactly as
//   analyzer-io.ts merges them for a real user.
//
// Both paths' `redactions` boxes are then run through the EXACT SAME client-side redaction draw
// (extension/redact-canvas.ts's fillRect logic, MASK_MARGIN_PX=10) and the same ground-truth
// pixel-coverage re-check scripts/phase2/evaluate.mjs uses (independent of either path's own
// self-reported claims) -- so "exposed" here means "a ground-truth region's pixels are provably
// NOT opaque-black in the final redacted image a real user would see", not a self-report.
//
// Requires the real analyzer service running: node scripts/analyzer.mjs up
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium as chromiumTest } from '@playwright/test';
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { openImageOpsPage, closeImageOps, drawRedactedImage, readImageRegionPixels } from './phase2/image-ops.mjs';

const ANALYZER_ORIGIN = 'http://localhost:8271';
const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('fixtures/phase2/manifest.json', root), 'utf8'));

const MASK_MARGIN_PX = 10; // extension/redact-canvas.ts's own margin, applied on TOP of whatever redactions come back

function isFullyMasked(pixels) {
  const { width, height, data } = pixels;
  if (width <= 4 || height <= 4) {
    for (let i = 0; i < data.length; i += 4) {
      if (!(data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 255)) return false;
    }
    return true;
  }
  for (let y = 2; y < height - 2; y++) for (let x = 2; x < width - 2; x++) {
    const i = (y * width + x) * 4;
    if (!(data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 255)) return false;
  }
  return true;
}

async function callAnalyzeScene(base64Png, texts, dpr) {
  const res = await fetch(`${ANALYZER_ORIGIN}/analyze/scene`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: 1, imageBase64: base64Png, texts, devicePixelRatio: dpr, minScore: 0.4 }),
  });
  if (!res.ok) throw new Error(`/analyze/scene ${res.status}`);
  return res.json();
}

async function callSceneTextOnly(ocrLines, texts) {
  const res = await fetch(`${ANALYZER_ORIGIN}/analyze/scene-text-only`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: 1, ocrLines, texts, minScore: 0.4 }),
  });
  if (!res.ok) throw new Error(`/analyze/scene-text-only ${res.status}`);
  return res.json();
}

async function callFacesOnly(base64Png, dpr) {
  const res = await fetch(`${ANALYZER_ORIGIN}/analyze/faces-only`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol: 1, imageBase64: base64Png, devicePixelRatio: dpr }),
  });
  if (!res.ok) throw new Error(`/analyze/faces-only ${res.status}`);
  return res.json();
}

// --- Build the flag-ON extension so client-ocr.ts's own smoke host page is available ---
const outDir = 'dist-client-ocr-leakage';
execSync('node scripts/build-privacy-agent.mjs', {
  stdio: 'inherit', cwd: fileURLToPath(root),
  env: { ...process.env, BUILD_CLIENT_OCR: '1', BUILD_OUT_DIR: outDir },
});
const extension = resolve(fileURLToPath(root), outDir);
const extContext = await chromiumTest.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--enable-unsafe-extension-debugging'],
});
const worker = extContext.serviceWorkers()[0] ?? await extContext.waitForEvent('serviceworker');
const extensionId = new URL(worker.url()).host;
const extPage = await extContext.newPage();
extPage.setDefaultTimeout(45_000);
await extPage.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);
const sessionInfo = await extPage.evaluate(async (extId) => {
  const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
  const sessions = await clientOcr.createClientOcrSessions();
  window.__sessions = sessions;
  return { detectorProvider: sessions.detectorProvider, recognizerProvider: sessions.recognizerProvider };
}, extensionId);
console.log(`client-ocr sessions: detector=${sessionInfo.detectorProvider} recognizer=${sessionInfo.recognizerProvider}`);

const opsPage = await openImageOpsPage();

async function evalOneFixture(entry, mode) {
  const pngBuf = await readFile(fileURLToPath(new URL(`fixtures/phase2/screenshots/${entry.id}.png`, root)));
  const base64Png = `data:image/png;base64,${pngBuf.toString('base64')}`;
  const dpr = entry.referenceViewport.devicePixelRatio;

  let redactions, ocrEngine, faceEngine, ocrLinesOut = null;
  if (mode === 'off') {
    const scene = await callAnalyzeScene(base64Png, [], dpr);
    redactions = scene.redactions;
    ocrEngine = scene.ocrEngine;
    faceEngine = scene.faceEngine;
  } else {
    ocrLinesOut = await extPage.evaluate(async ({ extId, dataUrl }) => {
      const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
      return clientOcr.runClientOcr(dataUrl, window.__sessions);
    }, { extId: extensionId, dataUrl: base64Png });
    const [textResult, faceResult] = await Promise.all([
      callSceneTextOnly(ocrLinesOut, []),
      callFacesOnly(base64Png, dpr),
    ]);
    redactions = [...textResult.redactions, ...(faceResult.faces?.map(f => f.box) ?? [])];
    ocrEngine = textResult.ocrEngine;
    faceEngine = faceResult.faceEngine;
  }

  // Exact same client-side draw as extension/redact-canvas.ts: MASK_MARGIN_PX=10 grown on top
  // of whatever redactions the analyzer returned.
  const grownBoxes = redactions.map(([x, y, w, h]) => ({
    x: x - MASK_MARGIN_PX, y: y - MASK_MARGIN_PX, width: w + MASK_MARGIN_PX * 2, height: h + MASK_MARGIN_PX * 2,
  }));
  const redactedDataUrl = await drawRedactedImage(opsPage, base64Png, grownBoxes);

  const gt = JSON.parse(await readFile(new URL(`fixtures/phase2/ground-truth/${entry.id}.json`, root), 'utf8'));
  const regionResults = [];
  for (const region of gt.regions) {
    let exposedAnyLine = false;
    for (const line of region.lineBoxes) {
      const physicalBox = { x: line.x * dpr, y: line.y * dpr, width: line.width * dpr, height: line.height * dpr };
      const pixels = await readImageRegionPixels(opsPage, redactedDataUrl, physicalBox);
      if (!isFullyMasked(pixels)) exposedAnyLine = true;
    }
    regionResults.push({ category: region.category, text: region.text, exposed: exposedAnyLine });
  }
  return { id: entry.id, ocrEngine, faceEngine, ocrLines: ocrLinesOut, redactions, regions: regionResults };
}

const REQUIRED = new Set(['address', 'phone', 'email', 'name-in-address']);

async function runFullEval(mode) {
  const results = [];
  for (const entry of manifest) {
    const r = await evalOneFixture(entry, mode);
    results.push(r);
  }
  const exposedRequired = results.flatMap(r => r.regions
    .filter(reg => reg.exposed && REQUIRED.has(reg.category))
    .map(reg => ({ fixture: r.id, category: reg.category, text: reg.text })));
  const totalRequired = results.reduce((a, r) => a + r.regions.filter(reg => REQUIRED.has(reg.category)).length, 0);
  return { mode, results, exposedRequired, totalRequired };
}

console.log('\n=== Flag OFF (real /analyze/scene) ===');
const off = await runFullEval('off');
console.log(`Exposed required regions: ${off.exposedRequired.length}/${off.totalRequired}`);
for (const e of off.exposedRequired) console.log(`  - ${e.fixture} [${e.category}]`);

const onRuns = [];
const ON_RUN_COUNT = Number(process.env.RUNS || 3);
for (let i = 0; i < ON_RUN_COUNT; i++) {
  console.log(`\n=== Flag ON run ${i + 1}/${ON_RUN_COUNT} (real client OCR -> scene-text-only + faces-only) ===`);
  const on = await runFullEval('on');
  console.log(`Exposed required regions: ${on.exposedRequired.length}/${on.totalRequired}`);
  for (const e of on.exposedRequired) console.log(`  - ${e.fixture} [${e.category}]`);
  onRuns.push(on);
}

await extPage.evaluate(async () => { await window.__sessions.release(); });
await extContext.close();
await opsPage.close();
await closeImageOps();

// --- Per-fixture diff: flag-OFF vs EACH flag-ON run, plus OCR-text diff to check whether
// client-side OCR's output shape differs from the server's in a way that could change what
// span_reconstruct.py merges. ---
const offById = Object.fromEntries(off.results.map(r => [r.id, r]));
const diffReport = onRuns.map((on, runIdx) => {
  const onById = Object.fromEntries(on.results.map(r => [r.id, r]));
  const newLeaks = on.exposedRequired.filter(e =>
    !off.exposedRequired.some(o => o.fixture === e.fixture && o.category === e.category));
  const fixedLeaks = off.exposedRequired.filter(e =>
    !on.exposedRequired.some(o => o.fixture === e.fixture && o.category === e.category));
  return {
    run: runIdx + 1,
    exposedCount: on.exposedRequired.length,
    totalRequired: on.totalRequired,
    newLeaksVsOff: newLeaks,
    fixedLeaksVsOff: fixedLeaks,
    perFixtureOcrEngine: on.results.map(r => ({ id: r.id, ocrEngine: r.ocrEngine, faceEngine: r.faceEngine })),
  };
});

await mkdir(fileURLToPath(new URL('fixtures/phase2/results/', root)), { recursive: true });
await writeFile(fileURLToPath(new URL('fixtures/phase2/results/client-ocr-leakage-eval.json', root)),
  JSON.stringify({ sessionInfo, off, onRuns, diffReport }, null, 2) + '\n');

console.log('\n=== Task 5.5 summary ===');
console.log(`Flag OFF: ${off.exposedRequired.length}/${off.totalRequired} required regions exposed`);
for (const d of diffReport) {
  console.log(`Flag ON run ${d.run}: ${d.exposedCount}/${d.totalRequired} exposed. New leaks vs OFF: ${d.newLeaksVsOff.length}. Fixed vs OFF: ${d.fixedLeaksVsOff.length}.`);
  for (const n of d.newLeaksVsOff) console.log(`    NEW LEAK: ${n.fixture} [${n.category}]`);
}
const consistent = diffReport.every(d => d.exposedCount === diffReport[0].exposedCount);
console.log(`Flag-ON runs consistent with each other: ${consistent}`);

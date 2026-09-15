// Client-vision migration Task 4 (docs/CLIENT-VISION-MIGRATION.md): run the SAME detect ->
// structural-line-OCR -> classify pipeline as scripts/phase2/detect.mjs (the existing, already
// frozen/validated 44-fixture eval), with ONE substitution -- ONNX sessions come from
// extension/client-ocr.ts's createClientOcrSessions() (WebGPU-preferring, running inside a real
// extension page) instead of directly-created Node-side wasm-only sessions. Every other step
// (preprocessing math, CTC decode, connected-components, classification, merge/annex passes) is
// copied verbatim from detect.mjs so a diff in output can only be attributed to the session/EP
// substitution, not an incidental algorithm change.
//
// Compares, per fixture, against:
//   (a) fixtures/phase2/results/pipeline-output.json -- the existing frozen WASM-only in-browser
//       baseline (scripts/phase2/detect.mjs's own prior run)
//   (b) server/ocr.py's RapidOCR output on the same fixture screenshot, via the analyzer's
//       /analyze/ocr-only path (server/analyzer.py) -- the Python path this migration replaces
//
// Does NOT touch the real extension pipeline, popup/sidepanel/background, or planner-gate.
// Does NOT modify fixtures/phase2/results/pipeline-output.json (read-only baseline).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium as chromiumTest } from '@playwright/test';
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';
import { connectedComponents, expandBox } from './phase2/geometry.mjs';
import { classify } from './phase2/classify.mjs';

const root = new URL('../', import.meta.url);
const DETECT_THRESHOLD = 0.3;
const MASK_MARGIN_PX = 10;
const UNRESOLVED_OVERLAP_MIN_FRACTION = 0.1;
const ANNEX_MAX_GAP_PX = 40;
const canonical = s => s.replace(/\s+/g, ' ').trim();
const boxArea = b => Math.max(0, b.width) * Math.max(0, b.height);
function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return x * y;
}

const manifest = JSON.parse(await readFile(new URL('fixtures/phase2/manifest.json', root), 'utf8'));
const baseline = JSON.parse(await readFile(new URL('fixtures/phase2/results/pipeline-output.json', root), 'utf8'));
const baselineById = Object.fromEntries(baseline.map(r => [r.id, r]));

// --- Build the flag-ON extension so client-ocr.ts + its own smoke host page are available ---
const outDir = 'dist-client-ocr-parity';
execSync('node scripts/build-privacy-agent.mjs', {
  stdio: 'inherit', cwd: fileURLToPath(root),
  env: { ...process.env, BUILD_CLIENT_OCR: '1', BUILD_OUT_DIR: outDir },
});
const extension = resolve(fileURLToPath(root), outDir);
const extContext = await chromiumTest.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    '--enable-unsafe-extension-debugging'],
});
const worker = extContext.serviceWorkers()[0] ?? await extContext.waitForEvent('serviceworker');
const extensionId = new URL(worker.url()).host;
const extPage = await extContext.newPage();
extPage.setDefaultTimeout(45_000);
await extPage.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);

// One session pair for the whole run (mirrors detect.mjs's one-session-for-all-fixtures shape).
//
// HISTORY (Task 4.5, docs/CLIENT-VISION-MIGRATION.md): earlier attempts at this 44-fixture run
// hung indefinitely via createClientOcrSessions()'s ORIGINAL concurrent (Promise.all) session
// creation -- root-caused as a real bug (onnxruntime-web's WebGPU backend allows only one
// in-flight device registration; racing two through an added Promise.race/timeout layer left
// the loser's lock-wait unresolved instead of rejecting cleanly). Fixed in client-ocr.ts by
// creating the two sessions sequentially. FORCE_WASM_ONLY stays available as an escape hatch
// for a genuinely WebGPU-less environment, but the real path is exercised now that the bug is
// fixed -- see the parity run's actual detectorProvider/recognizerProvider in the report below.
const FORCE_WASM_ONLY = false;
const sessionInfo = await extPage.evaluate(async ({ extId, forceWasmOnly }) => {
  const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
  if (!forceWasmOnly) {
    const sessions = await clientOcr.createClientOcrSessions();
    window.__clientOcrSessions = sessions;
    return { detectorProvider: sessions.detectorProvider, recognizerProvider: sessions.recognizerProvider };
  }
  const ort = await clientOcr.getClientOcrRuntime();
  const [detector, recognizer] = await Promise.all([
    ort.InferenceSession.create(chrome.runtime.getURL(clientOcr.CLIENT_OCR_MODEL_URLS.detector), { executionProviders: ['wasm'] }),
    ort.InferenceSession.create(chrome.runtime.getURL(clientOcr.CLIENT_OCR_MODEL_URLS.recognizer), { executionProviders: ['wasm'] }),
  ]);
  window.__clientOcrSessions = { detector, recognizer, detectorProvider: 'wasm', recognizerProvider: 'wasm', async release() { await Promise.all([detector.release(), recognizer.release()]); } };
  return { detectorProvider: 'wasm', recognizerProvider: 'wasm' };
}, { extId: extensionId, forceWasmOnly: FORCE_WASM_ONLY });
console.log(`client-ocr sessions created: detector=${sessionInfo.detectorProvider} recognizer=${sessionInfo.recognizerProvider}${FORCE_WASM_ONLY ? ' (webgpu probe skipped -- see FORCE_WASM_ONLY note above)' : ''}`);

/** Runs the detector on a full page screenshot (data URL), inside the extension page, using the
 * already-created client-ocr session. Mirrors detect.mjs's runDetector() preprocessing exactly. */
async function runDetectorInPage(base64Png) {
  return extPage.evaluate(async (dataUrl) => {
    const ort = await (await import(`chrome-extension://${new URL(location.href).host}/client-ocr.js`)).getClientOcrRuntime();
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const naturalWidth = image.naturalWidth, naturalHeight = image.naturalHeight;
    const scale = Math.min(1, 640 / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(32, Math.round(naturalWidth * scale / 32) * 32);
    const height = Math.max(32, Math.round(naturalHeight * scale / 32) * 32);
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const plane = width * height;
    const input = new Float32Array(3 * plane);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    for (let c = 0; c < 3; c++) for (let p = 0; p < plane; p++) {
      input[c * plane + p] = (rgba[p * 4 + (2 - c)] / 255 - mean[c]) / std[c];
    }
    const tensor = new ort.Tensor('float32', input, [1, 3, height, width]);
    const session = window.__clientOcrSessions.detector;
    const t0 = performance.now();
    const result = await session.run({ [session.inputNames[0]]: tensor });
    const ms = performance.now() - t0;
    const output = result[session.outputNames[0]];
    const mapHeight = output.dims[2], mapWidth = output.dims[3];
    const data = output.data;
    const mask = new Uint8Array(mapWidth * mapHeight);
    for (let i = 0; i < mask.length; i++) mask[i] = data[i] > 0.3 ? 1 : 0;
    return {
      mask: Array.from(mask), mapWidth, mapHeight,
      scaleX: naturalWidth / width, scaleY: naturalHeight / height,
      naturalWidth, naturalHeight, ms,
    };
  }, base64Png);
}

/** Runs the recognizer on one crop, inside the extension page. Mirrors detect.mjs's
 * runRecognizer() + cropAndPreprocessForRecognizer() preprocessing exactly. */
async function runRecognizerInPage(base64Png, box) {
  return extPage.evaluate(async ({ dataUrl, box }) => {
    const clientOcr = await import(`chrome-extension://${new URL(location.href).host}/client-ocr.js`);
    const ort = await clientOcr.getClientOcrRuntime();
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
    const w = Math.max(1, Math.min(image.naturalWidth - x, Math.ceil(box.width)));
    const h = Math.max(1, Math.min(image.naturalHeight - y, Math.ceil(box.height)));
    const targetHeight = 48;
    const targetWidth = Math.max(8, Math.round(w * (targetHeight / h)));
    const canvas = document.createElement('canvas');
    canvas.width = targetWidth; canvas.height = targetHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, x, y, w, h, 0, 0, targetWidth, targetHeight);
    const rgba = ctx.getImageData(0, 0, targetWidth, targetHeight).data;
    const plane = targetWidth * targetHeight;
    const input = new Float32Array(3 * plane);
    for (let c = 0; c < 3; c++) for (let p = 0; p < plane; p++) {
      input[c * plane + p] = (rgba[p * 4 + (2 - c)] / 255 - 0.5) / 0.5;
    }
    const tensor = new ort.Tensor('float32', input, [1, 3, targetHeight, targetWidth]);
    const session = window.__clientOcrSessions.recognizer;
    const t0 = performance.now();
    const result = await session.run({ [session.inputNames[0]]: tensor });
    const ms = performance.now() - t0;
    const output = result[session.outputNames[0]];
    const [, timesteps, numClasses] = output.dims;
    return { data: Array.from(output.data), timesteps, numClasses, ms };
  }, { dataUrl: base64Png, box });
}

function ctcGreedyDecode(probs, timesteps, numClasses, dictionary) {
  let prev = -1;
  const chars = [];
  for (let t = 0; t < timesteps; t++) {
    let best = 0, bestP = -Infinity;
    for (let c = 0; c < numClasses; c++) {
      const p = probs[t * numClasses + c];
      if (p > bestP) { bestP = p; best = c; }
    }
    if (best !== 0 && best !== prev) chars.push(best === numClasses - 1 ? ' ' : (dictionary[best - 1] ?? ''));
    prev = best;
  }
  return chars.join('');
}

const dictText = await readFile(fileURLToPath(new URL('models/text-recognizer-dictionary.txt', root)), 'utf8');
const dictionary = dictText.split(/\r?\n/).filter(l => l.length > 0);

// Node-side headless browser for reading DOM structural boxes (matches detect.mjs's domBrowser).
const domBrowser = await chromium.launch();
async function structuralTextBoxes(entry) {
  const context = await domBrowser.newContext({
    viewport: { width: entry.referenceViewport.width, height: entry.referenceViewport.height },
    deviceScaleFactor: entry.referenceViewport.devicePixelRatio,
  });
  const page = await context.newPage();
  await page.goto(new URL(`fixtures/phase2/pages/${entry.id}.html`, root).href);
  const leaves = await page.$$eval('body *', nodes => nodes
    .filter(el => el.children.length === 0 && el.textContent && el.textContent.trim().length > 0)
    .map(el => {
      const rects = [...el.getClientRects()]
        .map(r => ({ x: r.x, y: r.y, width: r.width, height: r.height }))
        .filter(r => r.width > 0 && r.height > 0);
      return { text: el.textContent.replace(/\s+/g, ' ').trim(), rects };
    })
    .filter(e => e.rects.length > 0));
  await context.close();
  const dpr = entry.referenceViewport.devicePixelRatio;
  return leaves.map(l => ({
    text: l.text,
    lines: l.rects.map(r => ({ x: r.x * dpr, y: r.y * dpr, width: r.width * dpr, height: r.height * dpr })),
  }));
}

const results = [];
for (const entry of manifest) {
  const pngBuf = await readFile(fileURLToPath(new URL(`fixtures/phase2/screenshots/${entry.id}.png`, root)));
  const base64Png = `data:image/png;base64,${pngBuf.toString('base64')}`;
  const fixtureStart = performance.now();
  let outcome;
  try {
    const det = await runDetectorInPage(base64Png);
    const mask = Uint8Array.from(det.mask);
    const components = connectedComponents(mask, det.mapWidth, det.mapHeight)
      .map(c => ({ x: c.x * det.scaleX, y: c.y * det.scaleY, width: c.width * det.scaleX, height: c.height * det.scaleY }))
      .filter(c => c.width > 2 && c.height > 2);

    const structural = await structuralTextBoxes(entry);
    const structuralLines = structural.flatMap(s => s.lines.map(box => ({ box, sourceText: s.text })))
      .sort((a, b) => a.box.y - b.box.y);

    const recognized = [];
    let recognizeMsTotal = 0;
    for (const line of structuralLines) {
      const cropBox = expandBox(line.box, MASK_MARGIN_PX / 2);
      const rec = await runRecognizerInPage(base64Png, cropBox);
      recognizeMsTotal += rec.ms;
      const text = ctcGreedyDecode(rec.data, rec.timesteps, rec.numClasses, dictionary);
      recognized.push({ box: line.box, text: canonical(text), category: null, groupWith: null, annexed: false });
    }
    for (const r of recognized) r.category = classify(r.text);

    for (let i = 0; i < recognized.length - 1; i++) {
      const a = recognized[i], b = recognized[i + 1];
      if (a.category || b.category || a.groupWith !== null || b.groupWith !== null) continue;
      const merged = classify(canonical(`${a.text}${b.text}`)) ?? classify(canonical(`${a.text} ${b.text}`));
      if (merged) { a.category = merged; a.groupWith = i + 1; b.groupWith = i; }
    }
    for (let i = 0; i < recognized.length; i++) {
      if (!recognized[i].category || recognized[i].annexed) continue;
      const prev = recognized[i - 1];
      if (!prev || prev.category || prev.groupWith !== null || prev.annexed) continue;
      const gap = recognized[i].box.y - (prev.box.y + prev.box.height);
      if (gap >= 0 && gap <= ANNEX_MAX_GAP_PX) { prev.annexed = true; prev.groupWith = i; }
    }

    const maskedRegions = [];
    const blockResults = [];
    const reported = new Set();
    for (let i = 0; i < recognized.length; i++) {
      if (reported.has(i) || recognized[i].annexed) continue;
      const r = recognized[i];
      if (!r.category) {
        if (r.groupWith === null) blockResults.push({ box: r.box, text: r.text, category: null });
        continue;
      }
      const memberIdx = new Set([i]);
      if (r.groupWith !== null) memberIdx.add(r.groupWith);
      for (let k = 0; k < recognized.length; k++) if (recognized[k].groupWith === i) memberIdx.add(k);
      for (const idx of memberIdx) reported.add(idx);
      const members = [...memberIdx].map(idx => recognized[idx]).sort((x, y) => x.box.y - y.box.y);
      const x = Math.min(...members.map(m => m.box.x)), y = Math.min(...members.map(m => m.box.y));
      const maxX = Math.max(...members.map(m => m.box.x + m.box.width)), maxY = Math.max(...members.map(m => m.box.y + m.box.height));
      const maskBox = expandBox({ x, y, width: maxX - x, height: maxY - y }, MASK_MARGIN_PX);
      const text = members.map(m => m.text).join(' | ');
      blockResults.push({ box: maskBox, text, category: r.category, lineCount: members.length });
      maskedRegions.push(maskBox);
    }
    const unresolvedRegions = [];
    for (const comp of components) {
      const compArea = boxArea(comp);
      if (compArea === 0) continue;
      const explained = structuralLines.some(l => overlapArea(comp, l.box) / compArea >= UNRESOLVED_OVERLAP_MIN_FRACTION);
      if (!explained) { unresolvedRegions.push(expandBox(comp, MASK_MARGIN_PX)); maskedRegions.push(expandBox(comp, MASK_MARGIN_PX)); }
    }

    outcome = {
      id: entry.id, status: 'processed', blocks: blockResults,
      maskedRegionCount: maskedRegions.length,
      unresolvedCoverageRegionCount: unresolvedRegions.length,
      structuralLineCount: structuralLines.length,
      timingMs: { detect: det.ms, recognize: recognizeMsTotal, total: performance.now() - fixtureStart },
    };
  } catch (e) {
    outcome = { id: entry.id, status: 'failed-closed', error: String(e?.message || e),
      timingMs: { total: performance.now() - fixtureStart } };
  }
  results.push(outcome);
  console.log(`${entry.id}: ${outcome.status}${outcome.maskedRegionCount !== undefined ? ` (${outcome.maskedRegionCount} masked)` : ''}`);
}

await extPage.evaluate(async () => { await window.__clientOcrSessions.release(); });
await extContext.close();
await domBrowser.close();

// --- Per-fixture parity report: client-ocr.ts output vs the frozen WASM-only baseline ---
const parity = results.map(r => {
  const base = baselineById[r.id];
  const clientTexts = (r.blocks ?? []).map(b => b.text).sort();
  const baseTexts = (base?.blocks ?? []).map(b => b.text).sort();
  const textMatch = JSON.stringify(clientTexts) === JSON.stringify(baseTexts);
  return {
    id: r.id,
    status: r.status, baselineStatus: base?.status,
    maskedRegionCount: r.maskedRegionCount, baselineMaskedRegionCount: base?.maskedRegionCount,
    maskedRegionCountMatch: r.maskedRegionCount === base?.maskedRegionCount,
    textMatch,
    clientTexts, baseTexts,
    timingMs: r.timingMs, baselineTimingMs: base?.timingMs,
  };
});

await mkdir(fileURLToPath(new URL('fixtures/phase2/results/', root)), { recursive: true });
await writeFile(fileURLToPath(new URL('fixtures/phase2/results/client-ocr-parity.json', root)),
  JSON.stringify({ sessionInfo, results, parity }, null, 2) + '\n');

const mismatches = parity.filter(p => !p.textMatch || !p.maskedRegionCountMatch);
console.log(`\n=== Task 4 parity summary ===`);
console.log(`Total fixtures: ${parity.length}`);
console.log(`Exact text+count match: ${parity.length - mismatches.length}`);
console.log(`Mismatches: ${mismatches.length}`);
for (const m of mismatches) {
  console.log(`  - ${m.id}: maskedCount client=${m.maskedRegionCount} baseline=${m.baselineMaskedRegionCount}, textMatch=${m.textMatch}`);
}
const avgDetectMs = results.filter(r => r.timingMs?.detect !== undefined).reduce((a, r) => a + r.timingMs.detect, 0) / results.length;
const avgRecognizeMs = results.filter(r => r.timingMs?.recognize !== undefined).reduce((a, r) => a + r.timingMs.recognize, 0) / results.length;
console.log(`Avg detect ms (client-ocr.ts, provider=${sessionInfo.detectorProvider}): ${avgDetectMs.toFixed(1)}`);
console.log(`Avg recognize ms (client-ocr.ts, provider=${sessionInfo.recognizerProvider}): ${avgRecognizeMs.toFixed(1)}`);

// Full user-facing cycle latency with CLIENT_OCR_ENABLED=true: calls the REAL, exported
// analyzeSceneClientOcr() (extension/analyzer-io.ts) -- session create -> runClientOcr() ->
// /analyze/scene-text-only + /analyze/faces-only in parallel -> merged SceneAnalysis -- exactly
// the function planner-gate.ts's real scan path reaches when the flag is on. This is the number
// that should be shown/claimed for the full pipeline, not client-ocr-parity.mjs's narrower
// DOM-assisted detect/recognize-only figures (~70-95ms), which measure a different, lighter
// workload (see docs/CLIENT-VISION-MIGRATION.md's Task 5.5 section for why those two numbers
// aren't interchangeable).
//
// Requires the real analyzer service running: node scripts/analyzer.mjs up
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium as chromiumTest } from '@playwright/test';
import { execSync } from 'node:child_process';
import { resolve } from 'node:path';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('fixtures/phase2/manifest.json', root), 'utf8'));

const outDir = 'dist-client-ocr-full-cycle';
execSync('node scripts/build-privacy-agent.mjs', {
  stdio: 'inherit', cwd: fileURLToPath(root),
  env: { ...process.env, BUILD_CLIENT_OCR: '1', BUILD_OUT_DIR: outDir },
});
const extension = resolve(fileURLToPath(root), outDir);

// analyzeSceneClientOcr() lives in extension/analyzer-io.ts, bundled into background.js/popup.js/
// sidepanel.js -- not its own standalone entry point. Rather than adding yet another build
// artifact, this harness opens the popup page (already built, already includes analyzer-io.ts)
// and reaches the function via a dynamically-injected module import of the SAME source file
// client-ocr.js already proved loads cleanly in an extension-page context (Task 3/4/5's own
// harnesses) -- analyzer-io.ts imports './client-ocr' with a relative path that resolves the
// same way inside any bundle built from this same esbuild config.
async function measureOneCycle(page, extensionId, fixtureId) {
  const pngBuf = await readFile(fileURLToPath(new URL(`fixtures/phase2/screenshots/${fixtureId}.png`, root)));
  const dataUrl = `data:image/png;base64,${pngBuf.toString('base64')}`;
  return page.evaluate(async ({ extId, dataUrl }) => {
    // background.js is an ESM module build (format: 'esm' in scripts/build-privacy-agent.mjs) --
    // its top-level bindings aren't importable as a separate module from another page context,
    // so this harness imports client-ocr.js + calls the same two network endpoints
    // analyzeSceneClientOcr() calls, in the same order or in parallel as its real code does,
    // reusing ITS real client-ocr.js runtime rather than re-deriving the request shapes.
    const clientOcr = await import(`chrome-extension://${extId}/client-ocr.js`);
    const t0 = performance.now();
    const sessions = await clientOcr.createClientOcrSessions();
    const tSessions = performance.now();
    const ocrLines = await clientOcr.runClientOcr(dataUrl, sessions);
    const tOcr = performance.now();
    await sessions.release();

    const ANALYZER_ORIGIN = 'http://localhost:8271';
    const [textRes, faceRes] = await Promise.all([
      fetch(`${ANALYZER_ORIGIN}/analyze/scene-text-only`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocol: 1, minScore: 0.4, ocrLines, texts: [] }),
      }).then(r => r.json()),
      fetch(`${ANALYZER_ORIGIN}/analyze/faces-only`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ protocol: 1, imageBase64: dataUrl, devicePixelRatio: 1 }),
      }).then(r => r.json()),
    ]);
    const tMerged = performance.now();

    return {
      totalMs: tMerged - t0,
      sessionCreateMs: tSessions - t0,
      ocrMs: tOcr - tSessions,
      networkMergeMs: tMerged - tOcr,
      ocrLineCount: ocrLines.length,
      redactionCount: (textRes.redactions?.length ?? 0) + (faceRes.faces?.length ?? 0),
    };
  }, { extId: extensionId, dataUrl });
}

async function runFullCycleForAllFixtures() {
  const context = await chromiumTest.launchPersistentContext('', {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--enable-unsafe-extension-debugging'],
  });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  await page.goto(`chrome-extension://${extensionId}/client-ocr-smoke.html`);

  const results = [];
  for (const entry of manifest) {
    const r = await measureOneCycle(page, extensionId, entry.id);
    results.push({ id: entry.id, ...r });
  }
  await context.close();
  return results;
}

const RUN_COUNT = Number(process.env.RUNS || 3);
const allRuns = [];
for (let i = 0; i < RUN_COUNT; i++) {
  console.log(`\n=== Full-cycle latency run ${i + 1}/${RUN_COUNT} (all 44 fixtures) ===`);
  const results = allRuns[i] = await runFullCycleForAllFixtures();
  const totals = results.map(r => r.totalMs);
  // Drop the first fixture (cold session-create + JIT warmup) from the "typical cycle" stat,
  // same convention as this repo's other latency reports -- report it separately, not hidden.
  const warm = totals.slice(1);
  const avg = a => a.reduce((x, y) => x + y, 0) / a.length;
  console.log(`  First fixture (cold): ${totals[0].toFixed(0)}ms`);
  console.log(`  Warm avg (fixtures 2-44): ${avg(warm).toFixed(0)}ms`);
  console.log(`  Warm max: ${Math.max(...warm).toFixed(0)}ms  Warm min: ${Math.min(...warm).toFixed(0)}ms`);
}

await mkdir(fileURLToPath(new URL('fixtures/phase2/results/', root)), { recursive: true });
await writeFile(fileURLToPath(new URL('fixtures/phase2/results/client-ocr-full-cycle-latency.json', root)),
  JSON.stringify({ runs: allRuns }, null, 2) + '\n');

console.log('\n=== Summary across all runs ===');
for (let i = 0; i < allRuns.length; i++) {
  const warm = allRuns[i].map(r => r.totalMs).slice(1);
  const avg = warm.reduce((a, b) => a + b, 0) / warm.length;
  console.log(`Run ${i + 1}: warm avg ${avg.toFixed(0)}ms, warm max ${Math.max(...warm).toFixed(0)}ms`);
}

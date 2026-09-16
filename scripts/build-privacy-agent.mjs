import './generate-contract.mjs';
import { build, context } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';
import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'; // createHash still used below for model integrity

// BUILD_OUT_DIR lets a build run into an isolated output directory instead of the shared
// dist/ -- e.g. while a demo server has dist/ loaded live and shouldn't be overwritten mid-use.
// Defaults to 'dist' so the plain `npm run build` behavior is unchanged.
const outDir = process.env.BUILD_OUT_DIR || 'dist';
// BUILD_PORT is substituted into the bundle via esbuild's `define` (a literal, build-time-only
// replacement -- see extension/config.ts and extension/global.d.ts) and into the manifest's
// CSP. Defaults to 8171 unconditionally, so every normal build/demo/production artifact has
// the port fixed exactly as before; only an isolated e2e run opts into a different one, and
// even then the value is baked into that specific build's files, never read at runtime.
const port = Number(process.env.BUILD_PORT || 8171);
// Device-local analyzer service (OCR/PII/secrets). Separate loopback port, same build-time
// substitution discipline. Default 8271; overridable for an isolated e2e run.
const analyzerPort = Number(process.env.BUILD_ANALYZER_PORT || 8271);
const pradanUrl = process.env.BUILD_PRADAN_URL || 'https://pradan.issdc.gov.in/';
// Test-only pacing: an artificial per-region delay in the local preview build so lifecycle
// races are deterministic in e2e. 0 everywhere except the isolated e2e build (dead-code
// eliminated when 0). See extension/global.d.ts.
const previewPaceMs = Number(process.env.BUILD_PREVIEW_PACE_MS || 0);
// Dev-only escape hatch: let planner inputs bypass the redaction chokepoint (planner-gate.ts).
// Hard-wired false unless BUILD_DEV=1 AND BUILD_ALLOW_UNREDACTED_PLANNER=1 -- a normal build
// (npm run build, the e2e build, any release) can never turn it on. Dead-code eliminated when
// false. planner-gate logs a loud red banner on every call when it is true.
const allowUnredactedPlanner =
  process.env.BUILD_DEV === '1' && process.env.BUILD_ALLOW_UNREDACTED_PLANNER === '1';
if (allowUnredactedPlanner) {
  console.warn('\n  ⚠  BUILD_ALLOW_UNREDACTED_PLANNER=1 — this build sends UNREDACTED planner input. DEV ONLY.\n');
}
// Client-vision migration (docs/CLIENT-VISION-MIGRATION.md): in-browser OCR (ONNX Runtime Web,
// WebGPU-preferring with WASM fallback), wired into the real pipeline (analyzer-io.ts's
// analyzeScene()) since Task 5. ON by default -- this is the version meant to be loaded via
// chrome://extensions for any demo or recording, so a judge inspecting network traffic actually
// sees OCR happen in-browser, not just reads a claim that it can. Set BUILD_CLIENT_OCR=0 to opt
// out (e.g. the isolated e2e regression suite, which does not need the extra ~25 MB bundle or
// WebGPU-session latency for its own fast, deterministic runs).
const clientOcrEnabled = process.env.BUILD_CLIENT_OCR !== '0';
if (!clientOcrEnabled) {
  console.warn('\n  ⚠  BUILD_CLIENT_OCR=0 — this build does NOT include in-browser OCR; the analyzer does OCR server-side instead.\n');
}

async function verified(path, sha256) {
  const data = await readFile(path).catch(() => {
    throw new Error(`Run npm run model:download before building (missing ${path}).`);
  });
  if (createHash('sha256').update(data).digest('hex') !== sha256) {
    throw new Error(`Model integrity check failed for ${path}.`);
  }
  return data;
}
await verified('models/text-detector.onnx', 'd2a7720d45a54257208b1e13e36a8479894cb74155a5efe29462512d42f49da9');
// Recognizer + dictionary: packaged for the Phase 2 local sanitized preview (extension/preview.ts,
// extension/recognize.ts) -- additive to Phase 1's detector-only gating, never part of the
// outbound payload. See models/README.md for provenance/license/preprocessing.
await verified('models/text-recognizer.onnx', '48fc40f24f6d2a207a2b1091d3437eb3cc3eb6b676dc3ef9c37384005483683b');
await verified('models/text-recognizer-dictionary.txt', '28b2362ad4ab2dc38769aa72feb535e3a9ddb3fd2a7585a05920e6393b1dc7f7');
await mkdir(`${outDir}/vendor`, { recursive: true });
await mkdir(`${outDir}/models`, { recursive: true });
await mkdir(`${outDir}/assets`, { recursive: true });
for (const file of ['popup.html', 'popup.css', 'sidepanel.html', 'sidepanel.css', 'options.html', 'options.css', 'report.html', 'report.css']) await copyFile(`extension/${file}`, `${outDir}/${file}`);
// Privacy report's synthetic fallback card (report.ts) -- used ONLY when a real screenshot
// could not be captured for a run, to still show a representative visual instead of nothing.
await copyFile('extension/assets/fallback-login-reference.png', `${outDir}/assets/fallback-login-reference.png`);

// Pinned unpacked-extension key: makes the extension ID a fixed, known constant across every
// load (rather than assigned fresh per unpacked install), so the standalone chat page (a
// plain webpage, no chrome.* APIs) can call chrome.runtime.connect(EXTENSION_ID, ...) via
// externally_connectable with no manual "paste the ID" step. Dev-only key, never committed
// (.dev-keys/, gitignored) -- generate with `node scripts/gen-dev-key.mjs`. The backend
// (server/chat.py GET /api/extension-id) reads the SAME key file and derives the SAME id, so
// this build step and the running server never disagree about which extension "Connect"
// should reach.
const DEV_KEY_PATH = '.dev-keys/extension-dev-key.pem';
let manifestKeyLine = '';
let extensionId = '';
try {
  const pem = await readFile(DEV_KEY_PATH, 'utf8');
  const pub = createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' });
  manifestKeyLine = pub.toString('base64');
  const hash = createHash('sha256').update(pub).digest();
  extensionId = [...hash.subarray(0, 16)].map(b => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 0xf))).join('');
} catch {
  console.warn(`\n  ⚠  ${DEV_KEY_PATH} not found — building WITHOUT a pinned extension key.\n` +
    '     The extension ID will be assigned fresh by Chrome on load, and the standalone\n' +
    '     chat window\'s "Connect to extension" will report "extension not found" until the\n' +
    '     key is generated (node scripts/gen-dev-key.mjs) and both sides are rebuilt/restarted.\n');
}
// The backend (server/chat.py GET /api/extension-id) serves this to the standalone page --
// write it next to the key so both stay in sync without duplicating the derivation in Python.
await writeFile('.dev-keys/extension-id.txt', extensionId);

const manifestTemplate = await readFile('extension/manifest.json', 'utf8');
const manifestOut = manifestTemplate
  .replaceAll('__PRIVACY_AGENT_PORT__', String(port))
  .replaceAll('__ANALYZER_PORT__', String(analyzerPort));
const manifestFinal = manifestKeyLine
  ? manifestOut.replace('__EXTENSION_PUBLIC_KEY__', manifestKeyLine)
  : manifestOut.replace(/\s*"key": "__EXTENSION_PUBLIC_KEY__",\n/, '\n'); // no key -> Chrome assigns an ID
await writeFile(`${outDir}/manifest.json`, manifestFinal);
for (const file of ['text-detector.onnx', 'text-recognizer.onnx', 'text-recognizer-dictionary.txt', 'LICENSE.apache-2.0', 'README.md']) {
  await copyFile(`models/${file}`, `${outDir}/models/${file}`);
}
for (const file of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
  await copyFile(`node_modules/onnxruntime-web/dist/${file}`, `${outDir}/vendor/${file}`);
}
// Client-vision migration Task 2: the WebGPU-capable ORT runtime is a SEPARATE, larger bundle
// (~25.7 MB wasm fallback vs ~14 MB for the existing wasm-only runtime -- see
// docs/CLIENT-VISION-MIGRATION.md's Task 2 report). Only copied when the flag is on, so a
// normal build's vendor/ size and file list are completely unchanged.
if (clientOcrEnabled) {
  for (const file of ['ort.webgpu.min.mjs', 'ort-wasm-simd-threaded.asyncify.mjs', 'ort-wasm-simd-threaded.asyncify.wasm']) {
    await copyFile(`node_modules/onnxruntime-web/dist/${file}`, `${outDir}/vendor/${file}`);
  }
}
const common = { bundle: true, target: 'chrome120', sourcemap: false, logLevel: 'info',
  define: {
    PRIVACY_AGENT_PORT: String(port), ANALYZER_PORT: String(analyzerPort),
    PRADAN_URL: JSON.stringify(pradanUrl),
    PREVIEW_PACE_MS: String(previewPaceMs), ALLOW_UNREDACTED_PLANNER: String(allowUnredactedPlanner),
    CLIENT_OCR_ENABLED: String(clientOcrEnabled),
  } };
const configs = [
  { ...common, entryPoints: ['extension/background.ts'], outfile: `${outDir}/background.js`, format: 'esm' },
  { ...common, entryPoints: ['extension/content.ts'], outfile: `${outDir}/content.js`, format: 'iife' },
  // Phase 1 "Scan page" content script (ported from src/content/content.js). Injected
  // on demand into the active tab; reads the DOM, never calls the network.
  { ...common, entryPoints: ['extension/pagescan.ts'], outfile: `${outDir}/pagescan.js`, format: 'iife' },
  // Protocol-3 multi-field autofill content script. Injected on demand; never calls the network.
  { ...common, entryPoints: ['extension/autofill-content.ts'], outfile: `${outDir}/autofill-content.js`, format: 'iife' },
  // On-page "sign-in form detected" banner. Injected on demand only after a structural,
  // local-only page.pageRoles scan finds a login form; never calls the network itself.
  { ...common, entryPoints: ['extension/page-banner.ts'], outfile: `${outDir}/page-banner.js`, format: 'iife' },
  { ...common, entryPoints: ['extension/popup.ts'], outfile: `${outDir}/popup.js`, format: 'esm', plugins: [{
    name: 'packaged-ort', setup(builder) {
      builder.onResolve({ filter: /^onnxruntime-web\/wasm$/ }, () => ({ path: './vendor/ort.wasm.min.mjs', external: true }));
    },
  }] },
  // Chat side panel (chrome.sidePanel). Talks to the background over the authenticated port;
  // never calls the network itself.
  { ...common, entryPoints: ['extension/sidepanel.ts'], outfile: `${outDir}/sidepanel.js`, format: 'esm' },
  { ...common, entryPoints: ['extension/options.ts'], outfile: `${outDir}/options.js`, format: 'esm' },
  // Privacy-proof report: a dedicated full-tab page opened on demand from the side panel.
  // Reads a PrivacyProof object handed off via chrome.storage.local; calls no network itself.
  { ...common, entryPoints: ['extension/report.ts'], outfile: `${outDir}/report.js`, format: 'esm' },
];
// Client-vision migration Task 2: client-ocr.ts's OWN isolated entry point, built ONLY when
// the flag is on. This is the sole thing that currently references client-ocr.ts -- no real
// pipeline entry point (background/popup/sidepanel/autofill-content) imports it. Existing
// purely so Task 3's smoke test has something loadable to run against; not linked from
// manifest.json, not reachable from any user action.
if (clientOcrEnabled) {
  configs.push({ ...common, entryPoints: ['extension/client-ocr.ts'], outfile: `${outDir}/client-ocr.js`, format: 'esm' });
  // A blank host page for Task 3's smoke test to navigate to, so the dynamic import of
  // client-ocr.js runs in an extension-page context (chrome.runtime.getURL works) without
  // sharing a page with any real UI (popup.html/sidepanel.html) and their own scripts.
  await writeFile(`${outDir}/client-ocr-smoke.html`, '<!doctype html><title>client-ocr smoke</title>');
}
for (const config of configs) {
  if (process.argv.includes('--watch')) { const ctx = await context(config); await ctx.watch(); }
  else await build(config);
}
console.log(`Built to ${outDir}/ (port ${port})`);

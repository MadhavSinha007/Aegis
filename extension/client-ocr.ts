/**
 * Client-vision migration (docs/CLIENT-VISION-MIGRATION.md): in-browser OCR.
 *
 * ONNX Runtime Web session factory (WebGPU-preferring, WASM fallback) for the PP-OCRv4
 * detector + recognizer, plus `runClientOcr()` -- the real detect->recognize pipeline run
 * against a full screenshot, pure vision (no DOM assistance), mirroring server/ocr.py's
 * run_ocr() shape exactly. Wired into the real pipeline (Task 5) via analyzer-io.ts's
 * `analyzeScene()`, which calls `runClientOcr()` then POSTs the recognised lines to
 * /analyze/scene-text-only for PII/secrets scanning, ONLY when CLIENT_OCR_ENABLED is on.
 *
 * Feature-gated by CLIENT_OCR_ENABLED (extension/global.d.ts), a build-time esbuild `define`
 * hard-wired `false` unless BUILD_CLIENT_OCR=1. When false, every function in this module
 * throws immediately without touching onnxruntime-web at all -- the intent is that even
 * though esbuild bundles this file's code into any entry point that imports it, the flag is
 * the belt-and-suspenders guarantee that NOTHING here can execute in a normal/e2e/release
 * build even if analyzer-io.ts's own flag check is somehow bypassed.
 *
 * Model files: reuses the EXACT existing vendored ONNX files, no retraining/reconversion --
 *   models/text-detector.onnx      (PP-OCRv4 detector,  SHA256-pinned in scripts/download-model.mjs)
 *   models/text-recognizer.onnx    (PP-OCRv4 recognizer, SHA256-pinned, same file the popup's
 *                                   existing local-preview recognizer already loads)
 *   models/text-recognizer-dictionary.txt (already vendored, already used by recognize.ts)
 * These are the SAME model bytes server/ocr.py's RapidOCR wraps (see the migration doc's
 * summary table) -- confirmed by matching SHA256 during Task 1's documentation pass, and
 * confirmed to produce parity output on the frozen fixture set during Task 4 (44/44 exact
 * match) and Task 4.5's re-validation with real WebGPU (44/44, 0% fallback, 3 stable runs).
 */
import { ctcGreedyDecode, loadDictionary } from './ctc-decode';

/** Which ONNX Runtime Web execution providers a session should try, in order. WebGPU first
 *  (the PS's explicit requirement); onnxruntime-web's own EP fallback handles a WebGPU-less
 *  browser/session by moving to the next entry, so 'wasm' is always present as the safety net
 *  -- this is not a manual browser-capability check, it's ORT's built-in EP list semantics. */
export const CLIENT_OCR_EXECUTION_PROVIDERS = ['webgpu', 'wasm'] as const;

export const CLIENT_OCR_MODEL_URLS = {
  detector: 'models/text-detector.onnx',
  recognizer: 'models/text-recognizer.onnx',
  dictionary: 'models/text-recognizer-dictionary.txt',
} as const;

export class ClientOcrDisabledError extends Error {
  constructor() {
    super('CLIENT_OCR_ENABLED is false for this build -- the client-side OCR scaffold is inert. ' +
      'Rebuild with BUILD_CLIENT_OCR=1 to include it (see docs/CLIENT-VISION-MIGRATION.md).');
    this.name = 'ClientOcrDisabledError';
  }
}

/** Lazily imports onnxruntime-web's webgpu build ONLY when the flag is on and this function is
 *  actually called -- so a flag-off build never even resolves the module, on top of the
 *  build-time dead-code elimination from esbuild's `define`. Two independent guarantees, not
 *  one: the `define` removes the code from the bundle at build time; this runtime check is a
 *  second guard for any build config that doesn't tree-shake as aggressively. */
async function loadOrt() {
  if (typeof CLIENT_OCR_ENABLED === 'undefined' || !CLIENT_OCR_ENABLED) throw new ClientOcrDisabledError();
  const ort = await import('onnxruntime-web/webgpu');
  // Same wasmPaths convention as the existing vision.ts / recognize.ts (packaged vendor/ dir,
  // never fetched from a CDN -- the extension CSP has no allowance for one anyway).
  ort.env.wasm.wasmPaths = chrome.runtime.getURL('vendor/');
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.logLevel = 'error';
  return ort;
}

export interface ClientOcrSessionPair {
  detector: import('onnxruntime-web').InferenceSession;
  recognizer: import('onnxruntime-web').InferenceSession;
  /** Which EP each session actually ended up running on -- 'webgpu' or 'wasm'. ONNX Runtime
   *  Web does not expose this directly on the session, so it is inferred from which
   *  createSession call succeeded first in the EP list ORT was given (see createSession()). */
  detectorProvider: 'webgpu' | 'wasm';
  recognizerProvider: 'webgpu' | 'wasm';
  release(): Promise<void>;
}

/** Exposes the same already-loaded onnxruntime-web/webgpu module instance createClientOcrSessions
 *  uses internally, so a caller (Task 3's isolated smoke test) can construct input Tensors of the
 *  exact same runtime without a second bare-specifier import (which does not resolve outside a
 *  bundled entry point). Throws ClientOcrDisabledError if the flag is off, same as everything else
 *  in this module. */
export async function getClientOcrRuntime() {
  return loadOrt();
}

/** Create ONE detector + ONE recognizer session, each honoring the WebGPU-with-WASM-fallback
 *  preference. Does not run any inference. Throws ClientOcrDisabledError if the flag is off.
 *  This is the ONLY function Task 3's isolated smoke test calls. */
export async function createClientOcrSessions(): Promise<ClientOcrSessionPair> {
  const ort = await loadOrt();

  // ROOT CAUSE (Task 4.5, docs/CLIENT-VISION-MIGRATION.md): onnxruntime-web's WebGPU backend
  // (ort-wasm-simd-threaded.asyncify.mjs's webgpuRegisterDevice) allows only ONE in-flight
  // WebGPU device registration at a time -- a second concurrent InferenceSession.create(...,
  // {executionProviders:['webgpu']}) call rejects fast and cleanly ("another WebGPU EP
  // inference session is being created", ~1s) when awaited directly. But wrapping each create
  // in its own `Promise.race([create, timeout])` and then `Promise.all`-ing the two races
  // together (this function's PRIOR implementation) reproducibly hung indefinitely instead --
  // isolated via 40+ controlled trials across 5 repro scripts, 100% reproducible on this one
  // exact shape and 100% clean on every other shape tried (sequential creates: 12/12 clean;
  // concurrent creates awaited directly, no race wrapper: 6/6 clean and 8/8 clean under a
  // wasm-only control; the race+Promise.all combination: 6/6 hung). This is a real
  // synchronization bug in how this function called the API (subtly different microtask
  // scheduling around the two concurrent registration attempts leaves the loser's internal
  // lock-wait unresolved), not an environment fluke or an ONNX Runtime Web limitation -- so it
  // is fixed here by not creating the two WebGPU sessions concurrently at all, rather than
  // masked with a timeout. Detector, then recognizer, each with its own clean try/wasm-fallback
  // (which the bare rejection path already handles correctly and quickly, per the repro above).
  async function createSession(url: string): Promise<{ session: import('onnxruntime-web').InferenceSession; provider: 'webgpu' | 'wasm' }> {
    try {
      const session = await ort.InferenceSession.create(chrome.runtime.getURL(url), { executionProviders: ['webgpu'] });
      return { session, provider: 'webgpu' };
    } catch {
      const session = await ort.InferenceSession.create(chrome.runtime.getURL(url), { executionProviders: ['wasm'] });
      return { session, provider: 'wasm' };
    }
  }

  const det = await createSession(CLIENT_OCR_MODEL_URLS.detector);
  const rec = await createSession(CLIENT_OCR_MODEL_URLS.recognizer);

  return {
    detector: det.session,
    recognizer: rec.session,
    detectorProvider: det.provider,
    recognizerProvider: rec.provider,
    async release() {
      await Promise.all([det.session.release(), rec.session.release()]);
    },
  };
}

/**
 * Task 5: the real detect->recognize pipeline, run against a full screenshot -- pure vision,
 * NO DOM assistance (unlike scripts/phase2/detect.mjs's eval-harness technique, which primarily
 * reads DOM structural boxes; that harness exists for the frozen fixture eval, not production).
 * This mirrors server/ocr.py's run_ocr() shape exactly: whole-image detector -> connected
 * components -> per-component recognizer crop -> CTC decode. Ported from
 * scripts/phase2/geometry.mjs's connectedComponents/expandBox (pure, dependency-free, copied
 * verbatim so behavior matches the already-validated Task 4 parity run) plus recognize.ts's
 * existing ctcGreedyDecode/loadDictionary (already used by the production preview feature).
 */

interface Box { x: number; y: number; width: number; height: number }

function connectedComponents(mask: Uint8Array, width: number, height: number): Box[] {
  const visited = new Uint8Array(width * height);
  const components: Box[] = [];
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    let minX = width, minY = height, maxX = -1, maxY = -1;
    stack.push(start);
    visited[start] = 1;
    while (stack.length) {
      const idx = stack.pop()!;
      const x = idx % width, y = (idx / width) | 0;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const nIdx = ny * width + nx;
        if (mask[nIdx] && !visited[nIdx]) { visited[nIdx] = 1; stack.push(nIdx); }
      }
    }
    components.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 });
  }
  return components;
}

function expandBox(box: Box, margin: number): Box {
  return { x: box.x - margin, y: box.y - margin, width: box.width + margin * 2, height: box.height + margin * 2 };
}

// Task 5.5 (docs/CLIENT-VISION-MIGRATION.md): these MUST match server/analyzer.py's actual
// running RapidOCR config (.venv-analyzer/Lib/site-packages/rapidocr_onnxruntime's shipped
// config.yaml), not models/README.md's Phase-1-era preprocessing description -- that doc was
// written for vision.ts's original coarse "is there text at all" presence gate (never meant to
// produce accurate boxes for downstream OCR) and was never checked against RapidOCR's real
// config before this file reused it for real box-extraction. Confirmed via a real end-to-end
// leakage-parity regression: the wrong values here fragmented/dropped whole email lines that
// the server-side path (same .onnx weights, RapidOCR's real config) detected as one clean box.
const DETECT_THRESHOLD = 0.3;       // RapidOCR config: thresh: 0.3 (matches)
const BOX_SCORE_THRESHOLD = 0.5;    // RapidOCR config: box_thresh: 0.5 (was MISSING here entirely)
const DETECT_MEAN = [0.5, 0.5, 0.5];  // RapidOCR config: mean [0.5,0.5,0.5] (was WRONG: ImageNet mean)
const DETECT_STD = [0.5, 0.5, 0.5];   // RapidOCR config: std [0.5,0.5,0.5] (was WRONG: ImageNet std)
const LIMIT_SIDE_LEN = 736;         // RapidOCR config: limit_side_len: 736, limit_type: min
                                     // (was WRONG: max side 640, downscale-only -- upscales small
                                     // screenshots instead of running them at native/lower res)
// DB postprocessing's "unclip" step (server/analyzer.py's real path, via pyclipper) expands each
// detected box outward proportional to its own area/perimeter (unclip_ratio: 1.6 in the real
// config) -- this is NOT a flat pixel margin. A flat margin (this file's prior MASK_MARGIN_PX
// approach) under-expands a long thin line (an email address) relative to the DB algorithm's
// perimeter-aware offset, which is the concrete mechanism that let the server-side box stay
// contiguous while the client-side one fragmented. Approximated here (axis-aligned boxes only,
// no full polygon offset via pyclipper) as: offset = area * unclipRatio / perimeter, applied to
// all four sides -- the same formula DBPostProcess.unclip() uses, just without a rotated polygon.
const UNCLIP_RATIO = 1.6;

/** DBPostProcess.unclip()'s offset formula, applied uniformly to all 4 sides of an axis-aligned
 *  box (a rotated-polygon offset needs pyclipper; this fixture set has no rotated text, same
 *  simplification scripts/phase2/geometry.mjs's own header already documents for its rotation
 *  handling -- axis-aligned is adequate here too). area/perimeter grows the offset for a bigger
 *  box and shrinks it for a smaller one, unlike a flat margin. */
function unclipBox(box: Box): Box {
  const area = box.width * box.height;
  const perimeter = 2 * (box.width + box.height);
  if (perimeter === 0) return box;
  const offset = (area * UNCLIP_RATIO) / perimeter;
  return expandBox(box, offset);
}

/** DBPostProcess.box_score_fast(): the mean detector probability over the box's pixels (in
 *  MAP space, before scaling to source pixels) -- boxes below `BOX_SCORE_THRESHOLD` are
 *  low-confidence contours (often thin, noise-driven slivers along block borders) that RapidOCR
 *  itself discards; this file previously had no equivalent filter at all. */
function boxMeanScore(probs: Float32Array, mapWidth: number, mapHeight: number, box: Box): number {
  const x0 = Math.max(0, Math.floor(box.x)), y0 = Math.max(0, Math.floor(box.y));
  const x1 = Math.min(mapWidth, Math.ceil(box.x + box.width));
  const y1 = Math.min(mapHeight, Math.ceil(box.y + box.height));
  if (x1 <= x0 || y1 <= y0) return 0;
  let sum = 0, count = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    sum += probs[y * mapWidth + x]; count++;
  }
  return count > 0 ? sum / count : 0;
}

export interface ClientOcrLine { text: string; box: [number, number, number, number] }

/** Decodes a PNG data URL into an OffscreenCanvas 2D context -- works in a service worker
 *  (no `document`/`Image` there) as well as a normal extension page, since planner-gate.ts's
 *  caller may run in either context. */
async function decodeToCanvas(dataUrl: string): Promise<{ ctx: OffscreenCanvasRenderingContext2D; width: number; height: number }> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('No 2D context available for client OCR');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return { ctx, width: canvas.width, height: canvas.height };
}

/** Runs the client-side detector on a full screenshot, then the recognizer on each detected
 *  connected component, returning canonicalized (text, box) lines in SOURCE pixel space --
 *  the same shape server/ocr.py's run_ocr() returns. Throws ClientOcrDisabledError if the flag
 *  is off. Does not call the network; pure in-page/in-worker inference. */
export async function runClientOcr(
  screenshotDataUrl: string,
  sessions: ClientOcrSessionPair,
): Promise<ClientOcrLine[]> {
  if (typeof CLIENT_OCR_ENABLED === 'undefined' || !CLIENT_OCR_ENABLED) throw new ClientOcrDisabledError();
  const ort = await getClientOcrRuntime();
  const { ctx, width: naturalWidth, height: naturalHeight } = await decodeToCanvas(screenshotDataUrl);

  // --- Detector pass: preprocessing matched to RapidOCR's ACTUAL running config (see the
  // constants' own comments above for why this differs from models/README.md and this file's
  // pre-Task-5.5 preprocessing). limit_type='min': scale so the SHORTER side is >= 736 (upscale
  // small screenshots, never just downscale large ones), then round both dims to a multiple of 32.
  const shorterSide = Math.min(naturalWidth, naturalHeight);
  const scale = shorterSide < LIMIT_SIDE_LEN ? LIMIT_SIDE_LEN / shorterSide : 1;
  const detWidth = Math.max(32, Math.round(naturalWidth * scale / 32) * 32);
  const detHeight = Math.max(32, Math.round(naturalHeight * scale / 32) * 32);
  const detCanvas = new OffscreenCanvas(detWidth, detHeight);
  const detCtx = detCanvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
  detCtx.drawImage(ctx.canvas as unknown as CanvasImageSource, 0, 0, detWidth, detHeight);
  const detRgba = detCtx.getImageData(0, 0, detWidth, detHeight).data;
  const detPlane = detWidth * detHeight;
  const detInput = new Float32Array(3 * detPlane);
  for (let c = 0; c < 3; c++) for (let p = 0; p < detPlane; p++) {
    detInput[c * detPlane + p] = (detRgba[p * 4 + (2 - c)] / 255 - DETECT_MEAN[c]) / DETECT_STD[c];
  }
  const detTensor = new ort.Tensor('float32', detInput, [1, 3, detHeight, detWidth]);
  const detResult = await sessions.detector.run({ [sessions.detector.inputNames[0]]: detTensor });
  const detOutput = detResult[sessions.detector.outputNames[0]];
  const mapHeight = detOutput.dims[2] as number, mapWidth = detOutput.dims[3] as number;
  const probs = detOutput.data as Float32Array;
  const mask = new Uint8Array(mapWidth * mapHeight);
  for (let i = 0; i < mask.length; i++) mask[i] = probs[i] > DETECT_THRESHOLD ? 1 : 0;

  // Box-score filter (map space) BEFORE unclip -- matches DBPostProcess's order: score the raw
  // contour, discard low-confidence ones, THEN unclip the survivors. Unclip also happens in map
  // space (proportional to the box's OWN dimensions at that scale) before converting to source
  // pixels, matching boxes_from_bitmap()'s own order (unclip, then scale to dest_width/height).
  const scaleX = naturalWidth / detWidth, scaleY = naturalHeight / detHeight;
  const components = connectedComponents(mask, mapWidth, mapHeight)
    .filter(c => c.width > 1 && c.height > 1)
    .filter(c => boxMeanScore(probs, mapWidth, mapHeight, c) >= BOX_SCORE_THRESHOLD)
    .map(c => unclipBox(c))
    .map(c => ({ x: c.x * scaleX, y: c.y * scaleY, width: c.width * scaleX, height: c.height * scaleY }));

  // --- Recognizer pass: one crop per detected component. ---
  const dictionary = await loadDictionary();
  const lines: ClientOcrLine[] = [];
  for (const box of components) {
    const x = Math.max(0, Math.floor(box.x)), y = Math.max(0, Math.floor(box.y));
    const w = Math.max(1, Math.min(naturalWidth - x, Math.ceil(box.width)));
    const h = Math.max(1, Math.min(naturalHeight - y, Math.ceil(box.height)));
    const targetHeight = 48;
    const targetWidth = Math.max(8, Math.round(w * (targetHeight / h)));
    const cropCanvas = new OffscreenCanvas(targetWidth, targetHeight);
    const cropCtx = cropCanvas.getContext('2d') as OffscreenCanvasRenderingContext2D;
    cropCtx.drawImage(ctx.canvas as unknown as CanvasImageSource, x, y, w, h, 0, 0, targetWidth, targetHeight);
    const rgba = cropCtx.getImageData(0, 0, targetWidth, targetHeight).data;
    const plane = targetWidth * targetHeight;
    const input = new Float32Array(3 * plane);
    for (let c = 0; c < 3; c++) for (let p = 0; p < plane; p++) {
      input[c * plane + p] = (rgba[p * 4 + (2 - c)] / 255 - 0.5) / 0.5;
    }
    const tensor = new ort.Tensor('float32', input, [1, 3, targetHeight, targetWidth]);
    const result = await sessions.recognizer.run({ [sessions.recognizer.inputNames[0]]: tensor });
    const output = result[sessions.recognizer.outputNames[0]];
    const [, timesteps, numClasses] = output.dims as [number, number, number];
    const decoded = ctcGreedyDecode(output.data as Float32Array, timesteps, numClasses, dictionary);
    const text = decoded.text.replace(/\s+/g, ' ').trim();
    if (text) lines.push({ text, box: [box.x, box.y, box.width, box.height] });
  }
  return lines;
}

// Pure CTC greedy decode + dictionary loading -- extracted from recognize.ts so it can be
// imported WITHOUT dragging in recognize.ts's top-level `import * as ort from
// 'onnxruntime-web/wasm'` side effect (ort.env.wasm.* assignments run on import). client-ocr.ts
// needs exactly this decode logic but must not unconditionally bundle the wasm-only ORT runtime
// into whatever entry point imports it (background.ts, via analyzer-io.ts) when
// CLIENT_OCR_ENABLED is off. No chrome.* / ort dependency here at all -- a direct TS port of
// scripts/phase2/ctc.mjs's decode contract, run against the pinned PP-OCRv4 recognizer confirmed
// in models/README.md.
export interface RecognizeResult { text: string; meanConfidence: number }

let dictionary: string[] | undefined;

/** Loads the recognizer's dictionary via chrome.runtime.getURL -- the ONE thing here that
 *  needs an extension context, but not onnxruntime-web itself. */
export async function loadDictionary(): Promise<string[]> {
  if (dictionary) return dictionary;
  const text = await (await fetch(chrome.runtime.getURL('models/text-recognizer-dictionary.txt'))).text();
  dictionary = text.split(/\r?\n/).filter(line => line.length > 0);
  return dictionary;
}

/** CTC greedy decode: class 0 = blank, classes 1..N = dictionary in order, class N+1 = the
 * trailing space class PaddleOCR appends (matches models/README.md's confirmed I/O). */
export function ctcGreedyDecode(probs: Float32Array, timesteps: number, numClasses: number, dict: string[]): RecognizeResult {
  let prev = -1;
  const chars: string[] = [];
  const confidences: number[] = [];
  for (let t = 0; t < timesteps; t++) {
    let best = 0, bestP = -Infinity;
    for (let c = 0; c < numClasses; c++) {
      const p = probs[t * numClasses + c];
      if (p > bestP) { bestP = p; best = c; }
    }
    if (best !== 0 && best !== prev) {
      chars.push(best === numClasses - 1 ? ' ' : (dict[best - 1] ?? ''));
      confidences.push(bestP);
    }
    prev = best;
  }
  const text = chars.join('');
  const meanConfidence = confidences.length ? confidences.reduce((a, b) => a + b, 0) / confidences.length : 0;
  return { text, meanConfidence };
}

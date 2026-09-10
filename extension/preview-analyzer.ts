// D2: build the local sanitized preview from the device-local analyzer (/analyze/scene:
// OCR + Presidio PII + secret shapes) instead of the 3-regex classify.ts + in-popup OCR.
// Still local-only, still never sent anywhere -- this only draws a masked image for display.
// When the analyzer service isn't running this returns { outcome: 'unavailable' } and the
// caller falls back to buildLocalPreview().
import { analyzeScene } from './analyzer-io';
import { redactImage, type Rect } from './redact-canvas';
import type { TextRegion } from './preview';

export interface AnalyzerPreviewResult {
  outcome: 'redacted' | 'unavailable' | 'error';
  redactedDataUrl: string | null;
  maskedRegionCount: number;
  /** Of the masked regions, how many were detected faces (own category, not merged). */
  faceRegionCount: number;
  faceDetection: 'ok' | 'unavailable';
  piiTypes: string[];
  secretTypes: string[];
  ocrEngine: string | null;
  timingMs: number;
}

export async function buildAnalyzerPreview(
  screenshotDataUrl: string,
  regions: TextRegion[],
  devicePixelRatio: number,
  signal?: AbortSignal,
): Promise<AnalyzerPreviewResult> {
  const start = performance.now();
  const nil = (outcome: 'unavailable' | 'error'): AnalyzerPreviewResult => ({
    outcome, redactedDataUrl: null, maskedRegionCount: 0, faceRegionCount: 0, faceDetection: 'ok',
    piiTypes: [], secretTypes: [], ocrEngine: null, timingMs: performance.now() - start,
  });

  // A hung/absent analyzer must never stall the preview: cap this call at 10s, on top of the
  // caller's supersede signal.
  const timeoutAc = new AbortController();
  const timer = setTimeout(() => timeoutAc.abort(), 10_000);
  const merged = signal ? AbortSignal.any([signal, timeoutAc.signal]) : timeoutAc.signal;
  const scene = await analyzeScene(screenshotDataUrl, regions.map(r => r.text), devicePixelRatio, merged)
    .finally(() => clearTimeout(timer));
  if (!scene) return nil('unavailable');
  if (signal?.aborted) return nil('error');

  const pii = new Set<string>();
  const secrets = new Set<string>();
  const rects: Rect[] = [];

  // OCR-side hits: server boxes are in the screenshot's own (device) pixels == canvas pixels.
  for (const [x, y, w, h] of scene.redactions) rects.push({ x, y, width: w, height: h });
  for (const line of scene.lines) { line.pii.forEach(t => pii.add(t)); line.secrets.forEach(t => secrets.add(t)); }

  // DOM-text hits: the finding's index points at regions[index]; its boxes are CSS px.
  for (const f of scene.textFindings) {
    f.pii.forEach(t => pii.add(t));
    f.secrets.forEach(t => secrets.add(t));
    const region = regions[f.index];
    if (!region) continue;
    for (const b of region.boxes) {
      rects.push({ x: b.x * devicePixelRatio, y: b.y * devicePixelRatio, width: b.width * devicePixelRatio, height: b.height * devicePixelRatio });
    }
  }

  let redactedDataUrl: string;
  try {
    redactedDataUrl = await redactImage(screenshotDataUrl, rects);
  } catch {
    return nil('error');
  }

  return {
    outcome: 'redacted',
    redactedDataUrl,
    maskedRegionCount: rects.length,
    faceRegionCount: scene.faces.length,
    faceDetection: scene.faceDetection,
    piiTypes: [...pii].sort(),
    secretTypes: [...secrets].sort(),
    ocrEngine: scene.ocrEngine,
    timingMs: performance.now() - start,
  };
}

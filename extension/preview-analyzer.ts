// D2: build the local sanitized preview from the device-local analyzer (/analyze/scene:
// OCR + Presidio PII + secret shapes) instead of the 3-regex classify.ts + in-popup OCR.
// Still local-only, still never sent anywhere -- this only draws a masked image for display.
// When the analyzer service isn't running this returns { outcome: 'unavailable' } and the
// caller falls back to buildLocalPreview().
import { analyzeScene } from './analyzer-io';
import type { TextRegion } from './preview';

const MASK_MARGIN_PX = 10;

export interface AnalyzerPreviewResult {
  outcome: 'redacted' | 'unavailable' | 'error';
  redactedDataUrl: string | null;
  maskedRegionCount: number;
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
    outcome, redactedDataUrl: null, maskedRegionCount: 0, piiTypes: [], secretTypes: [],
    ocrEngine: null, timingMs: performance.now() - start,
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

  const image = new Image();
  image.src = screenshotDataUrl;
  try {
    await image.decode();
  } catch {
    return nil('error');
  }
  if (!image.naturalWidth || !image.naturalHeight) return nil('error');

  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return nil('error');
  ctx.drawImage(image, 0, 0);

  const pii = new Set<string>();
  const secrets = new Set<string>();
  const mask = (x: number, y: number, w: number, h: number) => {
    ctx.fillRect(x - MASK_MARGIN_PX, y - MASK_MARGIN_PX, w + MASK_MARGIN_PX * 2, h + MASK_MARGIN_PX * 2);
  };
  ctx.fillStyle = '#000000';
  let masked = 0;

  // OCR-side hits: server boxes are in the screenshot's own (device) pixels == canvas pixels.
  for (const [x, y, w, h] of scene.redactions) { mask(x, y, w, h); masked++; }
  for (const line of scene.lines) { line.pii.forEach(t => pii.add(t)); line.secrets.forEach(t => secrets.add(t)); }

  // DOM-text hits: the finding's index points at regions[index]; its boxes are CSS px.
  for (const f of scene.textFindings) {
    f.pii.forEach(t => pii.add(t));
    f.secrets.forEach(t => secrets.add(t));
    const region = regions[f.index];
    if (!region) continue;
    for (const b of region.boxes) {
      mask(b.x * devicePixelRatio, b.y * devicePixelRatio, b.width * devicePixelRatio, b.height * devicePixelRatio);
      masked++;
    }
  }

  return {
    outcome: 'redacted',
    redactedDataUrl: canvas.toDataURL('image/png'),
    maskedRegionCount: masked,
    piiTypes: [...pii].sort(),
    secretTypes: [...secrets].sort(),
    ocrEngine: scene.ocrEngine,
    timingMs: performance.now() - start,
  };
}

// Client for the device-local analyzer service (server/analyzer.py, loopback :ANALYZER_PORT).
// It is NOT the planner boundary: this call carries a screenshot and page text to a
// same-machine process whose only job is local perception for redaction. Best-effort --
// every failure (service down, non-200, bad shape) resolves to null and the caller proceeds
// without an analysis rather than blocking the scan.
import { ANALYZER_ORIGIN } from './config';

export interface SceneLineFinding {
  box: [number, number, number, number];
  pii: string[];
  secrets: string[];
  redact: boolean;
}
export interface SceneTextFinding {
  index: number;
  pii: string[];
  secrets: string[];
}
export interface SceneAnalysis {
  ocrEngine: string | null;
  lines: SceneLineFinding[];
  textFindings: SceneTextFinding[];
  redactions: [number, number, number, number][];
}

const MAX_TEXTS = 2000;
const MAX_TEXT_LEN = 4000;

/** POST /analyze/scene. `screenshotDataUrl` must be a `data:image/png;base64,` URL (the
 *  captureVisibleTab output). `texts` are DOM text runs. Returns null on any problem. */
export async function analyzeScene(
  screenshotDataUrl: string | undefined,
  texts: string[],
  devicePixelRatio: number,
  signal?: AbortSignal,
): Promise<SceneAnalysis | null> {
  const body: Record<string, unknown> = {
    protocol: 1,
    devicePixelRatio: Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1,
    minScore: 0.4,
    texts: texts.slice(0, MAX_TEXTS).map(t => String(t).slice(0, MAX_TEXT_LEN)),
  };
  if (screenshotDataUrl?.startsWith('data:image/png;base64,')) body.imageBase64 = screenshotDataUrl;
  if (body.imageBase64 === undefined && (body.texts as string[]).length === 0) return null;

  try {
    const res = await fetch(`${ANALYZER_ORIGIN}/analyze/scene`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json?.protocol !== 1 || !Array.isArray(json.lines) || !Array.isArray(json.redactions)) return null;
    return {
      ocrEngine: typeof json.ocrEngine === 'string' ? json.ocrEngine : null,
      lines: json.lines,
      textFindings: Array.isArray(json.textFindings) ? json.textFindings : [],
      redactions: json.redactions,
    };
  } catch {
    return null;
  }
}

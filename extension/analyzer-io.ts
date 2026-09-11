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
export interface SceneFaceFinding {
  box: [number, number, number, number];
  score: number;
}
export interface SceneAnalysis {
  ocrEngine: string | null;
  faceEngine: string | null;
  lines: SceneLineFinding[];
  textFindings: SceneTextFinding[];
  /** Detected face regions -- their own labelled category. Boxes are also in `redactions`. */
  faces: SceneFaceFinding[];
  /** 'unavailable' => the FACE detector specifically failed; OCR/PII still returned. */
  faceDetection: 'ok' | 'unavailable';
  redactions: [number, number, number, number][];
}

const MAX_TEXTS = 2000;
const MAX_TEXT_LEN = 4000;
const MAX_FIELD_VALUE_LEN = 512;

export interface FieldValueEvidence {
  entityType: string | null;
  score: number;
  checksumPassed: boolean;
}

/** POST /analyze/field-value -- Signal 2 of layered field sensitivity. Classifies ONE
 *  candidate value by content (Presidio + India recognisers), never by label. Returns null
 *  on any failure so the caller can fall back to Signal 1 alone. The value is sent to the
 *  device-local analyzer only (loopback), never to the planner. */
export async function analyzeFieldValue(
  value: string,
  signal?: AbortSignal,
): Promise<FieldValueEvidence | null> {
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  try {
    const res = await fetch(`${ANALYZER_ORIGIN}/analyze/field-value`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 1, value: trimmed.slice(0, MAX_FIELD_VALUE_LEN) }),
      signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json?.protocol !== 1) return null;
    return {
      entityType: typeof json.entityType === 'string' ? json.entityType : null,
      score: typeof json.score === 'number' ? json.score : 0,
      checksumPassed: json.checksumPassed === true,
    };
  } catch {
    return null;
  }
}

/** POST /analyze/scene. `screenshotDataUrl` must be a `data:image/png;base64,` URL (the
 *  captureVisibleTab output). `texts` are DOM text runs. Returns null on any problem. */
/** Scan one free-text string (a chat instruction) for PII / secret shapes via the device-local
 *  analyzer. Returns:
 *    'clean'        -- nothing sensitive; safe to forward as task context
 *    'has-sensitive'-- a redactable entity or secret shape was found; DO NOT forward it
 *    'unavailable'  -- analyzer down / unreachable; caller should be conservative (drop it)
 *  Never sends the text anywhere but loopback :ANALYZER_PORT. */
export async function scanInstructionText(text: string, signal?: AbortSignal): Promise<'clean' | 'has-sensitive' | 'unavailable'> {
  const t = String(text).trim().slice(0, 400);
  if (!t) return 'clean';
  try {
    const res = await fetch(`${ANALYZER_ORIGIN}/analyze/scene`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ protocol: 1, minScore: 0.4, texts: [t] }),
      signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return 'unavailable';
    const json = await res.json();
    if (json?.protocol !== 1 || !Array.isArray(json.textFindings)) return 'unavailable';
    const f = json.textFindings[0];
    const hit = !!f && ((Array.isArray(f.pii) && f.pii.length > 0) || (Array.isArray(f.secrets) && f.secrets.length > 0));
    return hit ? 'has-sensitive' : 'clean';
  } catch {
    return 'unavailable';
  }
}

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
      faceEngine: typeof json.faceEngine === 'string' ? json.faceEngine : null,
      lines: json.lines,
      textFindings: Array.isArray(json.textFindings) ? json.textFindings : [],
      faces: Array.isArray(json.faces) ? json.faces : [],
      faceDetection: json.faceDetection === 'unavailable' ? 'unavailable' : 'ok',
      redactions: json.redactions,
    };
  } catch {
    return null;
  }
}

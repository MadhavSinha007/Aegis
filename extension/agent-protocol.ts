/**
 * TypeScript port of the Aegis Phase 1 wire protocol (originally src/lib/protocol.js).
 *
 * It is kept as its own module — separate from protocol.ts, which is the sanitized
 * outbound planner contract — because the two boundaries are different: this one is
 * the *in-process* message envelope between popup, background and the page-scan
 * content script; nothing here ever crosses the network.
 *
 * Rules carried over unchanged:
 *   1. the page-scan content script never calls fetch();
 *   2. background is the only actor that may call fetch(), and only via protocol.ts's
 *      buildPayload() allowlist;
 *   3. every scan message is an Envelope so it can be logged, replayed and diffed.
 */

export const PROTOCOL_VERSION = 1 as const;

export const OP = {
  // background -> page-scan content script
  PAGE_SNAPSHOT: 'page.snapshot',
  PAGE_OVERLAY_SHOW: 'page.overlay.show',
  PAGE_OVERLAY_HIDE: 'page.overlay.hide',
  PAGE_PING: 'page.ping',
  // popup -> background
  AGENT_SCAN: 'agent.scan',
  AGENT_OVERLAY_TOGGLE: 'agent.overlayToggle',
} as const;
export type Op = (typeof OP)[keyof typeof OP];

export const ERR = {
  NO_TAB: 'no_active_tab',
  RESTRICTED_PAGE: 'restricted_page',
  INJECT_FAILED: 'inject_failed',
  CONTENT_TIMEOUT: 'content_timeout',
  CAPTURE_FAILED: 'capture_failed',
} as const;
export type ErrCode = (typeof ERR)[keyof typeof ERR];

export const SENSITIVITY = { NONE: 'none', LOW: 'low', HIGH: 'high', CRITICAL: 'critical' } as const;
export type SensitivityLevel = (typeof SENSITIVITY)[keyof typeof SENSITIVITY];

export type Rect = { x: number; y: number; w: number; h: number };

export interface Envelope<P = unknown> {
  v: typeof PROTOCOL_VERSION;
  id: string;
  kind: 'REQ' | 'RES';
  op: Op | string;
  payload?: P;
  error?: { code: string; detail: string };
  ts: number;
}

let seq = 0;

export function envelope<P>(op: Op | string, payload: P = {} as P, kind: 'REQ' | 'RES' = 'REQ'): Envelope<P> {
  return {
    v: PROTOCOL_VERSION,
    id: `${Date.now().toString(36)}-${(seq++).toString(36)}`,
    kind,
    op,
    payload,
    ts: Date.now(),
  };
}

export function ok<P>(req: Envelope, payload: P = {} as P): Envelope<P> {
  return { v: PROTOCOL_VERSION, id: req.id, kind: 'RES', op: req.op, payload, ts: Date.now() };
}

export function fail(req: Envelope | undefined, code: string, detail = ''): Envelope {
  return {
    v: PROTOCOL_VERSION,
    id: req?.id ?? 'unknown',
    kind: 'RES',
    op: req?.op ?? 'unknown',
    error: { code, detail },
    ts: Date.now(),
  };
}

// ---------------------------------------------------------------- PageSnapshot

export interface ElementRecord {
  id: number;
  tag: string;
  role: string;
  type: string | null;
  name: string;
  rect: Rect;
  interactive: true;
  /** True only for real data-entry controls (<input> non-button, <textarea>, <select>,
   *  [contenteditable], ARIA textbox/combobox/spinbutton). Field sensitivity is computed
   *  ONLY for these; links / buttons / carousel controls / nav icons are `false` and never
   *  count toward "sensitive fields". */
  isDataEntry: boolean;
  valueLen: number;
  domHints: {
    autocomplete: string | null;
    inputmode: string | null;
    nameAttr: string | null;
    hasPlaceholder: boolean;
    required: boolean;
    readOnly: boolean;
  };
  sensitivity: { level: SensitivityLevel; reasons: string[] };
  /** True when this field's HIGH is only the fail-safe floor (kind unresolved, no evidence).
   *  UI shows "unscored" -- a retry/confirm state, NOT an evidence-backed HIGH. */
  unscored: boolean;
  inShadow: boolean;
}

export interface OpaqueRegion {
  kind: 'img' | 'canvas' | 'video' | 'svg' | 'iframe' | 'embed' | 'object';
  rect: Rect;
  area: number;
  alt: string | null;
  sameOrigin: boolean;
}

export interface TextRun {
  text: string;
  rect: Rect;
  elementId: number | null;
  editable: boolean;
  lineOf: number;
}

export interface PageSnapshot {
  url: string;
  origin: string;
  title: string;
  capturedAt: number;
  viewport: { w: number; h: number; dpr: number; scrollX: number; scrollY: number; docH: number };
  elements: ElementRecord[];
  opaqueRegions: OpaqueRegion[];
  textRuns: TextRun[];
  stats: {
    elements: number;
    /** How many of `elements` are real data-entry controls. sensitiveHigh + sensitiveLow
     *  can never exceed this. On a content page with no form inputs this is 0. */
    dataEntryFields: number;
    opaqueRegions: number;
    opaquePixels: number;
    viewportPixels: number;
    textRuns: number;
    textChars: number;
    sensitiveHigh: number;
    /** Of `sensitiveHigh`, how many are the CRITICAL tier (Aadhaar/PAN/passport/bank/card/
     *  OTP/password) -- confirm every time, no per-site memory. */
    sensitiveCritical: number;
    sensitiveLow: number;
    crossOriginFrames: number;
  };
  timings: Record<string, number>;
}

export interface CaptureStats {
  width: number;
  height: number;
  srcWidth: number;
  srcHeight: number;
  bytes: number;
  ms: number;
}

export interface ServerVerdict {
  protocol: 1;
  pixelBudgetPct: number;
  withinBudget: boolean;
  pixelPassRegions: number;
  sensitiveFields: number;
  note: string;
}

export interface ScanResult {
  snapshot: PageSnapshot;
  capture: CaptureStats | null;
  captureError: string | null;
  timings: { inject: number; snapshot: number; capture: number; total: number };
  /** The counts-only summary posted to the server (shown in the popup for transparency). */
  summary: {
    protocol: 1; elements: number; opaqueRegions: number; sensitiveHigh: number;
    sensitiveLow: number; textRuns: number; crossOriginFrames: number;
    opaquePixels: number; viewportPixels: number;
  };
  verdict: ServerVerdict | null;
  verdictError: string | null;
  /** Best-effort output of the device-local analyzer (OCR + PII + secrets + FACES -> redaction
   *  rects). null when the analyzer service is not running. Feeds redaction, not the planner. */
  analysis: {
    ocrEngine: string | null;
    faceEngine: string | null;
    piiTypes: string[];
    secretTypes: string[];
    redactionCount: number;
    textFindingCount: number;
    /** How many redaction rects came from detected face regions -- its own category,
     *  never merged into the PII/secret counts. */
    faceRegionCount: number;
    /** 'unavailable' => face detection specifically failed; PII/OCR redaction still ran. */
    faceDetection: 'ok' | 'unavailable';
  } | null;
}

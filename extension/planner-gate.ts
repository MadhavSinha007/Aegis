/**
 * THE planner input chokepoint.
 *
 * Every payload that reaches any planner -- the local Qwen VLM today, an MCP agent later --
 * MUST be produced by `toPlannerInput()`. It:
 *   1. runs the device-local analyzer (/analyze/scene) over the screenshot + DOM text,
 *   2. FAILS CLOSED on any analyzer problem (down / timeout / empty / malformed): it throws
 *      `PlannerBlocked` and there is NO code path that returns raw content instead,
 *   3. burns every redaction rectangle into the screenshot before it is usable,
 *   4. emits a validated `SanitizedContext` (contract Schema A) built ONLY from enums, counts,
 *      and opaque refs -- never a label, value, URL, or selector.
 *
 * Unredacted planner input is possible ONLY behind `ALLOW_UNREDACTED_PLANNER`, an esbuild
 * build-time constant hard-wired to `false` in every non-dev build (scripts/build-privacy-agent.mjs).
 * When it is on, this module logs a loud banner on every call.
 */
import { analyzeScene, type SceneAnalysis } from './analyzer-io';
import { redactImage, type Rect } from './redact-canvas';
import {
  assertSanitizedContext, CONTRACT_VERSION,
  type SanitizedContext, type SanitizedField, type FieldKind, type Sensitivity, type ResolutionSource, type ActionType,
} from './contract';

export type PlannerBlockReason =
  | 'analyzer-unreachable' | 'analyzer-timeout' | 'analyzer-empty' | 'analyzer-malformed' | 'redaction-failed';

export class PlannerBlocked extends Error {
  constructor(public reason: PlannerBlockReason, detail = '') {
    super(`planner blocked (${reason})${detail ? `: ${detail}` : ''}`);
    this.name = 'PlannerBlocked';
  }
}

/** One resolved field on the page, as the caller's own scan produced it. Content-free already:
 *  the caller must pass kinds/sensitivity/refs, NOT labels or values. */
export interface GateField {
  ref: string;
  kind: FieldKind;
  sensitivity: Sensitivity;
  hasLocalValue: boolean;
  confidence: number;
  resolutionSource: ResolutionSource;
  /** CSS-px boxes for this field, used only to place redaction masks. Never forwarded. */
  boxes: Rect[];
  /** Why this sensitivity was chosen -- {signal, level, why} per contributing signal. Shown
   *  in the audit panel ONLY; never part of the SanitizedContext on the wire. */
  contributors?: Array<{ signal: string; level: string; why: string }>;
}

export interface GateInput {
  pageId: string;
  originClass: SanitizedContext['origin_class'];
  constraints: ActionType[];
  fields: GateField[];
  screenshotDataUrl: string;
  /** DOM text runs -- consumed by the analyzer for redaction, never placed in the context. */
  domText: string[];
  devicePixelRatio: number;
  signal?: AbortSignal;
}

export interface PlannerInput {
  /** Contract Schema A. Safe to hand to a planner. */
  context: SanitizedContext;
  /** The screenshot with every analyzer redaction rectangle painted opaque. */
  redactedScreenshotDataUrl: string;
  /** For the "view planner input" audit panel. */
  audit: {
    redactionCount: number;
    piiTypes: string[];
    secretTypes: string[];
    ocrEngine: string | null;
    analyzerMs: number;
    /** Per-field sensitivity reasoning: which signal(s) contributed and why. Panel only. */
    fieldReasoning: Array<{ ref: string; kind: FieldKind; sensitivity: Sensitivity; contributors: Array<{ signal: string; level: string; why: string }> }>;
  };
}

const ANALYZER_TIMEOUT_MS = 8000;

declare const ALLOW_UNREDACTED_PLANNER: boolean;

/** Non-empty <=> the analyzer actually returned perception we can act on. An all-empty result
 *  is treated as a failure (fail closed), because "nothing found" is indistinguishable from a
 *  broken analyzer and we will not forward pixels/text on a maybe. */
function sceneHasSignal(scene: SceneAnalysis): boolean {
  return scene.lines.length > 0 || scene.textFindings.length > 0 || scene.redactions.length > 0;
}

function collectRects(scene: SceneAnalysis, fields: GateField[], dpr: number): Rect[] {
  const rects: Rect[] = [];
  // OCR boxes: already in device px == screenshot px.
  for (const [x, y, w, h] of scene.redactions) rects.push({ x, y, width: w, height: h });
  // DOM-text hits point at a field index in the order we sent them; mask that field's boxes.
  for (const f of scene.textFindings) {
    const field = fields[f.index];
    if (!field) continue;
    for (const b of field.boxes) {
      rects.push({ x: b.x * dpr, y: b.y * dpr, width: b.width * dpr, height: b.height * dpr });
    }
  }
  return rects;
}

function toSanitizedField(f: GateField): SanitizedField {
  return {
    ref: f.ref,
    kind: f.kind,
    sensitivity: f.sensitivity,
    has_local_value: f.hasLocalValue,
    confidence: Math.max(0, Math.min(1, f.confidence)),
    resolution_source: f.resolutionSource,
  };
}

/**
 * Produce the ONLY thing any planner may receive. Throws `PlannerBlocked` on any analyzer
 * failure -- the caller must then NOT invoke the planner and must surface the block.
 */
export async function toPlannerInput(input: GateInput): Promise<PlannerInput> {
  if (typeof ALLOW_UNREDACTED_PLANNER !== 'undefined' && ALLOW_UNREDACTED_PLANNER) {
    // eslint-disable-next-line no-console
    console.warn(
      '%c⚠ ALLOW_UNREDACTED_PLANNER is ON — dev-only. Planner inputs bypass the redaction chokepoint. Never ship this build.',
      'background:#a32d2d;color:#fff;padding:2px 6px;border-radius:3px',
    );
  }

  const start = performance.now();
  const timeoutAc = new AbortController();
  const timer = setTimeout(() => timeoutAc.abort(), ANALYZER_TIMEOUT_MS);
  const merged = input.signal ? AbortSignal.any([input.signal, timeoutAc.signal]) : timeoutAc.signal;

  let scene: SceneAnalysis | null;
  try {
    scene = await analyzeScene(input.screenshotDataUrl, input.domText, input.devicePixelRatio, merged);
  } catch {
    scene = null;
  } finally {
    clearTimeout(timer);
  }

  // analyzeScene() already collapses every fetch/parse problem to null; the timeout signal is
  // the one thing we can distinguish for a clearer UI reason.
  if (!scene) throw new PlannerBlocked(timeoutAc.signal.aborted ? 'analyzer-timeout' : 'analyzer-unreachable');
  if (!Array.isArray(scene.lines) || !Array.isArray(scene.redactions) || !Array.isArray(scene.textFindings)) {
    throw new PlannerBlocked('analyzer-malformed');
  }
  if (!sceneHasSignal(scene)) throw new PlannerBlocked('analyzer-empty');

  const rects = collectRects(scene, input.fields, input.devicePixelRatio);
  let redactedScreenshotDataUrl: string;
  try {
    redactedScreenshotDataUrl = await redactImage(input.screenshotDataUrl, rects);
  } catch (e) {
    throw new PlannerBlocked('redaction-failed', e instanceof Error ? e.message : '');
  }

  const pii = new Set<string>();
  const secrets = new Set<string>();
  for (const l of scene.lines) { l.pii.forEach(t => pii.add(t)); l.secrets.forEach(t => secrets.add(t)); }
  for (const f of scene.textFindings) { f.pii.forEach(t => pii.add(t)); f.secrets.forEach(t => secrets.add(t)); }

  const context: SanitizedContext = {
    schema_version: CONTRACT_VERSION,
    page_id: input.pageId,
    origin_class: input.originClass,
    fields: input.fields.map(toSanitizedField),
    constraints: [...new Set(input.constraints)],
  };
  // Defence in depth: the object we just built must itself pass the contract validator before
  // it can leave this function. A shape bug here becomes a loud throw, not a silent leak.
  assertSanitizedContext(context);

  return {
    context,
    redactedScreenshotDataUrl,
    audit: {
      redactionCount: rects.length,
      piiTypes: [...pii].sort(),
      secretTypes: [...secrets].sort(),
      ocrEngine: scene.ocrEngine,
      analyzerMs: Math.round(performance.now() - start),
      fieldReasoning: input.fields
        .filter(f => f.contributors && f.contributors.length)
        .map(f => ({ ref: f.ref, kind: f.kind, sensitivity: f.sensitivity, contributors: f.contributors! })),
    },
  };
}

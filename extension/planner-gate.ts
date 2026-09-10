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
import {
  scoreNecessity, decideDisclosure,
  type NecessitySignals, type SensitivityLevel as DPSensitivity,
} from './disclosure-policy';

export type PlannerBlockReason =
  | 'analyzer-unreachable' | 'analyzer-timeout' | 'analyzer-empty' | 'analyzer-malformed' | 'redaction-failed'
  | 'classification-incomplete';

/** The task the planner is being asked to perform -- drives the necessity axis. */
export type TaskGoal = 'fill-shipping-address' | 'fill-personal-fields' | 'unknown';

/** Which resolved kinds each task goal actually needs. Everything else is low necessity. */
const KINDS_FOR_GOAL: Record<TaskGoal, Set<FieldKind>> = {
  'fill-shipping-address': new Set<FieldKind>(['street_address', 'address_line2', 'city', 'region', 'postal_code', 'country', 'full_name', 'given_name', 'family_name']),
  'fill-personal-fields': new Set<FieldKind>(['given_name', 'family_name', 'full_name', 'email', 'phone', 'street_address', 'address_line2', 'city', 'region', 'postal_code', 'country', 'organization']),
  unknown: new Set<FieldKind>(),
};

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
  /** True when `sensitivity` HIGH is only the fail-safe floor (kind unresolved, no evidence),
   *  from the classifier. Rides through decideDisclosure -> the payload unchanged. */
  unscored: boolean;
  /** CSS-px boxes for this field, used only to place redaction masks. Never forwarded. */
  boxes: Rect[];
  /** Necessity inputs (deterministic, rule-based). The field's kind-vs-goal relevance is
   *  derived from `kind` + the GateInput's `taskGoal`, so only the structural flags are here. */
  inTargetForm: boolean;
  inViewport: boolean;
  /** Why this sensitivity was chosen -- {signal, level, why} per contributing signal. Shown
   *  in the audit panel ONLY; never part of the SanitizedContext on the wire. */
  contributors?: Array<{ signal: string; level: string; why: string }>;
}

export interface GateInput {
  pageId: string;
  originClass: SanitizedContext['origin_class'];
  constraints: ActionType[];
  fields: GateField[];
  /** The task the planner will be asked to perform -- drives the necessity axis. */
  taskGoal: TaskGoal;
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
    /** Of `redactionCount`, how many came from detected FACE regions -- shown as its own
     *  labelled line ("1 face region redacted"), never merged into the PII text count. */
    faceRegionCount: number;
    /** 'unavailable' => YuNet specifically failed; PII/OCR redaction still applied. */
    faceDetection: 'ok' | 'unavailable';
    piiTypes: string[];
    secretTypes: string[];
    ocrEngine: string | null;
    faceEngine: string | null;
    analyzerMs: number;
    /** Per-field disclosure reasoning: BOTH scores (sensitivity + necessity) and the
     *  Keep/Abstract/Remove decision with its why. Includes REMOVEd fields (which are
     *  absent from `context.fields`) so the panel can show what was dropped and why. */
    fieldReasoning: Array<{
      ref: string; kind: FieldKind;
      sensitivity: Sensitivity; necessity: 'high' | 'low'; necessityScore: number;
      /** True when the disclosure branch fired on the fail-safe floor, not evidence. */
      unscored: boolean;
      disclosure: 'keep' | 'abstract' | 'remove';
      why: string;
      contributors: Array<{ signal: string; level: string; why: string }>;
    }>;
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

const SENS_DOWN: Record<Sensitivity, DPSensitivity> = { NONE: 'none', LOW: 'low', HIGH: 'high', CRITICAL: 'critical' };

interface FieldDisclosure {
  field: GateField;
  necessity: 'high' | 'low';
  necessityScore: number;
  necessityWhy: string;
  policy: 'keep' | 'abstract' | 'remove';
  policyUnscored: boolean;
  policyWhy: string;
}

/** The fill-type goals. For these, a stored value for the field's kind (has_local_value) is
 *  itself a necessity signal -- a field we could actually fill is likely task-relevant. */
const AUTOFILL_GOALS = new Set<TaskGoal>(['fill-shipping-address', 'fill-personal-fields']);

/** Run the two-axis Contextual-Integrity / MINIM decision for one field. */
function discloseField(f: GateField, taskGoal: TaskGoal): FieldDisclosure {
  const nec = scoreNecessity({
    inTargetForm: f.inTargetForm,
    inViewport: f.inViewport,
    kindservesTaskGoal: KINDS_FOR_GOAL[taskGoal].has(f.kind),
    // Autofill only: the extension holding a value for this kind is a relevance signal.
    hasLocalValueForKind: AUTOFILL_GOALS.has(taskGoal) ? f.hasLocalValue : undefined,
  } satisfies NecessitySignals);
  const dec = decideDisclosure(SENS_DOWN[f.sensitivity], nec.level, f.unscored);
  return {
    field: f,
    necessity: nec.level, necessityScore: nec.score, necessityWhy: nec.why,
    policy: dec.policy, policyUnscored: dec.unscored, policyWhy: dec.why,
  };
}

function toSanitizedField(d: FieldDisclosure): SanitizedField {
  // Only KEEP / ABSTRACT reach here -- REMOVE fields are filtered out before this.
  return {
    ref: d.field.ref,
    kind: d.field.kind,
    sensitivity: d.field.sensitivity,
    has_local_value: d.field.hasLocalValue,
    confidence: Math.max(0, Math.min(1, d.field.confidence)),
    resolution_source: d.field.resolutionSource,
    necessity: d.necessity,
    necessity_score: Math.max(0, Math.min(1, d.necessityScore)),
    disclosure_policy: d.policy === 'abstract' ? 'abstract' : 'keep',
    unscored: d.policyUnscored,
  };
}

/** Fail closed if the caller's own field classification is incomplete for the page: a field
 *  with no ref, or one that resolved to `unknown` kind WITHOUT being flagged `unscored` (which
 *  would mean the classifier ran but could not decide -- expected), is a sign the classifier
 *  errored or a field was passed half-built. We do not ship a partially-assembled context. */
function assertClassificationComplete(fields: GateField[]): void {
  for (const f of fields) {
    if (!f.ref || typeof f.ref !== 'string') {
      throw new PlannerBlocked('classification-incomplete', 'a field has no ref');
    }
    if (typeof f.unscored !== 'boolean' || typeof f.sensitivity !== 'string' || typeof f.kind !== 'string') {
      throw new PlannerBlocked('classification-incomplete', `field ${f.ref.slice(0, 8)} is missing a classification output`);
    }
    if (f.kind === 'unknown' && f.sensitivity !== 'HIGH' && f.sensitivity !== 'CRITICAL') {
      // An unknown-kind field must have floored to HIGH (that is the whole point of the
      // fail-safe). Anything else means the sensitivity step did not run for it.
      throw new PlannerBlocked('classification-incomplete', `field ${f.ref.slice(0, 8)} is unknown-kind but not floored`);
    }
  }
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

  // Fail closed BEFORE any network call if the classification handed to us is incomplete --
  // we will not assemble a partial context.
  assertClassificationComplete(input.fields);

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

  // Two-axis disclosure policy (Contextual Integrity; MINIM local-broker pattern):
  //   NONE/LOW sensitivity        -> KEEP
  //   HIGH + task-necessary       -> ABSTRACT (structure + ref, value already stripped)
  //   HIGH + task-unnecessary     -> REMOVE   (element does NOT appear in `fields` at all)
  const disclosures = input.fields.map(f => discloseField(f, input.taskGoal));
  const context: SanitizedContext = {
    schema_version: CONTRACT_VERSION,
    page_id: input.pageId,
    origin_class: input.originClass,
    fields: disclosures.filter(d => d.policy !== 'remove').map(toSanitizedField),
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
      faceRegionCount: Array.isArray(scene.faces) ? scene.faces.length : 0,
      faceDetection: scene.faceDetection === 'unavailable' ? 'unavailable' : 'ok',
      piiTypes: [...pii].sort(),
      secretTypes: [...secrets].sort(),
      ocrEngine: scene.ocrEngine,
      faceEngine: scene.faceEngine ?? null,
      analyzerMs: Math.round(performance.now() - start),
      // Every field, INCLUDING the ones REMOVEd from the payload, with both scores and the
      // decision -- so the panel can show the sensitivity/necessity tradeoff, not just the
      // final call.
      fieldReasoning: disclosures.map(d => ({
        ref: d.field.ref,
        kind: d.field.kind,
        sensitivity: d.field.sensitivity,
        necessity: d.necessity,
        necessityScore: d.necessityScore,
        unscored: d.policyUnscored,
        disclosure: d.policy,
        why: `${d.necessityWhy}; ${d.policyWhy}`,
        contributors: d.field.contributors ?? [],
      })),
    },
  };
}

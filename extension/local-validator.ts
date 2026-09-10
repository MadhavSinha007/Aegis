/**
 * THE local validator: the on-device gate between planner output (an ActionPlan) and any DOM
 * mutation. It runs on every proposed action, on device, regardless of which planner produced
 * the plan. The security guarantee does NOT depend on trusting the model.
 *
 * Six independent checks, each defaulting to REFUSE:
 *
 *   1. Scope binding      -- the ref must have been issued by a scan of the CURRENT page
 *                            state. Refs from another scan, or invented refs, are rejected.
 *   2. Reference integrity -- a scan-time fingerprint (tag, type, name, form ancestry,
 *                            bounding box, computed sensitivity) is recomputed at fill time
 *                            and compared. Any mismatch => the DOM mutated between perception
 *                            and action => refuse. Closes DOM-swap attacks.
 *   3. Visibility          -- refuse display:none / visibility:hidden / opacity<0.1 /
 *                            zero-sized / offscreen / centre-point covered by another element.
 *                            Hidden-field harvesting is a documented autofill attack.
 *   4. Cross-origin dest   -- if the form's action posts to a different origin than the page,
 *                            any HIGH or CRITICAL field needs explicit user confirmation.
 *   5. Kind match          -- the value_ref's kind must be compatible with the field's
 *                            resolved kind. An identity-number handle never enters a field
 *                            resolved as search / comment / message / unknown. Mismatch =>
 *                            refuse, never best-guess.
 *   6. Sensitivity ceiling -- differentiated by tier:
 *                              CRITICAL (Aadhaar, PAN, passport, voter ID, bank/IFSC, card,
 *                                CVV) -> confirm EVERY fill, no per-site memory.
 *                              HIGH (name, email, mobile, DOB, address) -> confirm first use
 *                                per origin, may be remembered per-origin after approval.
 *                              password / otp -> NEVER auto-filled, no confirmation path.
 *
 * Every refusal is a structured { check, ref, reason, needsConfirmation? } surfaced in the UI.
 *
 * Pure: no DOM, no chrome, no network. The DOM-heavy parts (computing a fingerprint, the
 * visibility report, resolving a form's action origin) are in field-fingerprint.ts; this
 * module takes the results.
 */
import type { SensitivityKind, SensitivityLevel } from './field-signals';

export interface FieldFingerprint {
  ref: string;
  tag: string;            // lowercased
  type: string;           // input type, lowercased ('' for textarea/select)
  nameAttr: string;       // name + id, lowercased
  formPath: string;       // stable description of form ancestry (form id/name + index chain)
  rect: [number, number, number, number]; // x, y, w, h -- rounded
  kind: SensitivityKind;
  sensitivity: SensitivityLevel;
}

export interface VisibilityReport {
  displayNone: boolean;
  visibilityHidden: boolean;
  opacityNearZero: boolean;
  zeroSize: boolean;
  offscreen: boolean;
  centerCovered: boolean;
}

export function isVisible(v: VisibilityReport): boolean {
  return !(v.displayNone || v.visibilityHidden || v.opacityNearZero || v.zeroSize || v.offscreen || v.centerCovered);
}

export type PlannedActionLike = {
  type: 'fill' | 'focus' | 'select' | 'submit' | 'none';
  ref: string;
  value_ref: string | null;
  rationale: string;
};

export interface ValidationContext {
  /** The scan that issued the refs the plan uses. */
  scanId: string;
  /** Origin of the page the fields live on. */
  pageOrigin: string;
  /** Scan-time fingerprint per ref. */
  fingerprints: Record<string, FieldFingerprint>;
  /** Fill-time recomputed fingerprint per ref (null => the element is gone). */
  live: Record<string, FieldFingerprint | null>;
  /** Fill-time visibility per ref. */
  visibility: Record<string, VisibilityReport>;
  /** Resolved origin of each field's <form action>, or null when same-origin / no form. */
  formActionOrigin: Record<string, string | null>;
  /** Map an opaque value handle (e.g. "AADHAAR_1") to the kind it stands for. */
  valueRefKind: (valueRef: string) => SensitivityKind | 'unknown';
  /** Origins where the user has already confirmed HIGH-sensitivity fills this session. */
  confirmedHighOrigins: Set<string>;
}

export interface Refusal {
  check: 'scope-binding' | 'reference-integrity' | 'visibility' | 'cross-origin-high'
       | 'kind-mismatch' | 'sensitivity-ceiling' | 'critical-confirm' | 'never-autofill' | 'schema';
  ref: string;
  reason: string;
  /** True => blocked pending user confirmation, not a hard reject. */
  needsConfirmation?: boolean;
}

export interface ValidatedAction {
  action: PlannedActionLike;
  refusals: Refusal[];
}

export interface ValidationResult {
  allow: PlannedActionLike[];
  refuse: ValidatedAction[];
  /** Flat list for the UI. */
  refusals: Refusal[];
}

const CONTRACT_VERSION = '1.2.1';

// Identity-number / credential kinds: a handle for one of these must never enter a field
// that did not itself resolve to a compatible kind.
const IDENTITY_KINDS = new Set<SensitivityKind>([
  'aadhaar', 'pan', 'passport', 'voter-id', 'driving-licence', 'ssn', 'national-id',
  'bank-account', 'ifsc', 'card-number', 'cvv', 'password', 'otp',
]);

// Fields that must never receive an identity handle regardless of anything else.
const NEVER_IDENTITY_TARGET = new Set<SensitivityKind>([
  'unknown', 'organization', 'country-name', 'gender', 'nationality', 'occupation',
]);

const NEVER_AUTOFILL = new Set<SensitivityKind>(['password', 'otp']);

/** Same kind, or a defensible generalisation (e.g. an address handle into a street field). */
function kindsCompatible(handleKind: SensitivityKind | 'unknown', fieldKind: SensitivityKind): boolean {
  if (handleKind === 'unknown') return false; // an unknown handle is never authorised to fill
  if (handleKind === fieldKind) return true;
  const addressish = new Set<SensitivityKind>(['address-line1', 'address-line2', 'address-level2', 'address-level1', 'postal-code']);
  if (addressish.has(handleKind) && addressish.has(fieldKind)) return true;
  const nameish = new Set<SensitivityKind>(['name', 'given-name', 'family-name']);
  if (nameish.has(handleKind) && nameish.has(fieldKind)) return true;
  return false;
}

const RECT_TOLERANCE_PX = 4;
function rectMatches(a: [number, number, number, number], b: [number, number, number, number]): boolean {
  return a.every((v, i) => Math.abs(v - b[i]) <= RECT_TOLERANCE_PX);
}

/** Run every check on one action. Returns the refusals (empty => allowed). */
function checkAction(action: PlannedActionLike, planScanId: string, ctx: ValidationContext): Refusal[] {
  const out: Refusal[] = [];
  const ref = action.ref;

  // --- 1. Scope binding -------------------------------------------------------------------
  if (planScanId !== ctx.scanId) {
    out.push({ check: 'scope-binding', ref, reason: `plan references scan ${planScanId.slice(0, 8)} but the current scan is ${ctx.scanId.slice(0, 8)}` });
    return out; // nothing else is meaningful once scope is wrong
  }
  const fp = ctx.fingerprints[ref];
  if (!fp) {
    out.push({ check: 'scope-binding', ref, reason: 'ref was not issued by the current scan (invented or stale)' });
    return out;
  }

  // Non-fill actions still need a valid ref but carry no value; skip the value-bound checks.
  const isFill = action.type === 'fill' || action.type === 'select';

  // --- 2. Reference integrity -----------------------------------------------------------
  const live = ctx.live[ref];
  if (!live) {
    out.push({ check: 'reference-integrity', ref, reason: 'the fingerprinted element is gone at fill time (DOM mutated)' });
  } else {
    const drift: string[] = [];
    if (live.tag !== fp.tag) drift.push(`tag ${fp.tag}->${live.tag}`);
    if (live.type !== fp.type) drift.push(`type ${fp.type || '∅'}->${live.type || '∅'}`);
    if (live.nameAttr !== fp.nameAttr) drift.push('name/id changed');
    if (live.formPath !== fp.formPath) drift.push('form ancestry changed');
    if (!rectMatches(live.rect, fp.rect)) drift.push('bounding box moved');
    if (live.sensitivity !== fp.sensitivity) drift.push(`sensitivity ${fp.sensitivity}->${live.sensitivity}`);
    if (drift.length) {
      out.push({ check: 'reference-integrity', ref, reason: `DOM mutated between perception and action: ${drift.join(', ')}` });
    }
  }

  // --- 3. Visibility -------------------------------------------------------------------
  const vis = ctx.visibility[ref];
  if (!vis) {
    out.push({ check: 'visibility', ref, reason: 'no visibility report for this field (treated as hidden)' });
  } else if (!isVisible(vis)) {
    const why = Object.entries(vis).filter(([, v]) => v).map(([k]) => k).join(', ');
    out.push({ check: 'visibility', ref, reason: `field is not genuinely visible: ${why}` });
  }

  // The current kind/sensitivity to reason about is the LIVE one (fall back to scan-time).
  const fieldKind = (live ?? fp).kind;
  const fieldSensitivity = (live ?? fp).sensitivity;

  // --- 5. Kind match --------------------------------------------------------------------
  if (isFill) {
    if (action.value_ref == null) {
      out.push({ check: 'kind-mismatch', ref, reason: 'fill action carries no value handle' });
    } else {
      const handleKind = ctx.valueRefKind(action.value_ref);
      if (IDENTITY_KINDS.has(handleKind as SensitivityKind) && NEVER_IDENTITY_TARGET.has(fieldKind)) {
        out.push({ check: 'kind-mismatch', ref, reason: `identity handle (${handleKind}) into a field resolved as ${fieldKind} -- refused, never best-guess` });
      } else if (!kindsCompatible(handleKind, fieldKind)) {
        out.push({ check: 'kind-mismatch', ref, reason: `value handle kind ${handleKind} is not compatible with field kind ${fieldKind}` });
      }
    }
  }

  const isSensitive = fieldSensitivity === 'high' || fieldSensitivity === 'critical';

  // --- 4. Cross-origin destination ----------------------------------------------------
  const destOrigin = ctx.formActionOrigin[ref];
  if (isFill && destOrigin && destOrigin !== ctx.pageOrigin && isSensitive) {
    out.push({
      check: 'cross-origin-high', ref,
      reason: `form posts a ${fieldSensitivity.toUpperCase()}-sensitivity field to a different origin (${destOrigin} != ${ctx.pageOrigin})`,
      needsConfirmation: true,
    });
  }

  // --- 6. Sensitivity ceiling -- CRITICAL and HIGH differ in confirmation friction ------
  if (isFill && isSensitive) {
    if (NEVER_AUTOFILL.has(fieldKind)) {
      // password / otp -- hard refuse, no confirmation path at all.
      out.push({ check: 'never-autofill', ref, reason: `${fieldKind} fields are never auto-filled` });
    } else if (fieldSensitivity === 'critical') {
      // CRITICAL (Aadhaar, PAN, passport, voter ID, bank/IFSC, card, CVV): confirm EVERY
      // time. No "remember this site" -- confirmedHighOrigins is deliberately NOT consulted.
      out.push({
        check: 'critical-confirm', ref,
        reason: `CRITICAL field (${fieldKind}) -- explicit confirmation required for every fill, no per-site exception`,
        needsConfirmation: true,
      });
    } else if (!ctx.confirmedHighOrigins.has(ctx.pageOrigin)) {
      // HIGH (name, email, mobile, DOB, address): confirm first use per origin; may be
      // remembered per-origin after explicit approval.
      out.push({
        check: 'sensitivity-ceiling', ref,
        reason: `HIGH-sensitivity fill needs confirmation on first use for ${ctx.pageOrigin}`,
        needsConfirmation: true,
      });
    }
  }

  return out;
}

/**
 * Validate a whole plan. `plan.schema_version` is checked; `planScanId` is the scan the plan
 * was built against. An action is allowed only when it collects ZERO refusals.
 */
export function validateActionPlan(
  plan: { schema_version?: string; actions?: PlannedActionLike[] },
  planScanId: string,
  ctx: ValidationContext,
): ValidationResult {
  const allow: PlannedActionLike[] = [];
  const refuse: ValidatedAction[] = [];
  const flat: Refusal[] = [];

  if (plan?.schema_version !== CONTRACT_VERSION || !Array.isArray(plan.actions)) {
    const r: Refusal = { check: 'schema', ref: '*', reason: `plan is not a v${CONTRACT_VERSION} ActionPlan` };
    return { allow: [], refuse: [{ action: { type: 'none', ref: '*', value_ref: null, rationale: '' }, refusals: [r] }], refusals: [r] };
  }

  for (const action of plan.actions) {
    const refusals = checkAction(action, planScanId, ctx);
    if (refusals.length === 0) {
      allow.push(action);
    } else {
      refuse.push({ action, refusals });
      flat.push(...refusals);
    }
  }
  return { allow, refuse, refusals: flat };
}

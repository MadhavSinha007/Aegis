/**
 * Planner contract -- TypeScript side. Types mirror contract/*.schema.json; the runtime
 * checks below delegate to the Ajv standalone validators generated from those same schemas
 * (scripts/generate-contract.mjs). Both asserts REJECT LOUDLY -- they throw, never coerce,
 * never strip unknown keys, never "repair" a payload. See contract/README.md.
 */
import { sanitizedContextValid, actionPlanValid } from './generated/contract-validators.js';

export const CONTRACT_VERSION = '1.2.1' as const;

export type OriginClass = 'same_origin_form' | 'cross_origin_form' | 'unknown';

export type FieldKind =
  | 'given_name' | 'family_name' | 'full_name' | 'email' | 'phone'
  | 'street_address' | 'address_line2' | 'city' | 'region' | 'postal_code'
  | 'country' | 'organization' | 'coordinate' | 'org_defined' | 'otp' | 'password' | 'username' | 'unknown';

export type Sensitivity = 'NONE' | 'LOW' | 'HIGH' | 'CRITICAL';

export type ResolutionSource =
  | 'autocomplete' | 'attributes' | 'accessible_name' | 'visual' | 'semantic' | 'unresolved';

export type ActionType = 'fill' | 'focus' | 'select' | 'submit' | 'click' | 'navigate' | 'none';

/** `ref` for a `navigate` action -- there is no field to reference, only a URL (carried in
 *  `url`), so the schema fixes this sentinel rather than leaving `ref` meaningless. */
export const NAVIGATE_REF = '*' as const;

export type Necessity = 'high' | 'low';
/** KEEP or ABSTRACT for a present element. REMOVE is not a value -- a removed element is
 *  simply absent from `fields`. */
export type DisclosurePolicy = 'keep' | 'abstract';

export interface SanitizedField {
  ref: string;
  kind: FieldKind;
  sensitivity: Sensitivity;
  has_local_value: boolean;
  confidence: number;
  resolution_source: ResolutionSource;
  necessity: Necessity;
  necessity_score: number;
  disclosure_policy: DisclosurePolicy;
  /** True when `sensitivity` HIGH is only the fail-safe floor (kind unresolved, no evidence),
   *  not an evidence-backed verdict. Rides through so a planner can tell the two apart. */
  unscored: boolean;
}

/** SCHEMA A -- local -> planner. Enum-only; no page text/pixels/values/URLs/selectors/labels. */
export interface SanitizedContext {
  schema_version: typeof CONTRACT_VERSION;
  page_id: string;
  origin_class: OriginClass;
  fields: SanitizedField[];
  constraints: ActionType[];
}

export interface PlannedAction {
  type: ActionType;
  ref: string;
  value_ref: string | null;
  rationale: string;
  /** Destination for `navigate`; MUST be null for every other action type. */
  url: string | null;
}

/** SCHEMA B -- planner -> local. No literal values; value_ref is an opaque handle or null. */
export interface ActionPlan {
  schema_version: typeof CONTRACT_VERSION;
  actions: PlannedAction[];
}

export class ContractViolation extends Error {
  constructor(which: 'SanitizedContext' | 'ActionPlan', detail: string) {
    super(`${which} contract violation: ${detail}`);
    this.name = 'ContractViolation';
  }
}

const errText = (errs: unknown): string => {
  if (!Array.isArray(errs) || !errs.length) return 'no detail';
  const e = errs[0] as { instancePath?: string; message?: string };
  return `${e.instancePath || '/'} ${e.message || 'invalid'}`;
};

// A value_ref that decodes to something value-shaped rather than a handle is a hard leak even
// when it matches the handle pattern by luck. Belt-and-braces over the schema's regex.
const LOOKS_LIKE_VALUE = /@|\d{6,}|\s/;

/** Throws ContractViolation unless `data` is a conforming SanitizedContext. Never mutates. */
export function assertSanitizedContext(data: unknown): asserts data is SanitizedContext {
  if (!sanitizedContextValid(data)) {
    throw new ContractViolation('SanitizedContext', errText(sanitizedContextValid.errors));
  }
}

/** Throws ContractViolation unless `data` is a conforming ActionPlan with no literal values. */
export function assertActionPlan(data: unknown): asserts data is ActionPlan {
  if (!actionPlanValid(data)) {
    throw new ContractViolation('ActionPlan', errText(actionPlanValid.errors));
  }
  for (const a of (data as ActionPlan).actions) {
    if (a.value_ref !== null && LOOKS_LIKE_VALUE.test(a.value_ref)) {
      throw new ContractViolation('ActionPlan', `action carries a literal value in value_ref (${a.type})`);
    }
    // Schema-level `oneOf` on `url` only enforces its own shape (null-or-string); the
    // type<->url pairing is a cross-field rule Ajv's plain schema can't express, so it's
    // re-checked here, same discipline as the value_ref literal-value guard above.
    if (a.type === 'navigate') {
      if (a.ref !== NAVIGATE_REF) throw new ContractViolation('ActionPlan', 'navigate action must use ref "*" (no field is referenced)');
      if (typeof a.url !== 'string' || !a.url) throw new ContractViolation('ActionPlan', 'navigate action requires a non-null url');
    } else if (a.url !== null) {
      throw new ContractViolation('ActionPlan', `url must be null for a ${a.type} action`);
    }
  }
}

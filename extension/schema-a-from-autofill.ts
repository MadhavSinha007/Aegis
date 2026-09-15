/**
 * Build a contract Schema A `SanitizedContext` from the autofill content script's discovered
 * fields, for the /plan-context (Schema A -> Qwen -> Schema B) loop.
 *
 * The autofill discover() vocabulary (12 HTML-autocomplete kinds) is a direct subset of
 * `SensitivityKind`, so `sensitivityForKind` applies unchanged. This maps each autofill kind
 * to the contract's closed `FieldKind` enum, runs the deterministic disclosure policy
 * (scoreNecessity + decideDisclosure) per field, and drops REMOVE fields -- exactly the same
 * two-axis decision `toPlannerInput` makes for the internal path.
 *
 * SCOPE (this loop): contact-form kinds, PLUS the two login-credential kinds needed for the
 * reference-resolved login demo flow (`password`, `username`). No OTHER CRITICAL kind reaches
 * here -- an Aadhaar / PAN / card field is still never discovered by the autofill classifier,
 * so it never gets a ref in this context. Password stays CRITICAL sensitivity end to end: it
 * only ever reaches the model as the enum kind `"password"` with `has_local_value` (a
 * boolean) -- never a value, never a hint at what the value is -- and the on-device validator
 * still gates every fill with its own CRITICAL confirm-every-time check, unaffected by
 * anything decided here.
 */
import type { FieldKind as ContractFieldKind, Sensitivity, SanitizedContext, SanitizedField } from './contract';
import { CONTRACT_VERSION } from './contract';
import type { FieldKind as AutofillKind } from './autofill-protocol';
import { sensitivityForKind, type SensitivityLevel } from './field-signals';
import { scoreNecessity, decideDisclosure } from './disclosure-policy';

/** Everything discover() can hand this builder: the narrow personal-data taxonomy, plus the
 *  two login-credential kinds it now ALSO discovers (see autofill-content.ts's discover()). */
export type DiscoverableKind = AutofillKind | 'password' | 'username';

/** Autofill kind -> contract FieldKind enum. Every discoverable kind maps to a real contract
 *  value; nothing lands on 'unknown' here. */
const TO_CONTRACT_KIND: Record<DiscoverableKind, ContractFieldKind> = {
  'given-name': 'given_name',
  'family-name': 'family_name',
  name: 'full_name',
  email: 'email',
  tel: 'phone',
  'address-line1': 'street_address',
  'address-line2': 'address_line2',
  'address-level2': 'city',
  'address-level1': 'region',
  'postal-code': 'postal_code',
  'country-name': 'country',
  organization: 'organization',
  coordinate: 'coordinate',
  'org-defined': 'org_defined',
  password: 'password',
  username: 'username',
};

const SENS_UP: Record<SensitivityLevel, Sensitivity> = {
  none: 'NONE', low: 'LOW', high: 'HIGH', critical: 'CRITICAL',
};

/** This loop's task is "fill the contact form on this page" -- every kind the autofill
 *  classifier discovers is, by definition, one the task needs. So the necessity axis here
 *  turns entirely on the STRUCTURAL signals (in the target form, in the viewport) plus
 *  has_local_value, not on kind relevance. */
const GOAL_KINDS = new Set<ContractFieldKind>([
  'given_name', 'family_name', 'full_name', 'email', 'phone',
  'street_address', 'address_line2', 'city', 'region', 'postal_code', 'country', 'organization',
  'coordinate', 'org_defined', 'password', 'username',
]);

export interface DiscoveredField {
  /** The opaque ref the content script issued (a UUID) -- MUST be the same ref the live
   *  fingerprint map is keyed by, so a Schema B action's ref resolves at fill time. */
  ref: string;
  kind: DiscoverableKind;
  state: 'empty' | 'filled';
  /** Whether the extension holds a stored value for this kind. */
  hasLocalValue: boolean;
  /** Organization-policy override, when a custom rule supplied the tier locally. */
  sensitivity?: SensitivityLevel;
  /** Structural necessity inputs, read from the live DOM by the content script. */
  inTargetForm: boolean;
  inViewport: boolean;
}

export interface BuiltContext {
  context: SanitizedContext;
  /** Per-field disclosure reasoning for the "view sanitized payload" panel -- including the
   *  fields REMOVEd from the payload. Never sent on the wire. */
  reasoning: Array<{
    ref: string; kind: ContractFieldKind; sensitivity: Sensitivity;
    necessity: 'high' | 'low'; necessityScore: number; unscored: boolean;
    disclosure: 'keep' | 'abstract' | 'remove'; why: string;
  }>;
}

export function buildSchemaAFromAutofill(
  fields: DiscoveredField[],
  pageId: string,
  originClass: SanitizedContext['origin_class'],
): BuiltContext {
  const reasoning: BuiltContext['reasoning'] = [];
  const outFields: SanitizedField[] = [];

  for (const f of fields) {
    const kind = TO_CONTRACT_KIND[f.kind];
    const level = f.sensitivity ?? sensitivityForKind(f.kind);
    const nec = scoreNecessity({
      inTargetForm: f.inTargetForm,
      inViewport: f.inViewport,
      kindservesTaskGoal: GOAL_KINDS.has(kind),
      hasLocalValueForKind: f.hasLocalValue,
    });
    const dec = decideDisclosure(level, nec.level, /* unscored */ false);

    reasoning.push({
      ref: f.ref, kind, sensitivity: SENS_UP[level],
      necessity: nec.level, necessityScore: nec.score, unscored: false,
      disclosure: dec.policy, why: `${nec.why}; ${dec.why}`,
    });

    if (dec.policy === 'remove') continue; // structurally absent, not flagged

    outFields.push({
      ref: f.ref,
      kind,
      sensitivity: SENS_UP[level],
      has_local_value: f.hasLocalValue,
      confidence: 0.9, // autocomplete/label classify is high-confidence for these kinds
      resolution_source: 'attributes',
      necessity: nec.level,
      necessity_score: Math.max(0, Math.min(1, nec.score)),
      disclosure_policy: dec.policy === 'abstract' ? 'abstract' : 'keep',
      unscored: false,
    });
  }

  return {
    context: {
      schema_version: CONTRACT_VERSION,
      page_id: pageId,
      origin_class: originClass,
      fields: outFields,
      constraints: ['fill'],
    },
    reasoning,
  };
}

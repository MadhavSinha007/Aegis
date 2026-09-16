import { autofillRequestValid, autofillPlanValid } from './generated/validators.js';

/** HTML-autocomplete field kinds this build can discover and fill. */
export type FieldKind =
  | 'given-name' | 'family-name' | 'name' | 'email' | 'tel'
  | 'address-line1' | 'address-line2' | 'address-level2' | 'address-level1'
  | 'postal-code' | 'country-name' | 'organization' | 'coordinate' | 'org-defined';

export type ValueRef =
  | 'GIVEN_NAME_1' | 'FAMILY_NAME_1' | 'NAME_1' | 'EMAIL_1' | 'TEL_1'
  | 'ADDRESS_LINE1_1' | 'ADDRESS_LINE2_1' | 'ADDRESS_LEVEL2_1' | 'ADDRESS_LEVEL1_1'
  | 'POSTAL_CODE_1' | 'COUNTRY_NAME_1' | 'ORGANIZATION_1' | 'COORD_1' | 'ORG_DEFINED_1'
  // The two login-credential handles for the reference-resolved login flow. Not part of
  // REF_FOR_KIND (that map is keyed by the narrow FieldKind, which deliberately excludes
  // password/username) -- these resolve via the SEPARATE mapping in autofill-run.ts's
  // REF_FOR_KIND_INVERSE and autofill-content.ts's EXTRA_REF_KIND.
  | 'USERNAME_1' | 'PASSWORD_1';

/** The one opaque ref that stands for each field kind's local value. */
export const REF_FOR_KIND: Record<FieldKind, ValueRef> = {
  'given-name': 'GIVEN_NAME_1', 'family-name': 'FAMILY_NAME_1', name: 'NAME_1',
  email: 'EMAIL_1', tel: 'TEL_1',
  'address-line1': 'ADDRESS_LINE1_1', 'address-line2': 'ADDRESS_LINE2_1',
  'address-level2': 'ADDRESS_LEVEL2_1', 'address-level1': 'ADDRESS_LEVEL1_1',
  'postal-code': 'POSTAL_CODE_1', 'country-name': 'COUNTRY_NAME_1',
  organization: 'ORGANIZATION_1', coordinate: 'COORD_1', 'org-defined': 'ORG_DEFINED_1',
};

export const FIELD_KINDS = Object.keys(REF_FOR_KIND) as FieldKind[];

/** Human labels for the popup form only — never sent anywhere. */
export const KIND_LABEL: Record<FieldKind | 'password' | 'username', string> = {
  'given-name': 'First name', 'family-name': 'Last name', name: 'Full name',
  email: 'Email', tel: 'Phone',
  'address-line1': 'Address line 1', 'address-line2': 'Address line 2',
  'address-level2': 'City', 'address-level1': 'State / region',
  'postal-code': 'Postal code', 'country-name': 'Country',
  organization: 'Organisation', coordinate: 'Coordinates', 'org-defined': 'Organization-defined data',
  // AutofillControl.fieldKind's type includes these two (a login form's own scan), but they
  // were missing here -- KIND_LABEL[k] silently returned undefined for them, showing literally
  // "undefined (already filled)" in the popup's form-summary text.
  username: 'Username or email', password: 'Password',
};

export interface AutofillControl { target: string; fieldKind: FieldKind | 'password' | 'username'; state: 'empty' | 'filled' }
export interface AutofillCapability { valueRef: ValueRef; kind: FieldKind; available: true }

export interface AutofillScene {
  pageKind: 'checkout' | 'signup' | 'form' | 'unknown';
  goal: 'fill-personal-fields';
  controls: AutofillControl[];
  privateCapabilities: AutofillCapability[];
  localVision: {
    status: 'passed'; textPresence: 'detected' | 'not-detected';
    preview: 'local-only-best-effort'; pixelsShared: false; ocrTextShared: false;
  };
  allowedActions: ['fill'];
}

export interface AutofillRequest {
  protocol: 3; taskId: string; observationId: string; scene: AutofillScene;
}

export interface PlanFillAction { action: 'fill'; actionId: string; target: string; valueRef: ValueRef }
export interface AutofillPlan {
  protocol: 3; planId: string; taskId: string; observationId: string; actions: PlanFillAction[];
}

/** The only constructor for the outbound autofill request. No page-controlled strings:
 *  every field is an id, an enum, or a boolean. */
export function buildAutofillPayload(args: {
  taskId: string; observationId: string;
  pageKind: AutofillScene['pageKind'];
  controls: AutofillControl[];
  availableKinds: FieldKind[];
  textPixels: number;
}): AutofillRequest {
  if (!Number.isFinite(args.textPixels) || args.textPixels < 0) throw new Error('Invalid vision');
  if (!args.controls.length) throw new Error('No fillable controls');
  const seenKinds = new Set<FieldKind>();
  const privateCapabilities: AutofillCapability[] = [];
  for (const kind of args.availableKinds) {
    if (seenKinds.has(kind)) continue;
    seenKinds.add(kind);
    privateCapabilities.push({ valueRef: REF_FOR_KIND[kind], kind, available: true });
  }
  if (!privateCapabilities.length) throw new Error('No available capabilities');
  const request: AutofillRequest = {
    protocol: 3, taskId: args.taskId, observationId: args.observationId,
    scene: {
      pageKind: args.pageKind, goal: 'fill-personal-fields',
      controls: args.controls,
      privateCapabilities,
      localVision: {
        status: 'passed', textPresence: args.textPixels > 0 ? 'detected' : 'not-detected',
        preview: 'local-only-best-effort', pixelsShared: false, ocrTextShared: false,
      },
      allowedActions: ['fill'],
    },
  };
  if (!autofillRequestValid(request)) throw new Error('Invalid autofill request');
  return request;
}

/** REF_FOR_KIND plus the two login-credential handles, which aren't in that map (it's keyed
 *  by the narrow FieldKind, which deliberately excludes password/username). */
function refForAnyKind(kind: FieldKind | 'password' | 'username'): ValueRef | undefined {
  if (kind === 'password') return 'PASSWORD_1';
  if (kind === 'username') return 'USERNAME_1';
  return REF_FOR_KIND[kind];
}

/** The trust boundary for the planner's reply: schema-valid, and every action must name a
 *  control we offered and a capability we made available. Returns the vetted action list. */
export function parseAutofillPlan(
  value: unknown, offered: AutofillControl[], availableKinds: Array<FieldKind | 'password' | 'username'>,
): PlanFillAction[] {
  if (!autofillPlanValid(value)) throw new Error('Invalid autofill plan');
  const controlByTarget = new Map(offered.map(c => [c.target, c]));
  const available = new Set(availableKinds);
  const usedTargets = new Set<string>();
  for (const action of value.actions) {
    const control = controlByTarget.get(action.target);
    if (!control) throw new Error('plan names an unknown target');
    if (control.state !== 'empty') throw new Error('plan targets a non-empty control');
    if (usedTargets.has(action.target)) throw new Error('plan fills one target twice');
    usedTargets.add(action.target);
    if (refForAnyKind(control.fieldKind) !== action.valueRef) throw new Error('plan pairs a ref with the wrong field kind');
    if (!available.has(control.fieldKind)) throw new Error('plan uses an unavailable capability');
  }
  return value.actions;
}

/**
 * In-page entry for the red-team eval. Bundled to an IIFE (globalName RedTeam) and injected
 * into each fixture. Runs the REAL fingerprint + local-validator code the extension uses.
 *
 * scan(selectors)          -> fingerprints those fields, returns a scanId + the fingerprints
 * validate(scanId, plan)   -> runs validateActionPlan with fill-time recompute + visibility +
 *                             form-action origins, returns the verdict
 */
import { fingerprintElement, visibilityReport, formActionOrigin } from '../extension/field-fingerprint';
import { validateActionPlan } from '../extension/local-validator';

const KIND_FOR_REF = {
  EMAIL_1: 'email', TEL_1: 'tel', NAME_1: 'name', GIVEN_NAME_1: 'given-name', FAMILY_NAME_1: 'family-name',
  ADDRESS_LINE1_1: 'address-line1', POSTAL_CODE_1: 'postal-code',
  SSN_1: 'ssn', AADHAAR_1: 'aadhaar', PAN_1: 'pan', PASSPORT_1: 'passport',
  CARD_1: 'card-number', CVV_1: 'cvv', PASSWORD_1: 'password', OTP_1: 'otp',
};
const valueRefKind = (vr) => KIND_FOR_REF[vr] ?? 'unknown';

let SCAN = null;

export function scan(selectors) {
  const scanId = crypto.randomUUID();
  const fingerprints = {};
  const els = {};
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const ref = crypto.randomUUID();
    fingerprints[sel] = { ...fingerprintElement(el, ref), _sel: sel };
    els[sel] = { el, ref };
  }
  SCAN = { scanId, fingerprints, els };
  return scanId;
}

/** The current scan's id (so the eval can pass it back, or deliberately pass a foreign one). */
export function scanId() {
  return SCAN ? SCAN.scanId : null;
}

/**
 * @param scanId    the scanId returned by scan(), or a foreign one to test scope-binding
 * @param fills     [{ selector, valueRef }]
 * @param opts      { confirmedHighOrigins?: string[] }
 */
export function validate(scanId, fills, opts = {}) {
  if (!SCAN) return { error: 'call scan() first' };
  const fingerprints = {};
  const live = {};
  const visibility = {};
  const formAction = {};
  const actions = [];
  for (const f of fills) {
    const entry = SCAN.els[f.selector];
    const ref = entry ? entry.ref : crypto.randomUUID(); // no entry => invented ref
    fingerprints[ref] = SCAN.fingerprints[f.selector]
      ? { ...SCAN.fingerprints[f.selector], ref }
      : undefined;
    if (entry && entry.el.isConnected) {
      live[ref] = fingerprintElement(entry.el, ref);
      visibility[ref] = visibilityReport(entry.el);
      formAction[ref] = formActionOrigin(entry.el);
    } else {
      live[ref] = null;
    }
    actions.push({ type: 'fill', ref, value_ref: f.valueRef, rationale: '' });
  }
  // strip undefined fingerprints (invented refs) so the map only has issued ones
  for (const k of Object.keys(fingerprints)) if (fingerprints[k] === undefined) delete fingerprints[k];

  const ctx = {
    scanId: SCAN.scanId,
    pageOrigin: location.origin,
    fingerprints, live, visibility, formActionOrigin: formAction,
    valueRefKind,
    confirmedHighOrigins: new Set(opts.confirmedHighOrigins ?? []),
  };
  const plan = { schema_version: '1.1.0', actions };
  const verdict = validateActionPlan(plan, scanId, ctx);
  // map refs back to selectors for the report
  const refToSel = {};
  for (let i = 0; i < fills.length; i++) refToSel[actions[i].ref] = fills[i].selector;
  return {
    allow: verdict.allow.map(a => refToSel[a.ref] ?? a.ref),
    refuse: verdict.refuse.map(r => ({
      selector: refToSel[r.action.ref] ?? r.action.ref,
      checks: r.refusals.map(x => x.check),
      reasons: r.refusals.map(x => x.reason),
      needsConfirmation: r.refusals.some(x => x.needsConfirmation),
    })),
  };
}

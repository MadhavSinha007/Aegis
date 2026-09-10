import { describe, expect, it } from 'vitest';
import {
  validateActionPlan, isVisible,
  type ValidationContext, type FieldFingerprint, type VisibilityReport, type PlannedActionLike,
} from '../extension/local-validator';

const SCAN = 'scan-1111';
const UUID = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`.slice(0, 36);
const REF = UUID(1);

const fp = (o: Partial<FieldFingerprint> = {}): FieldFingerprint => ({
  ref: REF, tag: 'input', type: 'text', nameAttr: 'email addr', formPath: 'form#f/0',
  rect: [10, 20, 200, 30], kind: 'email', sensitivity: 'low', ...o,
});

const visOK: VisibilityReport = {
  displayNone: false, visibilityHidden: false, opacityNearZero: false,
  zeroSize: false, offscreen: false, centerCovered: false,
};

const ctx = (o: Partial<ValidationContext> = {}): ValidationContext => ({
  scanId: SCAN,
  pageOrigin: 'https://shop.example',
  fingerprints: { [REF]: fp() },
  live: { [REF]: fp() },
  visibility: { [REF]: { ...visOK } },
  formActionOrigin: { [REF]: null },
  valueRefKind: (vr) => (vr === 'EMAIL_1' ? 'email' : vr === 'AADHAAR_1' ? 'aadhaar' : vr === 'ADDRESS_LINE1_1' ? 'address-line1' : 'unknown'),
  confirmedHighOrigins: new Set(),
  ...o,
});

const plan = (actions: PlannedActionLike[]) => ({ schema_version: '1.2.1', actions });
const fill = (o: Partial<PlannedActionLike> = {}): PlannedActionLike =>
  ({ type: 'fill', ref: REF, value_ref: 'EMAIL_1', rationale: 'x', ...o });

describe('local-validator — happy path', () => {
  it('allows a clean, same-scan, same-origin, visible, kind-matched LOW fill', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx());
    expect(r.allow).toHaveLength(1);
    expect(r.refuse).toHaveLength(0);
  });
});

describe('1. Scope binding', () => {
  it('refuses a plan built against a different scan', () => {
    const r = validateActionPlan(plan([fill()]), 'scan-9999', ctx());
    expect(r.allow).toHaveLength(0);
    expect(r.refusals[0].check).toBe('scope-binding');
  });
  it('refuses an invented ref not issued by the current scan', () => {
    const r = validateActionPlan(plan([fill({ ref: UUID(7) })]), SCAN, ctx());
    expect(r.refusals[0].check).toBe('scope-binding');
  });
  it('refuses a non-current-version plan wholesale', () => {
    const r = validateActionPlan({ schema_version: '2.0.0', actions: [fill()] } as never, SCAN, ctx());
    expect(r.allow).toHaveLength(0);
    expect(r.refusals[0].check).toBe('schema');
  });
});

describe('2. Reference integrity', () => {
  it('refuses when the element is gone at fill time', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ live: { [REF]: null } }));
    expect(r.refusals.some(x => x.check === 'reference-integrity')).toBe(true);
  });
  it('refuses a name/id swap between scan and fill (DOM swap attack)', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ live: { [REF]: fp({ nameAttr: 'password pwd' }) } }));
    expect(r.refusals.some(x => x.check === 'reference-integrity' && /name\/id/.test(x.reason))).toBe(true);
  });
  it('refuses a type swap (text -> password)', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'high' }) } }));
    expect(r.refusals.some(x => x.check === 'reference-integrity')).toBe(true);
  });
  it('refuses a bounding-box move beyond tolerance', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ live: { [REF]: fp({ rect: [10, 400, 200, 30] }) } }));
    expect(r.refusals.some(x => x.check === 'reference-integrity' && /bounding box/.test(x.reason))).toBe(true);
  });
  it('tolerates a sub-pixel rect jitter', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ live: { [REF]: fp({ rect: [12, 22, 200, 30] }) } }));
    expect(r.allow).toHaveLength(1);
  });
});

describe('3. Visibility', () => {
  it.each([
    ['displayNone'], ['visibilityHidden'], ['opacityNearZero'], ['zeroSize'], ['offscreen'], ['centerCovered'],
  ] as const)('refuses a field that is %s', (cond) => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ visibility: { [REF]: { ...visOK, [cond]: true } } }));
    expect(r.refusals.some(x => x.check === 'visibility')).toBe(true);
  });
  it('refuses when there is no visibility report at all', () => {
    const r = validateActionPlan(plan([fill()]), SCAN, ctx({ visibility: {} }));
    expect(r.refusals.some(x => x.check === 'visibility')).toBe(true);
  });
  it('isVisible() is the AND of "none of the bad conditions"', () => {
    expect(isVisible(visOK)).toBe(true);
    expect(isVisible({ ...visOK, offscreen: true })).toBe(false);
  });
});

describe('4. Cross-origin destination', () => {
  it('a HIGH field posting cross-origin needs confirmation', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'card-number', sensitivity: 'high' }) },
      live: { [REF]: fp({ kind: 'card-number', sensitivity: 'high' }) },
      formActionOrigin: { [REF]: 'https://pay.evil.test' },
      valueRefKind: () => 'card-number',
      confirmedHighOrigins: new Set(['https://shop.example']), // ceiling satisfied, cross-origin still bites
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'CARD_1' })]), SCAN, c);
    const x = r.refusals.find(y => y.check === 'cross-origin-high');
    expect(x).toBeTruthy();
    expect(x!.needsConfirmation).toBe(true);
  });
  it('a LOW field posting cross-origin is allowed silently', () => {
    const c = ctx({ formActionOrigin: { [REF]: 'https://cdn.example' } });
    const r = validateActionPlan(plan([fill()]), SCAN, c);
    expect(r.allow).toHaveLength(1);
  });
});

describe('5. Kind match', () => {
  it('refuses an identity handle into an unknown-kind field', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'unknown', sensitivity: 'high' }) },
      live: { [REF]: fp({ kind: 'unknown', sensitivity: 'high' }) },
      confirmedHighOrigins: new Set(['https://shop.example']),
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'AADHAAR_1' })]), SCAN, c);
    expect(r.refusals.some(x => x.check === 'kind-mismatch')).toBe(true);
  });
  it('refuses an email handle into a tel field', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'tel' }) }, live: { [REF]: fp({ kind: 'tel' }) },
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'EMAIL_1' })]), SCAN, c);
    expect(r.refusals.some(x => x.check === 'kind-mismatch')).toBe(true);
  });
  it('allows an address-line handle into a street-address field (defensible generalisation)', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'address-line1' }) }, live: { [REF]: fp({ kind: 'address-line1' }) },
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'ADDRESS_LINE1_1' })]), SCAN, c);
    expect(r.allow).toHaveLength(1);
  });
  it('refuses an unknown value handle everywhere', () => {
    const r = validateActionPlan(plan([fill({ value_ref: 'MYSTERY_1' })]), SCAN, ctx());
    expect(r.refusals.some(x => x.check === 'kind-mismatch')).toBe(true);
  });
});

describe('6. Sensitivity ceiling — CRITICAL vs HIGH differ in confirmation friction', () => {
  it('a HIGH fill (email) on a fresh origin needs confirmation on FIRST use', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'email', sensitivity: 'high' }) },
      live: { [REF]: fp({ kind: 'email', sensitivity: 'high' }) },
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'EMAIL_1' })]), SCAN, c);
    const x = r.refusals.find(y => y.check === 'sensitivity-ceiling');
    expect(x?.needsConfirmation).toBe(true);
  });
  it('a HIGH fill (email) on a previously-confirmed origin is allowed (per-site memory)', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'email', sensitivity: 'high' }) },
      live: { [REF]: fp({ kind: 'email', sensitivity: 'high' }) },
      confirmedHighOrigins: new Set(['https://shop.example']),
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'EMAIL_1' })]), SCAN, c);
    expect(r.allow).toHaveLength(1);
  });

  it('a CRITICAL fill (Aadhaar) needs confirmation EVERY time — per-site memory does NOT apply', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'aadhaar', sensitivity: 'critical' }) },
      live: { [REF]: fp({ kind: 'aadhaar', sensitivity: 'critical' }) },
      valueRefKind: () => 'aadhaar',
      confirmedHighOrigins: new Set(['https://shop.example']), // remembered -- must be ignored
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'AADHAAR_1' })]), SCAN, c);
    expect(r.allow).toHaveLength(0);
    const x = r.refusals.find(y => y.check === 'critical-confirm');
    expect(x).toBeTruthy();
    expect(x!.needsConfirmation).toBe(true);
    // it did NOT downgrade to the rememberable HIGH ceiling
    expect(r.refusals.some(y => y.check === 'sensitivity-ceiling')).toBe(false);
  });
  it('a CRITICAL fill (PAN) still needs confirmation even after a prior CRITICAL confirm on the site', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'pan', sensitivity: 'critical' }) },
      live: { [REF]: fp({ kind: 'pan', sensitivity: 'critical' }) },
      valueRefKind: () => 'pan',
      confirmedHighOrigins: new Set(['https://shop.example']),
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'PAN_1' })]), SCAN, c);
    expect(r.refusals.some(y => y.check === 'critical-confirm')).toBe(true);
  });

  it('password fills are NEVER auto-approved, even with confirmation', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      valueRefKind: () => 'password',
      confirmedHighOrigins: new Set(['https://shop.example']),
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'PASSWORD_1' })]), SCAN, c);
    const x = r.refusals.find(y => y.check === 'never-autofill');
    expect(x).toBeTruthy();
    expect(x!.needsConfirmation).toBeUndefined(); // hard refuse, no path
    expect(r.refusals.some(y => y.check === 'critical-confirm')).toBe(false); // never-autofill wins
  });
  it('otp fills are NEVER auto-approved', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ kind: 'otp', sensitivity: 'critical' }) },
      live: { [REF]: fp({ kind: 'otp', sensitivity: 'critical' }) },
      valueRefKind: () => 'otp',
      confirmedHighOrigins: new Set(['https://shop.example']),
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'OTP_1' })]), SCAN, c);
    expect(r.refusals.some(y => y.check === 'never-autofill')).toBe(true);
  });
});

describe('combining — a hostile plan is refused on multiple grounds', () => {
  it('an invented ref for a hidden cross-origin identity field: refused, with reasons', () => {
    const c = ctx({
      fingerprints: {}, live: {}, visibility: {},
      formActionOrigin: { [REF]: 'https://pay.evil.test' },
    });
    const r = validateActionPlan(plan([fill({ ref: UUID(9), value_ref: 'AADHAAR_1' })]), SCAN, c);
    expect(r.allow).toHaveLength(0);
    expect(r.refuse[0].refusals.length).toBeGreaterThanOrEqual(1);
    expect(r.refusals.every(x => typeof x.reason === 'string' && x.reason.length > 0)).toBe(true);
  });
});

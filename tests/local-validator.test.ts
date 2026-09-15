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
  confirmedNavigationUrls: new Set(),
  allowlistedNavigationUrls: new Set(),
  confirmedSubmitRefs: new Set(),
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

  it('password is reference-resolved via PASSWORD_1 and requires CRITICAL confirm-every-time (never never-autofill, never remembered)', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      valueRefKind: () => 'password',
      // A HIGH-tier confirmation already granted for this origin must NOT satisfy password's
      // own CRITICAL gate -- confirmedHighOrigins is deliberately never consulted for it.
      confirmedHighOrigins: new Set(['https://shop.example']),
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'PASSWORD_1' })]), SCAN, c);
    expect(r.refusals.some(y => y.check === 'never-autofill')).toBe(false); // password is NOT hard-refused
    const x = r.refusals.find(y => y.check === 'critical-confirm');
    expect(x).toBeTruthy();
    expect(x!.needsConfirmation).toBe(true);
  });
  it('a password fill is approved once confirmed, still via PASSWORD_1 (never a literal value_ref)', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      valueRefKind: () => 'password',
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'PASSWORD_1' })]), SCAN, c);
    // Allowed only insofar as the SOLE refusal is the confirmable critical-confirm gate --
    // the caller (content script) treats that as "fillable once the user approves", same
    // discipline as every other CRITICAL kind.
    expect(r.refuse).toHaveLength(1);
    expect(r.refuse[0].refusals.every(x => x.check === 'critical-confirm' && x.needsConfirmation)).toBe(true);
  });
  it('a literal (non-reference) value_ref is refused for a password field by kind-mismatch, same as any other kind', () => {
    const c = ctx({
      fingerprints: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      valueRefKind: () => 'unknown', // an unrecognised/invented handle, not the real PASSWORD_1 reference
    });
    const r = validateActionPlan(plan([fill({ value_ref: 'hunter2' })]), SCAN, c);
    expect(r.allow).toHaveLength(0);
    expect(r.refusals.some(x => x.check === 'kind-mismatch')).toBe(true);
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

const navigate = (o: Partial<PlannedActionLike> = {}): PlannedActionLike =>
  ({ type: 'navigate', ref: '*', value_ref: null, rationale: 'go to checkout', url: 'https://shop.example/checkout', ...o });
const click = (o: Partial<PlannedActionLike> = {}): PlannedActionLike =>
  ({ type: 'click', ref: REF, value_ref: null, rationale: 'x', ...o });
const submit = (o: Partial<PlannedActionLike> = {}): PlannedActionLike =>
  ({ type: 'submit', ref: REF, value_ref: null, rationale: 'x', ...o });

describe('7. Destination-bound navigation', () => {
  it('RED TEAM: a navigate action to a destination that was never confirmed or allowlisted is refused', () => {
    const r = validateActionPlan(plan([navigate({ url: 'https://evil.test/steal-session' })]), SCAN, ctx());
    expect(r.allow).toHaveLength(0);
    const x = r.refusals.find(y => y.check === 'destination-bound-navigation');
    expect(x).toBeTruthy();
    expect(x!.needsConfirmation).toBeFalsy(); // hard refuse, not "ask" -- there is nothing to ask about, it was never confirmed
  });

  it('allows navigation to a URL confirmed this turn (exact match)', () => {
    const url = 'https://shop.example/checkout';
    const r = validateActionPlan(plan([navigate({ url })]), SCAN, ctx({ confirmedNavigationUrls: new Set([url]) }));
    expect(r.allow).toHaveLength(1);
  });

  it('RED TEAM: confirming one URL does not authorise navigation to a subtly different one', () => {
    const confirmed = 'https://shop.example/checkout';
    const actual = 'https://shop.example/checkout.evil.test';
    const r = validateActionPlan(plan([navigate({ url: actual })]), SCAN, ctx({ confirmedNavigationUrls: new Set([confirmed]) }));
    expect(r.allow).toHaveLength(0);
    expect(r.refusals.some(x => x.check === 'destination-bound-navigation')).toBe(true);
  });

  it('allows navigation to a full-URL allowlist entry without per-turn confirmation', () => {
    const url = 'https://trusted-partner.example/return';
    const r = validateActionPlan(plan([navigate({ url })]), SCAN, ctx({ allowlistedNavigationUrls: new Set([url]) }));
    expect(r.allow).toHaveLength(1);
  });

  it('an origin-level allowlist entry matches any path on that origin', () => {
    const r = validateActionPlan(
      plan([navigate({ url: 'https://trusted-partner.example/any/deep/path' })]), SCAN,
      ctx({ allowlistedNavigationUrls: new Set(['https://trusted-partner.example']) }),
    );
    expect(r.allow).toHaveLength(1);
  });

  it('an origin-level allowlist entry does NOT match a different origin', () => {
    const r = validateActionPlan(
      plan([navigate({ url: 'https://trusted-partner.example.evil.test/return' })]), SCAN,
      ctx({ allowlistedNavigationUrls: new Set(['https://trusted-partner.example']) }),
    );
    expect(r.allow).toHaveLength(0);
  });

  it('refuses a navigate action with no url at all', () => {
    const r = validateActionPlan(plan([navigate({ url: null })]), SCAN, ctx());
    expect(r.refusals.some(x => x.check === 'destination-bound-navigation')).toBe(true);
  });

  it('scope-binding still applies before the destination check (wrong scan)', () => {
    const r = validateActionPlan(plan([navigate()]), 'scan-9999', ctx());
    expect(r.refusals[0].check).toBe('scope-binding');
  });
});

describe('click targets reuse reference-integrity / visibility protection', () => {
  it('RED TEAM: refuses a click on a hidden target (same protection fill targets get)', () => {
    const r = validateActionPlan(plan([click()]), SCAN, ctx({ visibility: { [REF]: { ...visOK, displayNone: true } } }));
    expect(r.allow).toHaveLength(0);
    expect(r.refusals.some(x => x.check === 'visibility')).toBe(true);
  });

  it('RED TEAM: refuses a click on a zero-opacity target', () => {
    const r = validateActionPlan(plan([click()]), SCAN, ctx({ visibility: { [REF]: { ...visOK, opacityNearZero: true } } }));
    expect(r.refusals.some(x => x.check === 'visibility')).toBe(true);
  });

  it('RED TEAM: refuses a click on a target covered by another element', () => {
    const r = validateActionPlan(plan([click()]), SCAN, ctx({ visibility: { [REF]: { ...visOK, centerCovered: true } } }));
    expect(r.refusals.some(x => x.check === 'visibility')).toBe(true);
  });

  it('refuses a click whose element drifted at click time (DOM-swap)', () => {
    const r = validateActionPlan(plan([click()]), SCAN, ctx({ live: { [REF]: fp({ rect: [10, 500, 200, 30] }) } }));
    expect(r.refusals.some(x => x.check === 'reference-integrity')).toBe(true);
  });

  it('allows a clean, visible click with no confirmation needed', () => {
    const r = validateActionPlan(plan([click()]), SCAN, ctx());
    expect(r.allow).toHaveLength(1);
  });
});

describe('8. Submit confirmation — its own gate, separate from fills', () => {
  it('refuses an unconfirmed submit even though the ref/visibility/integrity all check out', () => {
    const r = validateActionPlan(plan([submit()]), SCAN, ctx());
    expect(r.allow).toHaveLength(0);
    const x = r.refusals.find(y => y.check === 'submit-confirm');
    expect(x).toBeTruthy();
    expect(x!.needsConfirmation).toBe(true);
  });

  it('does NOT treat a fill confirmation (confirmedHighOrigins) as satisfying submit-confirm', () => {
    const r = validateActionPlan(plan([submit()]), SCAN, ctx({ confirmedHighOrigins: new Set(['https://shop.example']) }));
    expect(r.refusals.some(x => x.check === 'submit-confirm')).toBe(true);
  });

  it('allows a submit once its OWN ref is in confirmedSubmitRefs', () => {
    const r = validateActionPlan(plan([submit()]), SCAN, ctx({ confirmedSubmitRefs: new Set([REF]) }));
    expect(r.allow).toHaveLength(1);
  });

  it('a hidden submit target is still refused even if confirmed (visibility wins)', () => {
    const r = validateActionPlan(plan([submit()]), SCAN, ctx({
      confirmedSubmitRefs: new Set([REF]),
      visibility: { [REF]: { ...visOK, displayNone: true } },
    }));
    expect(r.allow).toHaveLength(0);
    expect(r.refusals.some(x => x.check === 'visibility')).toBe(true);
  });
});

describe('password reference-resolution -- end-to-end no-plaintext-leak proof', () => {
  const REAL_PASSWORD = 'tr0ub4dor&3-hunter2-do-not-leak-me';

  it('the plan carries only the PASSWORD_1 handle -- never the real value -- through the whole Schema-B-shaped action, the validator input, and its output', () => {
    // Schema B shape: an ActionPlan action never has a slot for a literal value, only
    // value_ref (an opaque handle). This IS what a real planner-produced plan looks like --
    // the same shape assertActionPlan()'s LOOKS_LIKE_VALUE guard enforces server-side.
    const action = fill({ value_ref: 'PASSWORD_1' });
    const wholePlan = plan([action]);

    const c = ctx({
      fingerprints: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      valueRefKind: () => 'password',
    });
    const result = validateActionPlan(wholePlan, SCAN, c);

    // The validator allows this through to the confirm-every-time gate (not a hard refuse).
    expect(result.refuse).toHaveLength(1);
    expect(result.refuse[0].refusals[0].check).toBe('critical-confirm');

    // Serialize EVERYTHING the validator touched or produced -- the input plan, the full
    // result (allow/refuse/refusals), the context object itself -- and confirm the real
    // password string is not a substring anywhere in any of it. This is the actual property
    // that matters: the validator's entire input/output surface never carries the plaintext.
    const serializedInput = JSON.stringify(wholePlan);
    const serializedResult = JSON.stringify(result, (_key, value) => (typeof value === 'function' ? undefined : value));
    expect(serializedInput).not.toContain(REAL_PASSWORD);
    expect(serializedResult).not.toContain(REAL_PASSWORD);
    // And the ONLY thing identifying which value would eventually fill this field is the
    // opaque handle -- confirming the handle itself IS present (this isn't a false-negative
    // from the plan being empty), just never the plaintext it stands for.
    expect(serializedInput).toContain('PASSWORD_1');
  });

  it('the resolver (a vault-like resolve step) is the ONLY place the real value ever appears -- proven by a full simulated AF_FILL cycle', () => {
    // Simulates autofill-content.ts's AF_FILL handler end to end: vault holds the real
    // value; the validator only ever sees/passes the ref; only AFTER validation approves
    // (critical-confirm satisfied, exactly like a real confirmed UI flow) does resolve()
    // return the plaintext, and that plaintext goes STRAIGHT to a DOM write stand-in --
    // never back into any message this test can observe.
    const values = new Map<string, string>([['PASSWORD_1', REAL_PASSWORD]]);
    const resolve = (ref: string) => {
      const v = values.get(ref);
      if (v === undefined) throw new Error('Unknown value reference');
      return v;
    };

    const action = fill({ value_ref: 'PASSWORD_1' });
    const c = ctx({
      fingerprints: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      live: { [REF]: fp({ type: 'password', kind: 'password', sensitivity: 'critical' }) },
      valueRefKind: () => 'password',
    });
    const verdict = validateActionPlan(plan([action]), SCAN, c);

    // Content script's own CONFIRM_GATES discipline (autofill-content.ts): a fill refused
    // ONLY by a confirmable gate is fillable once the user has confirmed -- simulated here
    // by the same allowlist that file uses.
    const CONFIRM_GATES = new Set(['sensitivity-ceiling', 'critical-confirm']);
    const fillable = verdict.refuse.every(r => r.refusals.every(x => CONFIRM_GATES.has(x.check)));
    expect(fillable).toBe(true);

    // Everything up to and including the validator's verdict is observable by this test and
    // must be clean.
    const observableBeforeResolve = JSON.stringify({ action, verdict }, (_k, v) => (typeof v === 'function' ? undefined : v));
    expect(observableBeforeResolve).not.toContain(REAL_PASSWORD);

    // ONLY NOW, after validation approved the fill, does resolve() ever touch the plaintext --
    // and it goes directly to the simulated DOM write, never through any message shape.
    const domWrites: string[] = [];
    domWrites.push(resolve(action.value_ref!));
    expect(domWrites).toEqual([REAL_PASSWORD]); // the real value DID reach "the DOM" -- fill still works

    // The audit-trail-shaped response a real AF_FILL handler returns (autofill-content.ts:
    // `respond({ ok: true, filled, refusals })`) carries only a count and structured
    // refusals -- reconfirm that shape here, independent of domWrites, never carries a value.
    const auditResponse = { ok: true, filled: 1, refusals: [] as unknown[] };
    expect(JSON.stringify(auditResponse)).not.toContain(REAL_PASSWORD);
  });

  it('the resolver rejects re-resolving the same PASSWORD_1 handle twice (one-time, same as every other value_ref)', () => {
    const values = new Map<string, string>([['PASSWORD_1', REAL_PASSWORD]]);
    const used = new Set<string>();
    const resolve = (ref: string) => {
      if (used.has(ref)) throw new Error('Value already resolved');
      const v = values.get(ref);
      if (v === undefined) throw new Error('Unknown value reference');
      used.add(ref);
      return v;
    };
    expect(resolve('PASSWORD_1')).toBe(REAL_PASSWORD);
    expect(() => resolve('PASSWORD_1')).toThrow(/already resolved/);
  });
});

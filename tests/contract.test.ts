import { describe, expect, it } from 'vitest';
import {
  assertSanitizedContext, assertActionPlan, ContractViolation,
  type SanitizedContext, type ActionPlan,
} from '../extension/contract';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

const goodContext = (): SanitizedContext => ({
  schema_version: '1.2.1',
  page_id: UUID_A,
  origin_class: 'cross_origin_form',
  fields: [
    {
      ref: UUID_B, kind: 'email', sensitivity: 'LOW', has_local_value: true, confidence: 0.9,
      resolution_source: 'accessible_name', necessity: 'high', necessity_score: 0.9, disclosure_policy: 'keep', unscored: false,
    },
  ],
  constraints: ['fill', 'focus'],
});

const goodPlan = (): ActionPlan => ({
  schema_version: '1.2.1',
  actions: [{ type: 'fill', ref: UUID_B, value_ref: 'EMAIL_1', rationale: 'email field is empty and a value is held locally', url: null }],
});

describe('SanitizedContext (Schema A)', () => {
  it('accepts a conforming payload', () => {
    expect(() => assertSanitizedContext(goodContext())).not.toThrow();
  });

  it('rejects a missing schema_version', () => {
    const c = goodContext() as unknown as Record<string, unknown>;
    delete c.schema_version;
    expect(() => assertSanitizedContext(c)).toThrow(ContractViolation);
  });

  it('rejects a wrong schema_version', () => {
    expect(() => assertSanitizedContext({ ...goodContext(), schema_version: '2.0.0' })).toThrow(ContractViolation);
  });

  it.each([
    ['a URL', { url: 'https://bank.example/login' }],
    ['an origin', { origin: 'https://bank.example' }],
    ['raw page text', { text: 'Welcome to your account' }],
    ['a screenshot', { screenshot: 'data:image/png;base64,AAAA' }],
    ['a selector', { selector: '#shipping-address' }],
    ['a label string', { label: 'Aadhaar Number' }],
    ['a placeholder string', { placeholder: 'name@mail.com' }],
    ['a field value', { value: 'Ada Lovelace' }],
  ])('rejects an extra key carrying %s', (_name, extra) => {
    expect(() => assertSanitizedContext({ ...goodContext(), ...extra })).toThrow(ContractViolation);
  });

  it('rejects a forbidden extra key nested in a field', () => {
    const c = goodContext();
    (c.fields[0] as unknown as Record<string, unknown>).label = 'Email';
    expect(() => assertSanitizedContext(c)).toThrow(ContractViolation);
  });

  it('rejects an out-of-vocabulary field kind', () => {
    const c = goodContext();
    (c.fields[0] as unknown as Record<string, unknown>).kind = 'aadhaar_number';
    expect(() => assertSanitizedContext(c)).toThrow(ContractViolation);
  });

  it('rejects a non-opaque page_id (looks like a URL)', () => {
    expect(() => assertSanitizedContext({ ...goodContext(), page_id: 'https://bank.example' })).toThrow(ContractViolation);
  });

  it('rejects confidence outside 0..1', () => {
    const c = goodContext();
    c.fields[0].confidence = 1.5;
    expect(() => assertSanitizedContext(c)).toThrow(ContractViolation);
  });

  it('does not mutate or coerce the input', () => {
    const c = goodContext() as unknown as Record<string, unknown>;
    c.constraints = ['fill'];
    const snapshot = JSON.stringify(c);
    assertSanitizedContext(c);
    expect(JSON.stringify(c)).toBe(snapshot);
  });
});

describe('ActionPlan (Schema B)', () => {
  it('accepts a conforming plan', () => {
    expect(() => assertActionPlan(goodPlan())).not.toThrow();
  });

  it('accepts a null value_ref for a non-value action', () => {
    expect(() => assertActionPlan({
      schema_version: '1.2.1',
      actions: [{ type: 'submit', ref: UUID_B, value_ref: null, rationale: 'all required fields are filled', url: null }],
    })).not.toThrow();
  });

  it('accepts a conforming navigate action (ref "*", non-null url)', () => {
    expect(() => assertActionPlan({
      schema_version: '1.2.1',
      actions: [{ type: 'navigate', ref: '*', value_ref: null, rationale: 'go to the confirmed checkout page', url: 'https://shop.example.test/checkout' }],
    })).not.toThrow();
  });

  it('rejects a navigate action with a non-"*" ref', () => {
    expect(() => assertActionPlan({
      schema_version: '1.2.1',
      actions: [{ type: 'navigate', ref: UUID_B, value_ref: null, rationale: 'go to checkout', url: 'https://shop.example.test/checkout' }],
    })).toThrow(ContractViolation);
  });

  it('rejects a navigate action with a null url', () => {
    expect(() => assertActionPlan({
      schema_version: '1.2.1',
      actions: [{ type: 'navigate', ref: '*', value_ref: null, rationale: 'go to checkout', url: null }],
    })).toThrow(ContractViolation);
  });

  it('rejects a non-navigate action carrying a non-null url', () => {
    const p = goodPlan();
    (p.actions[0] as unknown as Record<string, unknown>).url = 'https://evil.example.test';
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('rejects an action carrying a literal value property', () => {
    const p = goodPlan();
    (p.actions[0] as unknown as Record<string, unknown>).value = '221B Baker Street';
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('rejects a value_ref that is a literal email', () => {
    const p = goodPlan();
    p.actions[0].value_ref = 'ada@example.com';
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('rejects a value_ref that is a literal number run', () => {
    const p = goodPlan();
    p.actions[0].value_ref = '9876543210';
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('accepts PASSWORD_1 as a conforming reference handle (never a literal value)', () => {
    const p = goodPlan();
    p.actions[0].value_ref = 'PASSWORD_1';
    expect(() => assertActionPlan(p)).not.toThrow();
  });

  it('rejects a value_ref shaped like a real password containing an @ (LOOKS_LIKE_VALUE catches this shape)', () => {
    const p = goodPlan();
    p.actions[0].value_ref = 'Str0ngP@ss'; // the '@' trips the same literal-value heuristic emails/handles do
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('a real-looking password value_ref is rejected by the base pattern (^[A-Z][A-Z0-9_]*_[0-9]+$), independent of the extra LOOKS_LIKE_VALUE heuristic', () => {
    // Schema-shape guarantee, stronger than it first looks: value_ref's JSON-schema `pattern`
    // requires UPPERCASE_WORDS_N (letters/digits/underscore, ending _<digits>) -- an ordinary
    // password like "mypassword123" (lowercase, no such shape) fails this FIRST, before
    // LOOKS_LIKE_VALUE's extra @/digit-run/whitespace check even runs. The two guards are
    // layered: the base pattern rejects almost anything that isn't actually REF_STYLE_N;
    // LOOKS_LIKE_VALUE additionally catches a value that HAPPENS to be shaped like a valid ref
    // (e.g. "PASSWORD1_2" containing digits) but still looks like real content. Together they
    // make it very hard for a resolved value to ever pass as value_ref -- but the actual,
    // structural guarantee is still upstream: the planner/resolver discipline covered in
    // tests/local-validator.test.ts's "no-plaintext-leak proof" suite -- the vault only ever
    // hands a resolved value to a DOM write, post-validation, never back into any message.
    const p = goodPlan();
    p.actions[0].value_ref = 'mypassword123';
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('rejects an unknown action type', () => {
    const p = goodPlan();
    (p.actions[0] as unknown as Record<string, unknown>).type = 'download'; // never implemented, out of scope
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('rejects a rationale over the length cap', () => {
    const p = goodPlan();
    p.actions[0].rationale = 'x'.repeat(201);
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });
});

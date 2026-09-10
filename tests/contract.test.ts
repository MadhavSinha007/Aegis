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
  actions: [{ type: 'fill', ref: UUID_B, value_ref: 'EMAIL_1', rationale: 'email field is empty and a value is held locally' }],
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
      actions: [{ type: 'submit', ref: UUID_B, value_ref: null, rationale: 'all required fields are filled' }],
    })).not.toThrow();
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

  it('rejects an unknown action type', () => {
    const p = goodPlan();
    (p.actions[0] as unknown as Record<string, unknown>).type = 'navigate';
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });

  it('rejects a rationale over the length cap', () => {
    const p = goodPlan();
    p.actions[0].rationale = 'x'.repeat(201);
    expect(() => assertActionPlan(p)).toThrow(ContractViolation);
  });
});

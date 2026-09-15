import { describe, expect, it } from 'vitest';
import { buildSchemaAFromAutofill, type DiscoveredField } from '../extension/schema-a-from-autofill';
import { assertSanitizedContext } from '../extension/contract';

const PAGE = '11111111-1111-4111-8111-111111111111';
const ref = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`.slice(0, 36);

const F = (o: Partial<DiscoveredField>): DiscoveredField => ({
  ref: ref(2), kind: 'email', state: 'empty', hasLocalValue: true,
  inTargetForm: true, inViewport: true, ...o,
});

describe('buildSchemaAFromAutofill', () => {
  it('produces a contract-valid SanitizedContext', () => {
    const { context } = buildSchemaAFromAutofill([F({})], PAGE, 'same_origin_form');
    expect(() => assertSanitizedContext(context)).not.toThrow();
    expect(context.schema_version).toBe('1.2.1');
    expect(context.page_id).toBe(PAGE);
    expect(context.constraints).toEqual(['fill']);
  });

  it('maps autofill kinds to the contract FieldKind enum', () => {
    const { context } = buildSchemaAFromAutofill([
      F({ ref: ref(2), kind: 'email' }),
      F({ ref: ref(3), kind: 'given-name' }),
      F({ ref: ref(4), kind: 'address-line1' }),
      F({ ref: ref(5), kind: 'postal-code' }),
      F({ ref: ref(6), kind: 'coordinate' }),
    ], PAGE, 'same_origin_form');
    const byRef = new Map(context.fields.map(f => [f.ref, f.kind]));
    expect(byRef.get(ref(2))).toBe('email');
    expect(byRef.get(ref(3))).toBe('given_name');
    expect(byRef.get(ref(4))).toBe('street_address');
    expect(byRef.get(ref(5))).toBe('postal_code');
    expect(byRef.get(ref(6))).toBe('coordinate');
  });

  it('tiers sensitivity: identifying kinds HIGH, country/org LOW', () => {
    const { context } = buildSchemaAFromAutofill([
      F({ ref: ref(2), kind: 'email' }),
      F({ ref: ref(3), kind: 'country-name' }),
      F({ ref: ref(4), kind: 'organization' }),
    ], PAGE, 'same_origin_form');
    const s = new Map(context.fields.map(f => [f.ref, f.sensitivity]));
    expect(s.get(ref(2))).toBe('HIGH');
    expect(s.get(ref(3))).toBe('LOW');
    expect(s.get(ref(4))).toBe('LOW');
  });

  it('preserves an organization-defined severity override', () => {
    const { context } = buildSchemaAFromAutofill([
      F({ kind: 'org-defined', sensitivity: 'critical' }),
    ], PAGE, 'same_origin_form');
    expect(context.fields[0].sensitivity).toBe('CRITICAL');
  });

  it('a HIGH field in the target form with a stored value -> ABSTRACT (kept)', () => {
    const { context } = buildSchemaAFromAutofill(
      [F({ kind: 'email', inTargetForm: true, inViewport: true, hasLocalValue: true })],
      PAGE, 'same_origin_form',
    );
    expect(context.fields).toHaveLength(1);
    expect(context.fields[0].disclosure_policy).toBe('abstract');
    expect(context.fields[0].necessity).toBe('high');
  });

  it('a HIGH field OUTSIDE the target form -> REMOVE (structurally absent, in reasoning only)', () => {
    const { context, reasoning } = buildSchemaAFromAutofill([
      F({ ref: ref(2), kind: 'email', inTargetForm: true }),
      F({ ref: ref(3), kind: 'tel', inTargetForm: false }),   // an unrelated phone field elsewhere
    ], PAGE, 'unknown');
    expect(context.fields.map(f => f.ref)).toContain(ref(2));
    expect(context.fields.map(f => f.ref)).not.toContain(ref(3));
    expect(JSON.stringify(context)).not.toContain(ref(3));
    const dropped = reasoning.find(r => r.ref === ref(3));
    expect(dropped?.disclosure).toBe('remove');
  });

  it('a LOW field is KEPT regardless of necessity', () => {
    const { context } = buildSchemaAFromAutofill(
      [F({ kind: 'country-name', inTargetForm: false, hasLocalValue: false })],
      PAGE, 'unknown',
    );
    expect(context.fields).toHaveLength(1);
    expect(context.fields[0].disclosure_policy).toBe('keep');
  });

  it('never emits a label, placeholder, value, or raw kind string outside the enum', () => {
    const { context } = buildSchemaAFromAutofill([F({ kind: 'email' })], PAGE, 'same_origin_form');
    const json = JSON.stringify(context);
    expect(json).not.toMatch(/email@|placeholder|aria-|http|Full name/);
    // every field.kind is a contract enum value
    for (const f of context.fields) {
      expect(['given_name', 'family_name', 'full_name', 'email', 'phone', 'street_address',
        'address_line2', 'city', 'region', 'postal_code', 'country', 'organization',
        'coordinate', 'org_defined']).toContain(f.kind);
    }
  });

  it('reasoning covers every discovered field including removed ones', () => {
    const { reasoning } = buildSchemaAFromAutofill([
      F({ ref: ref(2), kind: 'email', inTargetForm: true }),
      F({ ref: ref(3), kind: 'tel', inTargetForm: false }),
    ], PAGE, 'unknown');
    expect(reasoning.map(r => r.ref).sort()).toEqual([ref(2), ref(3)].sort());
    for (const r of reasoning) {
      expect(typeof r.necessityScore).toBe('number');
      expect(r.why.length).toBeGreaterThan(0);
    }
  });
});

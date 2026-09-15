import { describe, expect, it } from 'vitest';
import { buildSchemaAFromAutofill } from '../extension/schema-a-from-autofill';
import { assertActionPlan } from '../extension/contract';
import { validateActionPlan, type FieldFingerprint, type ValidationContext } from '../extension/local-validator';
import { AutofillVault } from '../extension/autofill-vault';

const PAGE = '11111111-1111-4111-8111-111111111111';
const REF = '22222222-2222-4222-8222-222222222222';
const RAW = '12.9715987, 77.5945660';

describe('coordinate full loop', () => {
  it('keeps the literal local until a validated COORD_1 handle resolves once', () => {
    const vault = new AutofillVault([['COORD_1', RAW]]);
    const { context } = buildSchemaAFromAutofill([{
      ref: REF, kind: 'coordinate', state: 'empty', hasLocalValue: true,
      inTargetForm: true, inViewport: true,
    }], PAGE, 'same_origin_form');
    expect(JSON.stringify(context)).not.toContain(RAW);
    expect(context.fields[0]).toMatchObject({ kind: 'coordinate', sensitivity: 'HIGH', has_local_value: true });

    const plan = { schema_version: '1.2.1' as const, actions: [
      { type: 'fill' as const, ref: REF, value_ref: 'COORD_1', rationale: 'coordinate field', url: null },
    ] };
    expect(() => assertActionPlan(plan)).not.toThrow();
    expect(JSON.stringify(plan)).not.toContain(RAW);

    const fingerprint: FieldFingerprint = {
      ref: REF, tag: 'input', type: 'text', nameAttr: 'location', formPath: 'form#f/0',
      rect: [10, 10, 200, 30], kind: 'coordinate', sensitivity: 'high',
    };
    const ctx: ValidationContext = {
      scanId: PAGE, pageOrigin: 'https://fixture.example', fingerprints: { [REF]: fingerprint },
      live: { [REF]: fingerprint }, visibility: { [REF]: { displayNone: false, visibilityHidden: false,
        opacityNearZero: false, zeroSize: false, offscreen: false, centerCovered: false } },
      formActionOrigin: { [REF]: null }, valueRefKind: valueRef => valueRef === 'COORD_1' ? 'coordinate' : 'unknown',
      confirmedHighOrigins: new Set(['https://fixture.example']), confirmedNavigationUrls: new Set(),
      allowlistedNavigationUrls: new Set(), confirmedSubmitRefs: new Set(),
    };
    expect(validateActionPlan(plan, PAGE, ctx).allow).toHaveLength(1);
    expect(vault.resolve('COORD_1')).toBe(RAW);
    expect(() => vault.resolve('COORD_1')).toThrow(/already resolved/i);
  });
});

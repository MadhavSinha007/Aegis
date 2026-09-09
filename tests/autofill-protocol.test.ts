import { describe, expect, it } from 'vitest';
import {
  buildAutofillPayload, parseAutofillPlan, REF_FOR_KIND,
  type AutofillControl, type FieldKind,
} from '../extension/autofill-protocol';

const uuid = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

const controls: AutofillControl[] = [
  { target: uuid(10), fieldKind: 'given-name', state: 'empty' },
  { target: uuid(11), fieldKind: 'email', state: 'empty' },
  { target: uuid(12), fieldKind: 'tel', state: 'filled' },
];
const availableKinds: FieldKind[] = ['given-name', 'email', 'tel'];

const base = { taskId: uuid(1), observationId: uuid(2), pageKind: 'checkout' as const, controls, availableKinds, textPixels: 40 };

describe('buildAutofillPayload', () => {
  it('builds a schema-valid protocol-3 request with capabilities from the available kinds', () => {
    const req = buildAutofillPayload(base);
    expect(req.protocol).toBe(3);
    expect(req.scene.goal).toBe('fill-personal-fields');
    expect(req.scene.controls).toHaveLength(3);
    expect(req.scene.privateCapabilities.map(c => c.valueRef).sort()).toEqual(
      ['EMAIL_1', 'GIVEN_NAME_1', 'TEL_1'],
    );
    expect(req.scene.localVision).toEqual({
      status: 'passed', textPresence: 'detected', preview: 'local-only-best-effort',
      pixelsShared: false, ocrTextShared: false,
    });
  });

  it('carries no page text — serialization is ids/enums/booleans only', () => {
    const s = JSON.stringify(buildAutofillPayload(base));
    expect(s).not.toMatch(/[a-z]{2,}@|street|http|John|Smith/i);
  });

  it("reports text presence honestly from the vision pixel count", () => {
    expect(buildAutofillPayload({ ...base, textPixels: 0 }).scene.localVision.textPresence).toBe('not-detected');
  });

  it('rejects an empty control list and a negative vision count', () => {
    expect(() => buildAutofillPayload({ ...base, controls: [] })).toThrow();
    expect(() => buildAutofillPayload({ ...base, textPixels: -1 })).toThrow();
  });

  it('de-duplicates repeated available kinds', () => {
    const req = buildAutofillPayload({ ...base, availableKinds: ['email', 'email', 'given-name'] });
    expect(req.scene.privateCapabilities).toHaveLength(2);
  });
});

describe('parseAutofillPlan', () => {
  const plan = (actions: unknown[]) => ({
    protocol: 3, planId: uuid(3), taskId: uuid(1), observationId: uuid(2), actions,
  });
  const fill = (target: string, valueRef: string) => ({ action: 'fill', actionId: uuid(9), target, valueRef });

  it('accepts actions that name an offered empty control with the right ref', () => {
    const actions = parseAutofillPlan(
      plan([fill(uuid(10), 'GIVEN_NAME_1'), fill(uuid(11), 'EMAIL_1')]), controls, availableKinds,
    );
    expect(actions).toHaveLength(2);
  });

  it('rejects an unknown target', () => {
    expect(() => parseAutofillPlan(plan([fill(uuid(99), 'GIVEN_NAME_1')]), controls, availableKinds)).toThrow(/unknown target/);
  });

  it('rejects filling a non-empty control', () => {
    expect(() => parseAutofillPlan(plan([fill(uuid(12), 'TEL_1')]), controls, availableKinds)).toThrow(/non-empty/);
  });

  it('rejects a ref paired with the wrong field kind', () => {
    expect(() => parseAutofillPlan(plan([fill(uuid(10), 'EMAIL_1')]), controls, availableKinds)).toThrow(/wrong field kind/);
  });

  it('rejects a capability that was not offered', () => {
    expect(() => parseAutofillPlan(plan([fill(uuid(11), 'EMAIL_1')]), controls, ['given-name'])).toThrow(/unavailable/);
  });

  it('rejects filling one target twice', () => {
    expect(() => parseAutofillPlan(
      plan([fill(uuid(10), 'GIVEN_NAME_1'), fill(uuid(10), 'GIVEN_NAME_1')]), controls, availableKinds,
    )).toThrow(/twice/);
  });

  it('rejects a structurally invalid plan', () => {
    expect(() => parseAutofillPlan({ protocol: 3, actions: 'nope' }, controls, availableKinds)).toThrow(/Invalid autofill plan/);
    expect(() => parseAutofillPlan(plan([{ action: 'submit', actionId: uuid(9), target: uuid(10), valueRef: 'GIVEN_NAME_1' }]), controls, availableKinds)).toThrow();
  });

  it('accepts an empty action list (nothing to fill)', () => {
    expect(parseAutofillPlan(plan([]), controls, availableKinds)).toEqual([]);
  });
});

describe('REF_FOR_KIND', () => {
  it('is a bijection kind <-> ref', () => {
    const refs = Object.values(REF_FOR_KIND);
    expect(new Set(refs).size).toBe(refs.length);
  });
});

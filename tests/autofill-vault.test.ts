import { describe, expect, it, vi } from 'vitest';
import { AutofillVault } from '../extension/autofill-vault';
import { REF_FOR_KIND, type ValueRef } from '../extension/autofill-protocol';

const inverse = Object.fromEntries(Object.entries(REF_FOR_KIND).map(([k, v]) => [v, k])) as Record<ValueRef, string>;
const kindOf = (r: ValueRef) => inverse[r];

describe('AutofillVault', () => {
  it('keeps only non-empty string values and reports their kinds', () => {
    const v = new AutofillVault([
      ['GIVEN_NAME_1', 'Ada'], ['EMAIL_1', '  '], ['TEL_1', ''], ['ADDRESS_LEVEL2_1', 'London'],
    ]);
    expect(v.availableKinds(kindOf).sort()).toEqual(['address-level2', 'given-name']);
    expect(v.has('EMAIL_1')).toBe(false);
  });

  it('resolves a ref exactly once', () => {
    const v = new AutofillVault([['GIVEN_NAME_1', 'Ada']]);
    expect(v.resolve('GIVEN_NAME_1')).toBe('Ada');
    expect(() => v.resolve('GIVEN_NAME_1')).toThrow(/already resolved/);
    expect(v.has('GIVEN_NAME_1')).toBe(false);
  });

  it('rejects an unknown ref', () => {
    const v = new AutofillVault([['GIVEN_NAME_1', 'Ada']]);
    expect(() => v.resolve('EMAIL_1')).toThrow(/Unknown value reference/);
  });

  it('expires', () => {
    vi.useFakeTimers();
    const v = new AutofillVault([['GIVEN_NAME_1', 'Ada']], 1000);
    vi.advanceTimersByTime(1001);
    expect(() => v.resolve('GIVEN_NAME_1')).toThrow(/expired/);
    vi.useRealTimers();
  });

  it('clear() wipes values and blocks further resolution', () => {
    const v = new AutofillVault([['GIVEN_NAME_1', 'Ada']]);
    v.clear();
    expect(v.availableKinds(kindOf)).toEqual([]);
    expect(() => v.resolve('GIVEN_NAME_1')).toThrow();
  });
});

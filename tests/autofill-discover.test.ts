import { describe, expect, it } from 'vitest';
import { classifyField, isKnownKind, type FieldSignals } from '../extension/autofill-discover';

const sig = (o: Partial<FieldSignals>): FieldSignals =>
  ({ tag: 'input', type: 'text', autocomplete: '', name: '', label: '', ...o });

describe('classifyField — autocomplete tokens win', () => {
  it('maps standard detail tokens, ignoring section/shipping prefixes', () => {
    expect(classifyField(sig({ autocomplete: 'given-name' }))).toBe('given-name');
    expect(classifyField(sig({ autocomplete: 'shipping family-name' }))).toBe('family-name');
    expect(classifyField(sig({ autocomplete: 'section-a billing email' }))).toBe('email');
    expect(classifyField(sig({ autocomplete: 'shipping street-address', tag: 'textarea', type: '' }))).toBe('address-line1');
    expect(classifyField(sig({ autocomplete: 'address-line2' }))).toBe('address-line2');
    expect(classifyField(sig({ autocomplete: 'address-level2' }))).toBe('address-level2');
    expect(classifyField(sig({ autocomplete: 'address-level1' }))).toBe('address-level1');
    expect(classifyField(sig({ autocomplete: 'postal-code' }))).toBe('postal-code');
    expect(classifyField(sig({ autocomplete: 'country' }))).toBe('country-name');
    expect(classifyField(sig({ autocomplete: 'tel-national' }))).toBe('tel');
  });

  it('never treats a password or opted-out field as fillable', () => {
    expect(classifyField(sig({ autocomplete: 'new-password' }))).toBeNull();
    expect(classifyField(sig({ autocomplete: 'current-password' }))).toBeNull();
    expect(classifyField(sig({ autocomplete: 'off', name: 'email' }))).toBeNull();
    expect(classifyField(sig({ type: 'password', name: 'pwd' }))).toBeNull();
  });
});

describe('classifyField — fallbacks when no autocomplete token', () => {
  it('uses input type', () => {
    expect(classifyField(sig({ type: 'email' }))).toBe('email');
    expect(classifyField(sig({ type: 'tel' }))).toBe('tel');
  });

  it('uses conservative name/label heuristics', () => {
    expect(classifyField(sig({ name: 'first_name' }))).toBe('given-name');
    expect(classifyField(sig({ label: 'last name' }))).toBe('family-name');
    expect(classifyField(sig({ name: 'user_email' }))).toBe('email');
    expect(classifyField(sig({ label: 'mobile number' }))).toBe('tel');
    expect(classifyField(sig({ name: 'addr1', label: 'street address' }))).toBe('address-line1');
    expect(classifyField(sig({ label: 'apartment / suite' }))).toBe('address-line2');
    expect(classifyField(sig({ name: 'town' }))).toBe('address-level2');
    expect(classifyField(sig({ label: 'state / province' }))).toBe('address-level1');
    expect(classifyField(sig({ name: 'zip' }))).toBe('postal-code');
    expect(classifyField(sig({ label: 'company name' }))).toBe('organization');
  });

  it('returns null for an unremarkable text field and for selects', () => {
    expect(classifyField(sig({ name: 'coupon', label: 'promo code' }))).toBeNull();
    expect(classifyField(sig({ tag: 'select', type: '', autocomplete: 'country' }))).toBeNull();
    expect(classifyField(sig({ type: 'number', name: 'quantity' }))).toBeNull();
  });
});

describe('isKnownKind', () => {
  it('gates on the closed field-kind set', () => {
    expect(isKnownKind('email')).toBe(true);
    expect(isKnownKind('ssn')).toBe(false);
  });
});

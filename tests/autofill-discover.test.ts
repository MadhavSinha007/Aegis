import { describe, expect, it } from 'vitest';
import { classifyField, isKnownKind, type FieldSignals } from '../extension/autofill-discover';

const sig = (o: Partial<FieldSignals>): FieldSignals =>
  ({ tag: 'input', type: 'text', autocomplete: '', name: '', label: '', placeholder: '', ...o });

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
    expect(classifyField(sig({ name: 'landing_coordinates', label: 'Latitude / Longitude' }))).toBe('coordinate');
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

  it('reads placeholder / title text too', () => {
    expect(classifyField(sig({ placeholder: 'e-mail address' }))).toBe('email');
    expect(classifyField(sig({ placeholder: 'mobile no.' }))).toBe('tel');
    expect(classifyField(sig({ label: '', name: 'q42', placeholder: 'enter your city' }))).toBe('address-level2');
  });

  it('handles forms with no autocomplete but a labelled question (Google-Forms style)', () => {
    expect(classifyField(sig({ name: 'entry.123', label: 'name *' }))).toBe('name');
    expect(classifyField(sig({ name: 'entry.456', label: 'email *' }))).toBe('email');
    expect(classifyField(sig({ name: 'entry.789', label: 'phone number' }))).toBe('tel');
  });

  it("rejects another person's name/contact (father, spouse, nominee, emergency contact)", () => {
    expect(classifyField(sig({ label: "father's name", name: 'fatherName' }))).toBeNull();
    expect(classifyField(sig({ label: 'mother name' }))).toBeNull();
    expect(classifyField(sig({ label: 'spouse / guardian name' }))).toBeNull();
    expect(classifyField(sig({ label: 'nominee full name' }))).toBeNull();
    expect(classifyField(sig({ type: 'tel', label: 'emergency contact number' }))).toBeNull();
    expect(classifyField(sig({ type: 'email', label: "father's email" }))).toBeNull();
    // the applicant's own fields still classify
    expect(classifyField(sig({ label: 'your name' }))).toBe('name');
    expect(classifyField(sig({ label: 'mobile number' }))).toBe('tel');
  });

  it('rejects login / OTP / payment / search fields even when a weak rule would match', () => {
    expect(classifyField(sig({ name: 'username', label: 'user name' }))).toBeNull();
    expect(classifyField(sig({ type: 'email', name: 'login', label: 'email or username' }))).toBeNull();
    expect(classifyField(sig({ label: 'name on card', name: 'cc-name' }))).toBeNull();
    expect(classifyField(sig({ label: 'one-time code', name: 'otp' }))).toBeNull();
    expect(classifyField(sig({ name: 'coupon', label: 'promo code' }))).toBeNull();
    expect(classifyField(sig({ name: 'q', placeholder: 'Search' }))).toBeNull();
  });

  describe('selects', () => {
    const s = (o: Partial<FieldSignals>) => sig({ tag: 'select', type: '', ...o });
    it('classifies a country / state select', () => {
      expect(classifyField(s({ autocomplete: 'country' }))).toBe('country-name');
      expect(classifyField(s({ name: 'country' }))).toBe('country-name');
      expect(classifyField(s({ label: 'state / province' }))).toBe('address-level1');
    });
    it('never treats a select as a free-text name/email/etc', () => {
      expect(classifyField(s({ name: 'title', label: 'salutation' }))).toBeNull();
      expect(classifyField(s({ autocomplete: 'email' }))).toBeNull();
      expect(classifyField(s({ label: 'full name' }))).toBeNull();
    });
  });

  it('returns null for a number input and an unremarkable text field', () => {
    expect(classifyField(sig({ type: 'number', name: 'quantity' }))).toBeNull();
    expect(classifyField(sig({ name: 'nickname_pet', label: "pet's nickname" }))).toBeNull();
  });
});

describe('isKnownKind', () => {
  it('gates on the closed field-kind set', () => {
    expect(isKnownKind('email')).toBe(true);
    expect(isKnownKind('ssn')).toBe(false);
  });
});

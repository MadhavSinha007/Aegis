import { describe, expect, it } from 'vitest';
import {
  resolveFieldKind, contentEvidenceToSensitivity, decideSensitivity, sensitivityForKind,
  CONFIDENCE_FLOOR,
  type FieldKindSignals, type ContentEvidence,
} from '../extension/field-signals';

const sig = (o: Partial<FieldKindSignals>): FieldKindSignals => ({
  tag: 'input', type: 'text', autocomplete: '', nameId: '', accessibleName: '',
  accessibleNameCrossedBoundary: false, placeholder: '', visualLabel: '', authorMarked: false,
  ...o,
});

describe('Signal 1 — resolveFieldKind cascade', () => {
  it('Tier 1: autocomplete spec token wins with top confidence', () => {
    const r = resolveFieldKind(sig({ autocomplete: 'shipping street-address', nameId: 'random' }));
    expect(r).toMatchObject({ kind: 'address-line1', tier: 1, source: 'autocomplete' });
    expect(r.confidence).toBeGreaterThan(0.9);
  });

  it('Tier 1: cc-number -> card-number (HIGH kind), one-time-code -> otp', () => {
    expect(resolveFieldKind(sig({ autocomplete: 'cc-number' })).kind).toBe('card-number');
    expect(resolveFieldKind(sig({ autocomplete: 'one-time-code' })).kind).toBe('otp');
  });

  it('Tier 2: input type=password with no other signal', () => {
    const r = resolveFieldKind(sig({ type: 'password', nameId: 'pwd' }));
    expect(r).toMatchObject({ kind: 'password', tier: 2 });
  });

  it('Tier 2: label phrase beats a name/id fragment', () => {
    const r = resolveFieldKind(sig({ nameId: 'txt1', accessibleName: 'Email Address' }));
    expect(r).toMatchObject({ kind: 'email', tier: 2, source: 'attributes' });
  });

  it('Tier 2: name/id fragment when there is no usable label', () => {
    const r = resolveFieldKind(sig({ nameId: 'ddlState ctl00' }));
    expect(r).toMatchObject({ kind: 'address-level1', tier: 2 });
    expect(r.confidence).toBeLessThan(0.75);
  });

  it('Tier 2: Hindi/Devanagari labels resolve', () => {
    expect(resolveFieldKind(sig({ accessibleName: 'आधार संख्या' })).kind).toBe('aadhaar');
    expect(resolveFieldKind(sig({ accessibleName: 'मोबाइल नंबर' })).kind).toBe('tel');
    expect(resolveFieldKind(sig({ accessibleName: 'पिता का नाम' })).kind).toBe('name');
    expect(resolveFieldKind(sig({ accessibleName: 'पिन कोड' })).kind).toBe('postal-code');
  });

  it('Tier 3: a label that required crossing a shadow/iframe boundary is tier 3', () => {
    const r = resolveFieldKind(sig({ accessibleName: 'Card number', accessibleNameCrossedBoundary: true }));
    expect(r).toMatchObject({ kind: 'card-number', tier: 3, source: 'accessible_name' });
  });

  it('Tier 4: OCR visual-proximity label when no DOM label exists', () => {
    const r = resolveFieldKind(sig({ nameId: 'f0', visualLabel: 'Passport No.' }));
    expect(r).toMatchObject({ kind: 'passport', tier: 4, source: 'visual' });
    expect(r.confidence).toBeLessThan(0.5);
  });

  it('Tier 5: nothing resolves -> unknown at confidence 0', () => {
    const r = resolveFieldKind(sig({ nameId: 'field_42' }));
    expect(r).toMatchObject({ kind: 'unknown', tier: 5, confidence: 0, source: 'unresolved' });
  });

  it('benign fields are positively classified as benign kinds (NOT unknown -> HIGH floor)', () => {
    // The debug of "everything defaults to HIGH" traced to this: a search / captcha /
    // quantity field used to fall through to unresolved and get floored. Now it resolves
    // to a recognised-and-benign kind at tier 2, sensitivity NONE, no floor.
    expect(resolveFieldKind(sig({ accessibleName: 'Search the site' })).kind).toBe('search');
    expect(resolveFieldKind(sig({ accessibleName: 'Enter CAPTCHA' })).kind).toBe('captcha');
    expect(resolveFieldKind(sig({ nameId: 'quantity' })).kind).toBe('quantity');
    expect(resolveFieldKind(sig({ accessibleName: 'Coupon code' })).kind).toBe('promo-code');
    expect(resolveFieldKind(sig({ accessibleName: 'Order Number' })).kind).toBe('reference-number');
    expect(resolveFieldKind(sig({ accessibleName: 'Subscribe to our newsletter' })).kind).toBe('toggle');
  });

  it('a login identifier (username / NetID / student id) is HIGH `username`, NOT unknown/benign', () => {
    // On a login form the username identifies you and pairs with the password. It must never
    // be treated as "not personal data" (the old NEGATIVE list did exactly that).
    for (const label of ['Username', 'User ID', 'NetID', 'Login ID', "NetID (without '@srmist.edu.in')", 'Student ID', 'Employee ID']) {
      const r = resolveFieldKind(sig({ accessibleName: label }));
      expect(r.kind).toBe('username');
      expect(sensitivityForKind(r.kind)).toBe('high');
    }
    expect(resolveFieldKind(sig({ autocomplete: 'username' })).kind).toBe('username');
    // it is HIGH, not CRITICAL -- fillable with per-origin confirmation, unlike the password.
    expect(sensitivityForKind('username')).toBe('high');
  });
});

describe('Signal 2 — content evidence', () => {
  const ev = (o: Partial<ContentEvidence>): ContentEvidence =>
    ({ entityType: null, score: 0, checksumPassed: false, ...o });

  it('a checksum-passing identity number is CRITICAL by construction', () => {
    expect(contentEvidenceToSensitivity(ev({ entityType: 'IN_AADHAAR', checksumPassed: true, score: 1 }))).toBe('critical');
  });
  it('identity / payment entities are CRITICAL', () => {
    expect(contentEvidenceToSensitivity(ev({ entityType: 'IN_PAN', score: 0.6 }))).toBe('critical');
    expect(contentEvidenceToSensitivity(ev({ entityType: 'CREDIT_CARD', score: 0.9 }))).toBe('critical');
    expect(contentEvidenceToSensitivity(ev({ entityType: 'IN_IFSC', score: 0.6 }))).toBe('critical');
  });
  it('ordinary identifying PII (email, mobile, name, address) is HIGH', () => {
    expect(contentEvidenceToSensitivity(ev({ entityType: 'EMAIL_ADDRESS', score: 0.8 }))).toBe('high');
    expect(contentEvidenceToSensitivity(ev({ entityType: 'IN_MOBILE', score: 0.5 }))).toBe('high');
    expect(contentEvidenceToSensitivity(ev({ entityType: 'PERSON', score: 0.85 }))).toBe('high');
  });
  it('no entity -> none', () => {
    expect(contentEvidenceToSensitivity(null)).toBe('none');
    expect(contentEvidenceToSensitivity(ev({}))).toBe('none');
  });
});

describe('COMBINE — decideSensitivity', () => {
  const known = (kind: Parameters<typeof sensitivityForKind>[0]) =>
    resolveFieldKind(sig({ autocomplete: kind === 'email' ? 'email' : kind === 'tel' ? 'tel' : 'name' }));

  it('content CRITICAL overrides a lower kind — never averaged down', () => {
    const kind = resolveFieldKind(sig({ accessibleName: 'Reference number' })); // -> reference-number, none
    const content: ContentEvidence = { entityType: 'IN_AADHAAR', checksumPassed: true, score: 1 };
    const d = decideSensitivity(kind, content);
    expect(d.level).toBe('critical');
    expect(d.contributors.some(c => c.signal === 'content' && c.level === 'critical')).toBe(true);
  });

  it('a checksum-passing Aadhaar beats a wrong "name" label -> CRITICAL', () => {
    const kind = resolveFieldKind(sig({ autocomplete: 'name' })); // says name -> high
    const d = decideSensitivity(kind, { entityType: 'IN_AADHAAR', checksumPassed: true, score: 1 });
    expect(d.level).toBe('critical');
  });

  it('unknown kind floors to HIGH even with no content signal', () => {
    const d = decideSensitivity(resolveFieldKind(sig({ nameId: 'field_42' })), null);
    expect(d.level).toBe('high');
    expect(d.contributors.some(c => c.signal === 'floor')).toBe(true);
  });

  it('low-confidence resolution (tier 4 visual) floors to HIGH', () => {
    const kind = resolveFieldKind(sig({ nameId: 'f0', visualLabel: 'City' }));
    expect(kind.confidence).toBeLessThan(CONFIDENCE_FLOOR);
    const d = decideSensitivity(kind, null);
    expect(d.level).toBe('high');
  });

  it('email resolves HIGH from its kind alone, no floor', () => {
    const d = decideSensitivity(resolveFieldKind(sig({ autocomplete: 'email' })), null);
    expect(d.level).toBe('high');
    expect(d.contributors.some(c => c.signal === 'floor')).toBe(false);
  });

  it('a genuinely LOW kind (country) with no content stays LOW', () => {
    const d = decideSensitivity(resolveFieldKind(sig({ autocomplete: 'country-name' })), null);
    expect(d.level).toBe('low');
  });

  it('a card-number kind is CRITICAL', () => {
    const d = decideSensitivity(resolveFieldKind(sig({ autocomplete: 'cc-number' })), null);
    expect(d.level).toBe('critical');
  });

  it('every decision reports its contributors with a why', () => {
    const d = decideSensitivity(resolveFieldKind(sig({ autocomplete: 'email' })),
      { entityType: 'EMAIL_ADDRESS', score: 0.85, checksumPassed: false });
    expect(d.contributors.length).toBeGreaterThanOrEqual(2);
    for (const c of d.contributors) {
      expect(c).toHaveProperty('signal');
      expect(c).toHaveProperty('level');
      expect(typeof c.why).toBe('string');
      expect(c.why.length).toBeGreaterThan(0);
    }
  });

  it('author-marked forces HIGH', () => {
    const d = decideSensitivity(resolveFieldKind(sig({ autocomplete: 'email' })), null, { authorMarked: true });
    expect(d.level).toBe('high');
  });
});

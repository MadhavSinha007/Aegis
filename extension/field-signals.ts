/**
 * Layered, evidence-ranked field sensitivity.
 *
 * Two independent signal sources, combined so the higher-sensitivity one always wins:
 *
 *   SIGNAL 1  resolveFieldKind()  -- a confidence-ranked cascade. Each tier reports
 *             { kind, confidence, tier, source }; a lower tier runs only if every higher one
 *             failed to resolve.
 *               T1 autocomplete spec token   (highest trust)
 *               T2 type + name/id + label/placeholder phrase match
 *               T3 accessible name (incl. shadow DOM / same-origin iframe resolution)
 *               T4 OCR visual-proximity label (no DOM-linked label at all)
 *               T5 unresolved -> 'unknown'
 *
 *   SIGNAL 2  contentEvidenceToSensitivity()  -- what an actual candidate value looks like,
 *             from Presidio + the India recognisers (Aadhaar/Verhoeff, PAN, GST, IFSC,
 *             mobile, voter, passport). Regex/checksum, not label based. Trusted MORE than
 *             Signal 1 on disagreement.
 *
 * COMBINE  decideSensitivity():
 *   - level = max(kind-based, content-based). Never averaged down.
 *   - kind === 'unknown' OR combined confidence < CONFIDENCE_FLOOR  ->  level floored to HIGH.
 *     An unresolved field is sensitive until proven otherwise; guessing safe on an unknown
 *     field is the dangerous failure, guessing sensitive costs one confirmation.
 *   - every decision carries `contributors`: which signal(s) fired and why.
 *
 * Pure module: no DOM, no chrome, no network. The DOM-heavy parts (walking shadow roots /
 * iframes for an accessible name, OCR proximity) happen in the caller, which passes the
 * resolved strings in. Unit-tested in tests/field-signals.test.ts.
 */

export type SensitivityLevel = 'none' | 'low' | 'high';

/** Broader than the fillable-kind vocabulary: includes kinds that drive sensitivity but are
 *  never auto-filled (identity numbers, credentials). */
export type SensitivityKind =
  | 'given-name' | 'family-name' | 'name' | 'email' | 'tel'
  | 'address-line1' | 'address-line2' | 'address-level2' | 'address-level1'
  | 'postal-code' | 'country-name' | 'organization'
  | 'dob' | 'gender' | 'nationality' | 'occupation'
  | 'bank-account' | 'ifsc'
  | 'aadhaar' | 'pan' | 'passport' | 'voter-id' | 'driving-licence' | 'ssn' | 'national-id'
  | 'password' | 'otp' | 'cvv' | 'card-number'
  | 'unknown';

export type KindSource = 'autocomplete' | 'attributes' | 'accessible_name' | 'visual' | 'unresolved';

export interface KindResolution {
  kind: SensitivityKind;
  confidence: number; // 0..1
  tier: 1 | 2 | 3 | 4 | 5;
  source: KindSource;
}

export interface ContentEvidence {
  /** Top Presidio / India-recogniser entity for the candidate value, or null. */
  entityType: string | null;
  /** Presidio score (0..1) for that entity, or a checksum-backed 1.0. */
  score: number;
  /** True when a checksum recogniser (Aadhaar Verhoeff, etc.) validated the value. */
  checksumPassed: boolean;
}

export interface Contributor {
  signal: 'kind' | 'content' | 'floor';
  level: SensitivityLevel;
  why: string;
}

export interface SensitivityDecision {
  level: SensitivityLevel;
  confidence: number;
  kind: KindResolution;
  content: ContentEvidence | null;
  contributors: Contributor[];
}

// --- inputs the caller collects off the element -------------------------------------------

export interface FieldKindSignals {
  tag: string;            // 'input' | 'textarea' | 'select' ...
  type: string;           // input type, lowercased
  autocomplete: string;   // raw autocomplete attribute, lowercased
  nameId: string;         // name + id joined, lowercased
  /** Best accessible name the caller could resolve. */
  accessibleName: string;
  /** True when `accessibleName` was obtained by crossing a shadow root or a same-origin
   *  iframe boundary (so it is a tier-3 resolution, not a plain tier-2 label). */
  accessibleNameCrossedBoundary: boolean;
  placeholder: string;    // placeholder + title, lowercased
  /** A label string obtained purely from OCR visual proximity (no DOM link). '' if none. */
  visualLabel: string;
  authorMarked: boolean;  // data-sensitive present
}

// --- tier tables -------------------------------------------------------------------------

/** Spec autocomplete tokens -> sensitivity kind. */
const AC_TOKEN: Record<string, SensitivityKind> = {
  'given-name': 'given-name', 'additional-name': 'given-name', 'family-name': 'family-name',
  name: 'name', nickname: 'name',
  email: 'email',
  tel: 'tel', 'tel-national': 'tel', 'tel-local': 'tel',
  'street-address': 'address-line1', 'address-line1': 'address-line1',
  'address-line2': 'address-line2', 'address-line3': 'address-line2',
  'address-level2': 'address-level2', 'address-level1': 'address-level1',
  'postal-code': 'postal-code', 'country-name': 'country-name', country: 'country-name',
  organization: 'organization', 'organization-title': 'organization',
  bday: 'dob', 'bday-day': 'dob', 'bday-month': 'dob', 'bday-year': 'dob',
  sex: 'gender',
  'cc-number': 'card-number', 'cc-csc': 'cvv', 'cc-exp': 'card-number',
  'cc-exp-month': 'card-number', 'cc-exp-year': 'card-number',
  'current-password': 'password', 'new-password': 'password', 'one-time-code': 'otp',
};

/** HIGH-sensitivity kinds: identity numbers, credentials, payment secrets. */
const HIGH_KINDS = new Set<SensitivityKind>([
  'aadhaar', 'pan', 'passport', 'voter-id', 'driving-licence', 'ssn', 'national-id',
  'password', 'otp', 'cvv', 'card-number', 'bank-account',
]);
/** LOW-sensitivity kinds: ordinary personal data. */
const LOW_KINDS = new Set<SensitivityKind>([
  'given-name', 'family-name', 'name', 'email', 'tel',
  'address-line1', 'address-line2', 'address-level2', 'address-level1', 'postal-code',
  'country-name', 'organization', 'dob', 'gender', 'nationality', 'occupation', 'ifsc',
]);

export function sensitivityForKind(kind: SensitivityKind): SensitivityLevel {
  if (HIGH_KINDS.has(kind)) return 'high';
  if (LOW_KINDS.has(kind)) return 'low';
  return 'none'; // 'unknown' and 'country-name'-ish non-PII fall here; the floor handles unknown
}

// Tier-2 phrase tables. Ordered: identity numbers (HIGH) first, then personal data. Keys are
// English + common Hindi/Devanagari. JS `\b` is ASCII-only and never lands next to a
// Devanagari codepoint, so each Devanagari alternative is a bare substring match (outside the
// `\b(...)\b` group), which is fine for a short label string.
const HIGH_PHRASES: Array<[RegExp, SensitivityKind]> = [
  [/\b(aadha?ar|aadhar|uidai)\b|आधार/i, 'aadhaar'],
  [/\b(pan[\s_-]?(card|number|no)?|permanent[\s_-]?account)\b|पैन/i, 'pan'],
  [/\bpassport\b|पासपोर्ट/i, 'passport'],
  [/\b(voter[\s_-]?id|epic[\s_-]?(no|number))\b|मतदाता|वोटर/i, 'voter-id'],
  [/\b(driving[\s_-]?licen[sc]e|dl[\s_-]?no)\b|लाइसेंस/i, 'driving-licence'],
  [/\b(ssn|social[\s_-]?security)\b/i, 'ssn'],
  [/\bnational[\s_-]?id\b|राष्ट्रीय[\s_-]?पहचान/i, 'national-id'],
  [/\b(password|passwd|pwd)\b|पासवर्ड/i, 'password'],
  [/\b(otp|one[\s_-]?time[\s_-]?(code|password)|verification[\s_-]?code)\b|ओटीपी/i, 'otp'],
  [/\b(cvv|cvc|card[\s_-]?verification)\b/i, 'cvv'],
  [/\b(card[\s_-]?(number|no)|cc[\s_-]?number|credit[\s_-]?card|debit[\s_-]?card|card[\s_-]?expiry|expiry[\s_-]?date|exp[\s_-]?date|valid[\s_-]?thru)\b|कार्ड[\s_-]?नंबर/i, 'card-number'],
  [/\b(bank[\s_-]?account|account[\s_-]?(no|number))\b|खाता|बैंक[\s_-]?खाता/i, 'bank-account'],
];
const LOW_PHRASES: Array<[RegExp, SensitivityKind]> = [
  [/\b(company|organi[sz]ation|employer|firm|institution)\b|कंपनी|संस्था/i, 'organization'],
  [/\b(first[\s_-]?name|fname|forename|given[\s_-]?name)\b|पहला[\s_-]?नाम/i, 'given-name'],
  [/\b(last[\s_-]?name|lname|surname|family[\s_-]?name)\b|उपनाम/i, 'family-name'],
  [/\b(full[\s_-]?name|your[\s_-]?name|applicant[\s_-]?name|name[\s_-]?of[\s_-]?applicant|father'?s?[\s_-]?name|mother'?s?[\s_-]?name|spouse|guardian|card[\s_-]?holder|cardholder|(name|holder)[\s_-]?on[\s_-]?card|account[\s_-]?holder[\s_-]?name)\b|नाम|पिता\s?का\s?नाम|माता\s?का\s?नाम/i, 'name'],
  [/\b(e[\s_-]?mail([\s_-]?id|[\s_-]?address)?)\b|ईमेल|@[a-z0-9]+[\s.][a-z]{2,}/i, 'email'],
  [/\b(phone|mobile|tel(ephone)?|cell([\s_-]?phone)?|contact[\s_-]?(no|number)|whats ?app)\b|मोबाइल|फ़ोन|फोन|दूरभाष/i, 'tel'],
  [/\b(address[\s_-]?(line[\s_-]?)?2|addr[\s_-]?2|apt|apartment|suite|unit|flat|floor|building|house[\s_-]?(no|number))\b/i, 'address-line2'],
  [/\b(street[\s_-]?address|address([\s_-]?line[\s_-]?1)?|addr(ess)?[\s_-]?1?|street|residential[\s_-]?address|full[\s_-]?address)\b|पता|गली/i, 'address-line1'],
  [/\b(city|town|suburb|district|locality|village)\b|शहर|नगर|कस्बा|ज़िला|जिला|गांव/i, 'address-level2'],
  [/\b(state|province|region|county|territory|prefecture)\b|राज्य|प्रांत|प्रदेश/i, 'address-level1'],
  [/\b(zip([\s_-]?code)?|post(al)?[\s_-]?code|pin[\s_-]?code|postcode|pincode)\b|पिन[\s_-]?कोड|डाक[\s_-]?कोड/i, 'postal-code'],
  [/\b(country|nation)\b|देश/i, 'country-name'],
  [/\b(date[\s_-]?of[\s_-]?birth|d\.?o\.?b\.?|birth[\s_-]?date)\b|जन्म[\s_-]?तिथि|जन्म[\s_-]?दिनांक/i, 'dob'],
  [/\b(gender|sex)\b|लिंग/i, 'gender'],
  [/\bnationality\b|राष्ट्रीयता/i, 'nationality'],
  [/\b(occupation|profession)\b|व्यवसाय|पेशा/i, 'occupation'],
  [/\bifsc([\s_-]?code)?\b/i, 'ifsc'],
  // Bare "name" -- last, so "company name" already resolved to organization above.
  [/\bname\b/i, 'name'],
];
// Fields that are decidedly NOT personal data even if a weak phrase would catch them.
const NEGATIVE = /\b(user[\s_-]?name|login|screen[\s_-]?name|search|query|keyword|captcha|coupon|promo|voucher|quantity|qty|referral|otp[\s_-]?resend|subject|comment|message|feedback|website|url)\b/i;

// --- Signal 1: the cascade -------------------------------------------------------------

const norm = (s: string) => s.toLowerCase().replace(/[_.\-]+/g, ' ');

// Geographic/date fragments that gov forms cram into run-together ids (`txtcity`, `ddlState`,
// `hdnDob`) with no separator, so `\b` never lands. Only applied to the name/id haystack.
const NAMEID_FRAGMENTS: Array<[RegExp, SensitivityKind]> = [
  [/city|town/i, 'address-level2'],
  [/state|province/i, 'address-level1'],
  [/district/i, 'address-level2'],
  [/pincode|pin$/i, 'postal-code'],
  [/\bdob\b|dateofbirth/i, 'dob'],
  [/aadha?ar|uidai/i, 'aadhaar'],
  [/passport/i, 'passport'],
  [/mobile|phone/i, 'tel'],
  [/email/i, 'email'],
];

function matchPhrases(text: string): SensitivityKind | null {
  for (const [re, kind] of HIGH_PHRASES) if (re.test(text)) return kind;
  for (const [re, kind] of LOW_PHRASES) if (re.test(text)) return kind;
  return null;
}

function matchNameId(nameId: string): SensitivityKind | null {
  const viaPhrase = matchPhrases(nameId);
  if (viaPhrase) return viaPhrase;
  for (const [re, kind] of NAMEID_FRAGMENTS) if (re.test(nameId)) return kind;
  return null;
}

export function resolveFieldKind(s: FieldKindSignals): KindResolution {
  const type = s.type.toLowerCase();

  // Tier 1 -- autocomplete spec token. Highest trust.
  const acTokens = s.autocomplete.toLowerCase().split(/\s+/).filter(Boolean);
  for (const tok of acTokens) {
    const k = AC_TOKEN[tok];
    if (k) return { kind: k, confidence: 0.98, tier: 1, source: 'autocomplete' };
  }

  // Tier 2 -- input type + name/id + label/placeholder phrases.
  if (s.tag.toLowerCase() === 'input' && type === 'password') {
    return { kind: 'password', confidence: 0.95, tier: 2, source: 'attributes' };
  }
  const nameId = norm(s.nameId);
  const t2text = `${nameId} ${norm(s.accessibleName)} ${norm(s.placeholder)}`;
  if (!NEGATIVE.test(t2text)) {
    if (type === 'email') return { kind: 'email', confidence: 0.9, tier: 2, source: 'attributes' };
    if (type === 'tel') return { kind: 'tel', confidence: 0.9, tier: 2, source: 'attributes' };
    const nameHit = matchNameId(nameId);
    const labelHit = matchPhrases(`${norm(s.accessibleName)} ${norm(s.placeholder)}`);

    // Tier 3 -- the label was reachable only by crossing a shadow root / iframe boundary.
    // Report it as tier 3 (source accessible_name) BEFORE the plain tier-2 paths, so a
    // custom-widget / embedded-frame resolution is attributable as such.
    if (labelHit && s.accessibleNameCrossedBoundary) {
      return { kind: labelHit, confidence: 0.62, tier: 3, source: 'accessible_name' };
    }
    // A same-document label/placeholder hit is stronger evidence than a name/id fragment.
    if (labelHit) return { kind: labelHit, confidence: 0.75, tier: 2, source: 'attributes' };
    if (nameHit) return { kind: nameHit, confidence: 0.6, tier: 2, source: 'attributes' };

    // Tier 4 -- OCR visual-proximity label, for fields with no DOM-linked label at all.
    if (s.visualLabel) {
      const visualHit = matchPhrases(norm(s.visualLabel));
      if (visualHit) return { kind: visualHit, confidence: 0.45, tier: 4, source: 'visual' };
    }
  }

  // Tier 5 -- unresolved.
  return { kind: 'unknown', confidence: 0, tier: 5, source: 'unresolved' };
}

// --- Signal 2: content evidence -> sensitivity ---------------------------------------

/** HIGH entity types from Presidio + the India recognisers. */
const HIGH_ENTITIES = new Set([
  'IN_AADHAAR', 'IN_PAN', 'IN_PASSPORT', 'IN_VOTER', 'US_SSN', 'US_DRIVER_LICENSE',
  'CREDIT_CARD', 'US_BANK_NUMBER', 'CRYPTO', 'MEDICAL_LICENSE',
]);
const LOW_ENTITIES = new Set([
  'EMAIL_ADDRESS', 'PHONE_NUMBER', 'IN_MOBILE', 'IN_IFSC', 'IN_GST', 'IBAN_CODE',
  'PERSON', 'LOCATION', 'STREET_ADDRESS', 'DATE_TIME', 'NRP', 'IP_ADDRESS',
]);

export function contentEvidenceToSensitivity(ev: ContentEvidence | null): SensitivityLevel {
  if (!ev || !ev.entityType) return 'none';
  if (ev.checksumPassed || HIGH_ENTITIES.has(ev.entityType)) return 'high';
  if (LOW_ENTITIES.has(ev.entityType)) return 'low';
  return 'none';
}

// --- Combine -----------------------------------------------------------------------------

export const CONFIDENCE_FLOOR = 0.5;

const RANK: Record<SensitivityLevel, number> = { none: 0, low: 1, high: 2 };
const maxLevel = (a: SensitivityLevel, b: SensitivityLevel): SensitivityLevel =>
  (RANK[a] >= RANK[b] ? a : b);

export function decideSensitivity(
  kind: KindResolution,
  content: ContentEvidence | null,
  opts: { authorMarked?: boolean } = {},
): SensitivityDecision {
  const contributors: Contributor[] = [];

  const kindLevel = sensitivityForKind(kind.kind);
  contributors.push({
    signal: 'kind',
    level: kindLevel,
    why: `tier ${kind.tier} (${kind.source}) -> ${kind.kind} @ conf ${kind.confidence.toFixed(2)}`,
  });

  const contentLevel = contentEvidenceToSensitivity(content);
  if (content) {
    contributors.push({
      signal: 'content',
      level: contentLevel,
      why: content.entityType
        ? `${content.entityType}${content.checksumPassed ? ' (checksum ok)' : ''} @ score ${content.score.toFixed(2)}`
        : 'no entity matched the candidate value',
    });
  }

  // Content wins on disagreement -- max, never averaged down.
  let level = maxLevel(kindLevel, contentLevel);

  // Author opt-in.
  if (opts.authorMarked) {
    level = maxLevel(level, 'high');
    contributors.push({ signal: 'kind', level: 'high', why: 'data-sensitive attribute present' });
  }

  // Combined confidence: the stronger of the two signals we actually have.
  const contentConf = content && content.entityType ? Math.max(content.score, content.checksumPassed ? 1 : 0) : 0;
  const confidence = Math.max(kind.confidence, contentConf);

  // Fail-safe floor: an unknown kind, or low overall confidence, is HIGH until proven safe.
  if (kind.kind === 'unknown' || confidence < CONFIDENCE_FLOOR) {
    if (RANK[level] < RANK.high) {
      contributors.push({
        signal: 'floor',
        level: 'high',
        why: kind.kind === 'unknown'
          ? 'kind unresolved -> sensitive until proven otherwise'
          : `combined confidence ${confidence.toFixed(2)} < ${CONFIDENCE_FLOOR} -> sensitive until proven otherwise`,
      });
      level = 'high';
    }
  }

  return { level, confidence, kind, content, contributors };
}

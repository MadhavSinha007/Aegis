// Pure field-kind classification for autofill discovery -- no DOM/chrome imports, unit-tested
// in plain Node (tests/autofill-discover.test.ts). autofill-content.ts feeds it the handful
// of attributes it reads off each candidate element.
import type { FieldKind } from './autofill-protocol';
import { FIELD_KINDS } from './autofill-protocol';

export interface FieldSignals {
  tag: 'input' | 'textarea' | 'select';
  type: string;          // input type, lowercased ('' for textarea/select)
  autocomplete: string;  // raw autocomplete attribute, lowercased
  name: string;          // name + id joined, lowercased
  label: string;         // nearest label / aria-label / aria-labelledby / heading text, lowercased
  placeholder: string;   // placeholder / title text, lowercased
}

// Standard autocomplete detail tokens -> our kinds. Section-* and shipping/billing prefixes
// are ignored (we fill either); "street-address" (single textarea) folds into address-line1.
const AUTOCOMPLETE_TOKEN: Record<string, FieldKind> = {
  'given-name': 'given-name', 'additional-name': 'given-name',
  'family-name': 'family-name',
  name: 'name', nickname: 'name',
  email: 'email',
  tel: 'tel', 'tel-national': 'tel', 'tel-local': 'tel',
  'street-address': 'address-line1', 'address-line1': 'address-line1',
  'address-line2': 'address-line2', 'address-line3': 'address-line2',
  'address-level2': 'address-level2', 'address-level1': 'address-level1',
  'postal-code': 'postal-code',
  'country-name': 'country-name', country: 'country-name',
  organization: 'organization', 'organization-title': 'organization',
};

// If the text around a field matches one of these it is NOT a personal-data field we fill,
// even if a weaker heuristic below would otherwise catch it (e.g. "username", "state" as a
// hidden UI field, "card name").
const NEGATIVE = /\b(user[\s_-]?name|login|screen[\s_-]?name|handle|password|passcode|otp|one[\s_-]?time|verification[\s_-]?code|captcha|security[\s_-]?question|answer|search|query|keyword|coupon|promo|voucher|gift[\s_-]?card|referral|quantity|qty|cvv|cvc|cc[\s_-]?(name|number|no|exp|csc)|card[\s_-]?(number|no|holder|name)|(name|holder)[\s_-]?on[\s_-]?card|cardholder|expir|iban|ifsc|swift|routing|account[\s_-]?number|sort[\s_-]?code|ssn|aadhaar|aadhar|pan[\s_-]?(number|card)|passport|licen[sc]e|vat|gst|tax[\s_-]?id|date|dob|birth|age|gender|title|salutation|website|url|comment|message|note|feedback|subject|company[\s_-]?url)\b/;

// Names that belong to someone OTHER than the user -- never fill these from the user's vault.
const OTHER_PERSON = /\b(father|mother|spouse|husband|wife|guardian|parent|nominee|relative|next[\s_-]?of[\s_-]?kin|emergency[\s_-]?contact|maiden|reference|referee|witness|beneficiary|kin|son|daughter|contact[\s_-]?person)\b/;

// name/id/label/placeholder fallbacks for fields with no usable autocomplete token.
// Checked in order: specific kinds first, the bare "name" fallback last so "company name"
// resolves to organization, not name.
const HEURISTICS: Array<[RegExp, FieldKind]> = [
  [/\b(coordinates?|latitude|longitude|lat[\s_/-]*long?|gps|geolocation)\b/, 'coordinate'],
  [/\b(company|organi[sz]ation|organisation|business[\s_-]?name|employer|firm|institution)\b/, 'organization'],
  [/\b(first[\s_-]?name|fname|forename|given[\s_-]?name|christian[\s_-]?name)\b/, 'given-name'],
  [/\b(last[\s_-]?name|lname|surname|family[\s_-]?name)\b/, 'family-name'],
  [/\b(full[\s_-]?name|your[\s_-]?name|contact[\s_-]?name|recipient([\s_-]?name)?|name[\s_-]?on[\s_-]?(the[\s_-]?)?form)\b/, 'name'],
  [/\b(e[\s_-]?mail([\s_-]?id| ?address)?)\b/, 'email'],
  [/\b(phone|mobile|tel(ephone)?|cell([\s_-]?phone)?|contact([\s_-]?(number|no|phone))?|whats ?app)\b/, 'tel'],
  [/\b(address[\s_-]?(line[\s_-]?)?2|addr[\s_-]?2|apt|apartment|suite|unit|flat|floor|building|house[\s_-]?(no|number))\b/, 'address-line2'],
  [/\b(street[\s_-]?address|address([\s_-]?line[\s_-]?1)?|addr(ess)?[\s_-]?1?|street|delivery[\s_-]?address|shipping[\s_-]?address|residential[\s_-]?address|full[\s_-]?address|house[\s_-]?address)\b/, 'address-line1'],
  [/\b(city|town|suburb|district|locality|village)\b/, 'address-level2'],
  [/\b(state|province|region|county|territory|prefecture|governorate)\b/, 'address-level1'],
  [/\b(zip([\s_-]?code)?|post(al)?[\s_-]?code|pin[\s_-]?code|postcode|eircode|pincode)\b/, 'postal-code'],
  [/\b(country|nation)\b/, 'country-name'],
  [/\b(name)\b/, 'name'],
];

const TEXTY_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'tel', 'url']);

/** Returns the field kind this control should be treated as, or null if it is not a
 *  personal-data field we can fill. */
export function classifyField(s: FieldSignals): FieldKind | null {
  if (s.tag === 'input' && !TEXTY_INPUT_TYPES.has(s.type)) return null;

  const tokens = s.autocomplete.split(/\s+/).filter(Boolean);
  if (tokens.includes('off') || tokens.includes('new-password') || tokens.includes('current-password')) return null;
  for (const token of tokens) {
    const kind = AUTOCOMPLETE_TOKEN[token];
    if (kind) return s.tag === 'select' && kind !== 'country-name' && kind !== 'address-level1' ? null : kind;
  }

  // Text/context after normalising separators so \b lands between tokens like "user_email".
  const haystack = `${s.name} ${s.label} ${s.placeholder}`.replace(/[_\-.]+/g, ' ');

  if (NEGATIVE.test(haystack) || OTHER_PERSON.test(haystack)) return null;

  if (s.type === 'email') return 'email';
  if (s.type === 'tel') return 'tel';

  for (const [re, kind] of HEURISTICS) {
    if (!re.test(haystack)) continue;
    // A <select> can only reasonably be country / state (option lists), not a free-text name.
    if (s.tag === 'select' && kind !== 'country-name' && kind !== 'address-level1') return null;
    return kind;
  }
  return null;
}

export function isKnownKind(value: string): value is FieldKind {
  return (FIELD_KINDS as string[]).includes(value);
}

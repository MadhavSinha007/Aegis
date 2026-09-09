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
  label: string;         // nearest label / aria-label text, lowercased
}

// Standard autocomplete detail tokens -> our kinds. Section-* and shipping/billing prefixes
// are ignored (we fill either); "street-address" (single textarea) folds into address-line1.
const AUTOCOMPLETE_TOKEN: Record<string, FieldKind> = {
  'given-name': 'given-name', 'additional-name': 'given-name',
  'family-name': 'family-name',
  name: 'name', 'nickname': 'name',
  email: 'email',
  tel: 'tel', 'tel-national': 'tel', 'tel-local': 'tel',
  'street-address': 'address-line1', 'address-line1': 'address-line1',
  'address-line2': 'address-line2', 'address-line3': 'address-line2',
  'address-level2': 'address-level2', 'address-level1': 'address-level1',
  'postal-code': 'postal-code',
  'country-name': 'country-name', country: 'country-name',
  organization: 'organization', 'organization-title': 'organization',
};

// Conservative name/id/label fallbacks, only for fields with no usable autocomplete token.
// Checked in order: specific kinds first, the bare "name" fallback last so "company name"
// resolves to organization, not name.
const HEURISTICS: Array<[RegExp, FieldKind]> = [
  [/\b(company|organi[sz]ation|business[\s_-]?name|employer)\b/, 'organization'],
  [/\b(first[\s_-]?name|fname|forename|given[\s_-]?name)\b/, 'given-name'],
  [/\b(last[\s_-]?name|lname|surname|family[\s_-]?name)\b/, 'family-name'],
  [/\b(full[\s_-]?name|your[\s_-]?name)\b/, 'name'],
  [/\b(e-?mail)\b/, 'email'],
  [/\b(phone|mobile|tel(ephone)?|contact[\s_-]?number)\b/, 'tel'],
  [/\b(address[\s_-]?(line[\s_-]?)?2|apt|apartment|suite|unit)\b/, 'address-line2'],
  [/\b(address([\s_-]?line[\s_-]?1)?|street|addr)\b/, 'address-line1'],
  [/\b(city|town|suburb)\b/, 'address-level2'],
  [/\b(state|province|region|county)\b/, 'address-level1'],
  [/\b(zip([\s_-]?code)?|post(al)?[\s_-]?code|pin[\s_-]?code|postcode)\b/, 'postal-code'],
  [/\b(country)\b/, 'country-name'],
  [/\b(name)\b/, 'name'],
];

const TEXTY_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'tel', 'url']);

/** Returns the field kind this control should be treated as, or null if it is not a
 *  personal-data text field we can fill. */
export function classifyField(s: FieldSignals): FieldKind | null {
  if (s.tag === 'select') return null;                 // v1: text inputs / textarea only
  if (s.tag === 'input' && !TEXTY_INPUT_TYPES.has(s.type)) return null;

  const tokens = s.autocomplete.split(/\s+/).filter(Boolean);
  if (tokens.includes('off') || tokens.includes('new-password') || tokens.includes('current-password')) return null;
  for (const token of tokens) {
    const kind = AUTOCOMPLETE_TOKEN[token];
    if (kind) return kind;
  }

  if (s.type === 'email') return 'email';
  if (s.type === 'tel') return 'tel';

  // Normalise separators so \b lands between tokens like "user_email" / "addr-line-2".
  const haystack = `${s.name} ${s.label}`.replace(/[_\-.]+/g, ' ');
  for (const [re, kind] of HEURISTICS) {
    if (re.test(haystack)) return kind;
  }
  return null;
}

export function isKnownKind(value: string): value is FieldKind {
  return (FIELD_KINDS as string[]).includes(value);
}

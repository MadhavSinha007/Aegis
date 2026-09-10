/**
 * Pure helpers for the page-scan content script, extracted with NO DOM / chrome
 * imports so they are unit-testable in plain Node (tests/pagescan.test.ts).
 * Ported from the Phase 1 logic in src/content/content.js.
 */
import type { PageSnapshot, Rect, SensitivityLevel } from './agent-protocol';

export const NAME_CAP = 120;
export const TEXT_CAP = 240;
export const MAX_ELEMENTS = 300;
export const MAX_TEXT_RUNS = 900;
export const MIN_OPAQUE_AREA = 32 * 32;

export const r2 = (n: number) => Math.round(n * 100) / 100;

export function clampRect(rect: Rect, vw: number, vh: number): Rect {
  const x = Math.max(0, rect.x);
  const y = Math.max(0, rect.y);
  const w = Math.min(rect.x + rect.w, vw) - x;
  const h = Math.min(rect.y + rect.h, vh) - y;
  return { x: r2(x), y: r2(y), w: r2(Math.max(0, w)), h: r2(Math.max(0, h)) };
}

/** Fraction of the viewport (0..100) that a vision model still has to look at. This
 *  number staying in the low single digits is the architecture working. */
export function pixelBudgetPct(opaquePixels: number, viewportPixels: number): number {
  if (!viewportPixels) return 0;
  return Math.min(100, (opaquePixels / viewportPixels) * 100);
}

export interface SensitivitySignals {
  tag: string;
  type: string;
  autocomplete: string;
  /** `name` and `id` attributes joined, lowercased. */
  nameAttr: string;
  /** accessible name / nearest label text, lowercased. */
  label: string;
  /** placeholder + title, lowercased. */
  placeholder: string;
  authorMarked: boolean;
}

// Identity numbers -> HIGH. These must never be transmitted in any form.
const HIGH_PII_TEXT = /\b(aadha?ar|uidai|आधार|pan[\s_-]?(card|number|no)|permanent[\s_-]?account|passport|ssn|social[\s_-]?security|national[\s_-]?id|voter[\s_-]?id|epic[\s_-]?(no|number)|driving[\s_-]?licen[sc]e|dl[\s_-]?no)\b/;
// Personal-data input fields -> LOW (they hold PII even if the DOM carries no signal).
// Two arms: (1) whole-word phrases with a leading boundary; (2) fragments that also
// match inside run-together gov-form ids like `txtcity`/`ddlState`; (3) an email shape.
const LOW_PII_TEXT = /\b(e[\s]?mail|phone|mobile|tel(ephone)?|contact[\s]?(no|number)|whats ?app|first[\s]?name|last[\s]?name|full[\s]?name|your[\s]?name|father'?s?[\s]?name|mother'?s?[\s]?name|spouse|guardian|surname|street|address[\s]?line|residential[\s]?address|pin[\s]?code|post(al)?[\s]?code|zip[\s]?code|postcode|date[\s]?of[\s]?birth|d\.?o\.?b\.?|birth[\s]?date|gender|sex|nationality|bank[\s]?account|account[\s]?(no|number)|ifsc|occupation)\b|(city|town|district|state|province)\b|@[a-z0-9]+[\s.][a-z]{2,}/;

/**
 * Phase 1 sensitivity: DOM signals only, deliberately conservative. Anything HIGH
 * here must never be transmitted in any form. Unchanged rules from src/.
 */
export function sensitivityOf(s: SensitivitySignals): { level: SensitivityLevel; reasons: string[] } {
  const tag = s.tag.toLowerCase();
  const type = s.type.toLowerCase();
  const ac = s.autocomplete.toLowerCase();
  const nameAttr = s.nameAttr.toLowerCase();

  // name/id + visible label + placeholder, separators normalised so \b lands between tokens.
  const text = `${nameAttr} ${s.label.toLowerCase()} ${s.placeholder.toLowerCase()}`.replace(/[_.\-]+/g, ' ');

  const high: string[] = [];
  if (tag === 'input' && type === 'password') high.push('input_type_password');
  if (/\b(cc-number|cc-csc|cc-exp)\b/.test(ac)) high.push('autocomplete_payment');
  if (/(password|passwd|pwd|otp|cvv|cvc|secret|token|apikey|api_key)/.test(nameAttr)) high.push('name_attr_credential');
  if (HIGH_PII_TEXT.test(text)) high.push('identity_number_label');
  if (s.authorMarked) high.push('author_marked');
  if (high.length) return { level: 'high', reasons: high };

  const low: string[] = [];
  if (/\b(email|tel|name|given-name|family-name|street-address|postal-code|bday|sex)\b/.test(ac)) {
    low.push(`autocomplete_${ac.split(/\s+/).pop()}`);
  }
  if (tag === 'input' && ['email', 'tel', 'date'].includes(type)) low.push(`input_type_${type}`);
  if (LOW_PII_TEXT.test(text)) low.push('personal_data_label');
  if (low.length) return { level: 'low', reasons: low };

  return { level: 'none', reasons: [] };
}

export function cap(text: string, max = NAME_CAP): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

/**
 * The ONLY thing the "Scan page" flow sends to the server: bounded, non-negative
 * counts and two pixel totals. Every field here is a number derived from
 * `snapshot.stats` — no page text, element name, URL/origin or pixels. Mirrors the
 * server's PageScanSummary (server/models.py); the server rejects anything else.
 */
export interface ScanSummary {
  protocol: 1;
  elements: number;
  opaqueRegions: number;
  sensitiveHigh: number;
  sensitiveLow: number;
  textRuns: number;
  crossOriginFrames: number;
  opaquePixels: number;
  viewportPixels: number;
}

export interface ScanVerdict {
  protocol: 1;
  pixelBudgetPct: number;
  withinBudget: boolean;
  pixelPassRegions: number;
  sensitiveFields: number;
  note: string;
}

const nn = (n: number) => (Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0);

export function toScanSummary(snapshot: PageSnapshot): ScanSummary {
  const s = snapshot.stats;
  return {
    protocol: 1,
    elements: nn(s.elements),
    opaqueRegions: nn(s.opaqueRegions),
    sensitiveHigh: nn(s.sensitiveHigh),
    sensitiveLow: nn(s.sensitiveLow),
    textRuns: nn(s.textRuns),
    crossOriginFrames: nn(s.crossOriginFrames),
    opaquePixels: nn(s.opaquePixels),
    viewportPixels: Math.max(1, nn(s.viewportPixels)),
  };
}

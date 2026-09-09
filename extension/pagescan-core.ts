/**
 * Pure helpers for the page-scan content script, extracted with NO DOM / chrome
 * imports so they are unit-testable in plain Node (tests/pagescan.test.ts).
 * Ported from the Phase 1 logic in src/content/content.js.
 */
import type { Rect, SensitivityLevel } from './agent-protocol';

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
  authorMarked: boolean;
}

/**
 * Phase 1 sensitivity: DOM signals only, deliberately conservative. Anything HIGH
 * here must never be transmitted in any form. Unchanged rules from src/.
 */
export function sensitivityOf(s: SensitivitySignals): { level: SensitivityLevel; reasons: string[] } {
  const tag = s.tag.toLowerCase();
  const type = s.type.toLowerCase();
  const ac = s.autocomplete.toLowerCase();
  const nameAttr = s.nameAttr.toLowerCase();

  const high: string[] = [];
  if (tag === 'input' && type === 'password') high.push('input_type_password');
  if (/\b(cc-number|cc-csc|cc-exp)\b/.test(ac)) high.push('autocomplete_payment');
  if (/(password|passwd|pwd|otp|cvv|cvc|secret|token|apikey|api_key)/.test(nameAttr)) high.push('name_attr_credential');
  if (s.authorMarked) high.push('author_marked');
  if (high.length) return { level: 'high', reasons: high };

  const low: string[] = [];
  if (/\b(email|tel|name|given-name|family-name|street-address|postal-code|bday|sex)\b/.test(ac)) {
    low.push(`autocomplete_${ac.split(/\s+/).pop()}`);
  }
  if (tag === 'input' && ['email', 'tel', 'date'].includes(type)) low.push(`input_type_${type}`);
  if (low.length) return { level: 'low', reasons: low };

  return { level: 'none', reasons: [] };
}

export function cap(text: string, max = NAME_CAP): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

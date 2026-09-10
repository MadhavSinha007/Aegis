/**
 * Pure helpers for the page-scan content script, extracted with NO DOM / chrome
 * imports so they are unit-testable in plain Node (tests/pagescan.test.ts).
 * Ported from the Phase 1 logic in src/content/content.js.
 */
import type { PageSnapshot, Rect, SensitivityLevel } from './agent-protocol';
import {
  resolveFieldKind, decideSensitivity,
  type FieldKindSignals, type ContentEvidence, type SensitivityDecision,
} from './field-signals';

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
  /** True when `label` was resolved only by crossing a shadow-root / iframe boundary. */
  crossedBoundary?: boolean;
  /** OCR visual-proximity label for a field with no DOM-linked label at all. */
  visualLabel?: string;
  /** Signal 2: content evidence for a candidate value, when the caller has one. */
  content?: ContentEvidence | null;
}

/**
 * Field sensitivity via the layered, evidence-ranked engine in field-signals.ts:
 * Signal 1 (resolveFieldKind cascade: autocomplete -> attrs -> accessible name -> OCR ->
 * unknown) combined with Signal 2 (content evidence), max never averaged down, HIGH floor
 * on an unknown kind or low confidence.
 *
 * Returns the legacy `{ level, reasons }` shape (reasons = the contributor `why` strings)
 * plus the full `decision` for the audit panel. Callers that don't pass `content` get a
 * Signal-1-only decision, which is the DOM-scan path.
 */
export function sensitivityOf(
  s: SensitivitySignals,
): { level: SensitivityLevel; reasons: string[]; decision: SensitivityDecision; unscored: boolean } {
  const kindSignals: FieldKindSignals = {
    tag: s.tag,
    type: s.type,
    autocomplete: s.autocomplete,
    nameId: s.nameAttr,
    accessibleName: s.label,
    accessibleNameCrossedBoundary: s.crossedBoundary === true,
    placeholder: s.placeholder,
    visualLabel: s.visualLabel ?? '',
    authorMarked: s.authorMarked,
  };
  const kind = resolveFieldKind(kindSignals);
  const decision = decideSensitivity(kind, s.content ?? null, { authorMarked: s.authorMarked });
  // `unscored`: the kind could not be resolved AND no positive signal made it HIGH -- the
  // HIGH level here comes only from the fail-safe floor, not from evidence. The UI shows
  // this as "unknown / unscored" (a retry-or-confirm state), distinct from an evidence-backed
  // HIGH (needs explicit confirmation before any fill).
  const unscored = kind.kind === 'unknown'
    && !decision.contributors.some(c =>
      (c.signal === 'kind' || c.signal === 'content') && (c.level === 'high' || c.level === 'critical'));
  return {
    level: decision.level as SensitivityLevel,
    reasons: decision.contributors.map(c => `${c.signal}:${c.level} ${c.why}`),
    decision,
    unscored,
  };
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

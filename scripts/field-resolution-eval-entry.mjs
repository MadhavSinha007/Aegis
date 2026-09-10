/**
 * In-page entry for the field-resolution eval. Bundled to an IIFE (globalName FieldEval) and
 * injected into each fixture. Exposes resolveAll(selectors) which, for each `>>>`-style
 * selector, walks into shadow roots / same-origin iframes to find the element, then runs the
 * real resolveFieldKind + decideSensitivity against it -- Signal 1 only (no candidate value
 * on a blank form, so no Signal 2).
 */
import { resolveFieldKind, decideSensitivity } from '../extension/field-signals';
import { resolveAccessibleName } from '../extension/dom-accessible-name';

/** Resolve a selector that may contain ` >>> ` shadow / iframe hops. */
function deepQuery(sel) {
  const parts = sel.split('>>>').map(s => s.trim());
  let root = document;
  let el = null;
  for (let i = 0; i < parts.length; i++) {
    el = root.querySelector(parts[i]);
    if (!el) return null;
    if (i < parts.length - 1) {
      if (el.shadowRoot) root = el.shadowRoot;
      else if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { root = el.contentDocument || el.contentWindow.document; }
        catch { return null; }
      } else return null;
    }
  }
  return el;
}

export function resolveAll(selectors) {
  return selectors.map(sel => {
    const el = deepQuery(sel);
    if (!el) return { error: 'element not found' };
    const resolved = resolveAccessibleName(el);
    const kind = resolveFieldKind({
      tag: el.tagName,
      type: (el.getAttribute('type') || '').toLowerCase(),
      autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
      nameId: `${el.getAttribute('name') || ''} ${el.id || ''}`,
      accessibleName: resolved.name,
      accessibleNameCrossedBoundary: resolved.crossedBoundary,
      placeholder: `${el.getAttribute('placeholder') || ''} ${el.getAttribute('title') || ''}`,
      visualLabel: '',
      authorMarked: el.getAttribute('data-sensitive') != null,
    });
    const decision = decideSensitivity(kind, null);
    const floorFired = decision.contributors.some(c => c.signal === 'floor');
    return {
      kind: kind.kind,
      level: decision.level,
      tier: kind.tier,
      source: kind.source,
      // Which signal actually decided the level.
      decidedBy: floorFired ? 'floor' : 'kind',
      accessibleName: resolved.name,
      crossedBoundary: resolved.crossedBoundary,
    };
  });
}

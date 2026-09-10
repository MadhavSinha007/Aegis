/**
 * In-page entry for the disclosure eval. Bundled to an IIFE (globalName Disclosure) and
 * injected into each fixture. Runs the REAL resolveFieldKind + decideSensitivity +
 * scoreNecessity + decideDisclosure the extension uses, for a given task goal.
 */
import { resolveFieldKind, decideSensitivity } from '../extension/field-signals';
import { resolveAccessibleName } from '../extension/dom-accessible-name';
import { scoreNecessity, decideDisclosure } from '../extension/disclosure-policy';

const KINDS_FOR_GOAL = {
  'fill-shipping-address': new Set(['street-address', 'address-line1', 'address-line2', 'address-level1', 'address-level2', 'postal-code', 'country-name', 'name', 'given-name', 'family-name']),
  'fill-personal-fields': new Set(['given-name', 'family-name', 'name', 'email', 'tel', 'address-line1', 'address-line2', 'address-level1', 'address-level2', 'postal-code', 'country-name', 'organization']),
};

function inViewport(el) {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
}

const AUTOFILL_GOALS = new Set(['fill-shipping-address', 'fill-personal-fields']);

export function evaluate(taskGoal, targetFormSelector, fields) {
  const targetForm = targetFormSelector ? document.querySelector(targetFormSelector) : null;
  // `fields` is [{selector, hasLocalValue?}] -- hasLocalValue defaults true (the common case:
  // the extension holds a value for the kinds it is filling).
  return fields.map(f => {
    const sel = typeof f === 'string' ? f : f.selector;
    const hasLocalValue = typeof f === 'string' ? true : f.hasLocalValue !== false;
    const el = document.querySelector(sel);
    if (!el) return { selector: sel, error: 'not found' };
    const resolved = resolveAccessibleName(el);
    const kindRes = resolveFieldKind({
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
    const decision = decideSensitivity(kindRes, null);
    const inTargetForm = !!(targetForm && targetForm.contains(el));
    const nec = scoreNecessity({
      inTargetForm,
      inViewport: inViewport(el),
      kindservesTaskGoal: (KINDS_FOR_GOAL[taskGoal] ?? new Set()).has(kindRes.kind),
      hasLocalValueForKind: AUTOFILL_GOALS.has(taskGoal) ? hasLocalValue : undefined,
    });
    const disc = decideDisclosure(decision.level, nec.level, decision.unscored === true);
    return {
      selector: sel,
      kind: kindRes.kind,
      sensitivity: decision.level,
      necessity: nec.level,
      necessityScore: nec.score,
      unscored: disc.unscored,
      policy: disc.policy,
      inTargetForm,
    };
  });
}

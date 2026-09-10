/** In-page entry for debug-field-sensitivity.mjs. Runs the REAL cascade + sensitivity +
 *  necessity + disclosure code and reports every intermediate. */
import { resolveFieldKind, decideSensitivity, contentEvidenceToSensitivity } from '../extension/field-signals';
import { resolveAccessibleName } from '../extension/dom-accessible-name';
import { scoreNecessity, decideDisclosure } from '../extension/disclosure-policy';

const KINDS_FOR_GOAL = {
  'fill-shipping-address': new Set(['street-address', 'address-line1', 'address-line2', 'address-level1', 'address-level2', 'postal-code', 'country-name', 'name', 'given-name', 'family-name']),
  'fill-personal-fields': new Set(['given-name', 'family-name', 'name', 'email', 'tel', 'address-line1', 'address-line2', 'address-level1', 'address-level2', 'postal-code', 'country-name', 'organization']),
};

const inViewport = (el) => {
  const r = el.getBoundingClientRect();
  return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
};

export function inspect(taskGoal, targetFormSelector) {
  const targetForm = targetFormSelector ? document.querySelector(targetFormSelector) : null;
  const els = [...document.querySelectorAll('input, textarea, select')];
  return els.map(el => {
    const sel = el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}[name="${el.getAttribute('name') || ''}"]`;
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
    // Signal 1 only here -- an empty form has no candidate value, so Signal 2 does not run.
    const decision = decideSensitivity(kindRes, null);
    const floorFired = decision.contributors.some(c => c.signal === 'floor');
    const contentFired = decision.contributors.some(c => c.signal === 'content' && c.level !== 'none');

    const inTargetForm = !!(targetForm && targetForm.contains(el));
    const nec = scoreNecessity({
      inTargetForm,
      inViewport: inViewport(el),
      kindservesTaskGoal: (KINDS_FOR_GOAL[taskGoal] ?? new Set()).has(kindRes.kind),
    });
    const disc = decideDisclosure(decision.level, nec.level);

    return {
      selector: sel,
      tier: kindRes.tier,
      source: kindRes.source,
      kind: kindRes.kind,
      confidence: kindRes.confidence,
      sensitivity: decision.level,
      sensitivitySignal: contentFired ? 'content' : floorFired ? 'FLOOR (unknown/low-confidence -> HIGH)' : 'kind',
      accessibleName: resolved.name,
      accessibleNameCrossedBoundary: resolved.crossedBoundary,
      necessity: nec.level,
      necessityScore: nec.score,
      necessityWhy: nec.why + ` [inTargetForm=${inTargetForm}, inViewport=${inViewport(el)}, kindServesGoal=${(KINDS_FOR_GOAL[taskGoal] ?? new Set()).has(kindRes.kind)}]`,
      policy: disc.policy,
      policyWhy: disc.why,
    };
  });
}

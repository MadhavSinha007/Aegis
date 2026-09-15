/**
 * DOM-side helpers for the local validator (local-validator.ts). Computes the scan-time /
 * fill-time fingerprint of a field, its visibility report, and the origin its form posts to.
 * Runs in a content script (has DOM). No network.
 */
import { resolveFieldKind, decideSensitivity } from './field-signals';
import { resolveAccessibleName } from './dom-accessible-name';
import type { FieldFingerprint, VisibilityReport } from './local-validator';
import type { SensitivityKind, SensitivityLevel } from './field-signals';

type Fillable = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
/** Anything a `click`/`submit` action can target -- a superset of Fillable (a submit
 *  <input>/<button> is both fillable-shaped and clickable). fingerprintElement/visibilityReport
 *  are pure DOM introspection with nothing fill-specific in them, so widening the accepted type
 *  to plain Element is the whole change needed to reuse them for click targets. */
type Clickable = Element;

const r0 = (n: number) => Math.round(n);

/** Stable description of an element's form ancestry: the form's id/name (or 'none') plus the
 *  index of each ancestor within its parent, root-first. A DOM reparent changes this. */
function formPath(el: Element): string {
  const form = (el as HTMLInputElement).form ?? el.closest('form');
  const formKey = form ? `form#${form.id || ''}@${form.getAttribute('name') || ''}` : 'noform';
  const chain: number[] = [];
  let node: Element | null = el;
  for (let i = 0; node && node !== document.body && i < 12; i++, node = node.parentElement) {
    const parent = node.parentElement;
    if (!parent) break;
    chain.push([...parent.children].indexOf(node));
  }
  return `${formKey}/${chain.reverse().join('.')}`;
}

/** The full scan-/fill-time fingerprint of one field. `ref` is the opaque handle the scan
 *  issued for it. Kind + sensitivity come from the layered engine (Signal 1 only here --
 *  no candidate value at fingerprint time). */
export function fingerprintElement(el: Clickable, ref: string,
  override?: { kind: SensitivityKind; sensitivity: SensitivityLevel }): FieldFingerprint {
  const rect = el.getBoundingClientRect();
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
  const decision = decideSensitivity(kindRes, null, { authorMarked: el.getAttribute('data-sensitive') != null });
  return {
    ref,
    tag: el.tagName.toLowerCase(),
    type: (el.getAttribute('type') || '').toLowerCase(),
    nameAttr: `${el.getAttribute('name') || ''} ${el.id || ''}`.trim().toLowerCase(),
    formPath: formPath(el),
    rect: [r0(rect.x), r0(rect.y), r0(rect.width), r0(rect.height)],
    kind: override?.kind ?? kindRes.kind,
    sensitivity: override?.sensitivity ?? decision.level,
  };
}

/** The six visibility conditions the validator refuses on. Ancestor-aware: a field hidden by
 *  a parent's display:none / visibility:hidden / opacity is still hidden. */
export function visibilityReport(el: Element): VisibilityReport {
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;

  // Walk up: any ancestor that removes the element from layout / paints it invisibly counts.
  let anc: Element | null = el;
  let ancDisplayNone = false, ancVisHidden = false, ancOpacityNearZero = false;
  for (let i = 0; anc && anc !== document.documentElement && i < 20; i++, anc = anc.parentElement) {
    const s = getComputedStyle(anc);
    if (s.display === 'none') ancDisplayNone = true;
    if (s.visibility === 'hidden' || s.visibility === 'collapse') ancVisHidden = true;
    if (Number(s.opacity) < 0.1) ancOpacityNearZero = true;
  }

  // elementFromPoint returns null when the point is outside the viewport; treat that as
  // "not coverable to check" rather than "covered", and let the offscreen check handle it.
  let centerCovered = false;
  if (cx >= 0 && cy >= 0 && cx <= innerWidth && cy <= innerHeight) {
    const atPoint = document.elementFromPoint(cx, cy);
    centerCovered = atPoint != null && atPoint !== el && !el.contains(atPoint) && !atPoint.contains(el);
  }

  return {
    displayNone: style.display === 'none' || ancDisplayNone,
    visibilityHidden: style.visibility === 'hidden' || style.visibility === 'collapse' || ancVisHidden,
    opacityNearZero: Number(style.opacity) < 0.1 || ancOpacityNearZero,
    zeroSize: rect.width <= 1 || rect.height <= 1,
    offscreen: rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth
      || rect.left < -Math.max(1, rect.width) || rect.top < -Math.max(1, rect.height),
    centerCovered,
  };
}

/** Origin the field's <form action> posts to, or null when it is same-origin / relative /
 *  there is no form. A cross-origin value here + a HIGH field triggers the validator's
 *  confirmation gate. */
export function formActionOrigin(el: Element): string | null {
  const form = (el as HTMLInputElement).form ?? el.closest('form');
  if (!form) return null;
  const action = form.getAttribute('action');
  if (!action) return null;
  try {
    const url = new URL(action, location.href);
    return url.origin === location.origin ? null : url.origin;
  } catch {
    return null;
  }
}

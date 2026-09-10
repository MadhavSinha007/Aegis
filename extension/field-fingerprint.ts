/**
 * DOM-side helpers for the local validator (local-validator.ts). Computes the scan-time /
 * fill-time fingerprint of a field, its visibility report, and the origin its form posts to.
 * Runs in a content script (has DOM). No network.
 */
import { resolveFieldKind, decideSensitivity } from './field-signals';
import { resolveAccessibleName } from './dom-accessible-name';
import type { FieldFingerprint, VisibilityReport } from './local-validator';

type Fillable = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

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
export function fingerprintElement(el: Fillable, ref: string): FieldFingerprint {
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
    kind: kindRes.kind,
    sensitivity: decision.level,
  };
}

/** The six visibility conditions the validator refuses on. */
export function visibilityReport(el: Element): VisibilityReport {
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;

  // elementFromPoint returns null when the point is outside the viewport; treat that as
  // "not coverable to check" rather than "covered", and let the offscreen check handle it.
  let centerCovered = false;
  if (cx >= 0 && cy >= 0 && cx <= innerWidth && cy <= innerHeight) {
    const atPoint = document.elementFromPoint(cx, cy);
    centerCovered = atPoint != null && atPoint !== el && !el.contains(atPoint) && !atPoint.contains(el);
  }

  return {
    displayNone: style.display === 'none',
    visibilityHidden: style.visibility === 'hidden' || style.visibility === 'collapse',
    opacityNearZero: Number(style.opacity) < 0.1,
    zeroSize: rect.width < 1 || rect.height < 1,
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

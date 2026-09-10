/**
 * Accessible-name resolution that follows the DOM into open shadow roots and same-origin
 * iframes -- the Tier-3 coverage gap for custom widget libraries and embedded
 * checkout/payment frames on ecommerce, banking, and government portals.
 *
 * Returns { name, crossedBoundary }. `crossedBoundary` is true when the name was only found
 * by looking through a shadow root or an iframe document, so the caller can tag it as a
 * tier-3 resolution (lower confidence, source 'accessible_name') rather than a plain tier-2
 * label.
 *
 * Read-only, no network. Cross-origin iframes are unreachable by construction and are simply
 * skipped (never an error).
 */

const NAME_CAP = 120;
const cap = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, NAME_CAP);

export interface ResolvedName {
  name: string;
  crossedBoundary: boolean;
}

/** The root node an element lives in -- its ShadowRoot, or the Document. */
function rootOf(el: Element): Document | ShadowRoot {
  const r = el.getRootNode();
  return r instanceof ShadowRoot || r instanceof Document ? r : document;
}

/** label[for=id] resolved within the element's OWN root (shadow-aware). */
function labelForId(el: Element): string {
  const id = (el as HTMLElement).id;
  if (!id) return '';
  const root = rootOf(el);
  const q = `label[for="${CSS.escape(id)}"]`;
  const lab = root instanceof ShadowRoot ? root.querySelector(q) : root.querySelector(q);
  return lab?.textContent ? cap(lab.textContent) : '';
}

function idRefText(el: Element, ids: string | null): string {
  if (!ids) return '';
  const root = rootOf(el);
  const get = (id: string): Element | null =>
    root instanceof ShadowRoot ? root.getElementById?.(id) ?? root.querySelector(`#${CSS.escape(id)}`)
                               : document.getElementById(id);
  return ids.split(/\s+/).filter(Boolean).map(id => get(id)?.textContent || '').join(' ');
}

/** Same-origin iframe document, or null (cross-origin / not ready). */
function sameOriginDoc(frame: HTMLIFrameElement | HTMLFrameElement): Document | null {
  try {
    return frame.contentDocument ?? frame.contentWindow?.document ?? null;
  } catch {
    return null; // cross-origin -- unreachable by construction
  }
}

/**
 * Best accessible name for `el`. Tries, in order: aria-label, aria-labelledby /
 * aria-describedby (shadow-aware), wrapping <label>, label[for] in the same root, a
 * preceding sibling that looks like a label, and a label element inside the closest
 * form-row / table-cell wrapper. If the element is itself inside a shadow root or a
 * same-origin iframe, `crossedBoundary` is set.
 */
export function resolveAccessibleName(el: Element): ResolvedName {
  const inShadow = el.getRootNode() instanceof ShadowRoot;
  const inIframe = el.ownerDocument !== document;
  let crossedBoundary = inShadow || inIframe;

  const aria = el.getAttribute('aria-label');
  if (aria && aria.trim()) return { name: cap(aria), crossedBoundary };

  const lbById = idRefText(el, el.getAttribute('aria-labelledby')) ||
                 idRefText(el, el.getAttribute('aria-describedby'));
  if (lbById.trim()) return { name: cap(lbById), crossedBoundary };

  const forLabel = labelForId(el);
  if (forLabel) return { name: forLabel, crossedBoundary };

  const wrapping = el.closest('label');
  if (wrapping && wrapping !== el && wrapping.textContent) {
    return { name: cap(wrapping.textContent), crossedBoundary };
  }

  // Preceding sibling that looks like a label (short text, no nested control). A <label>
  // with a `for` pointing at a DIFFERENT element is explicitly bound elsewhere -- never
  // borrow it for this field (that misclassifies the next unlabelled input on the page).
  const ownId = (el as HTMLElement).id;
  const looksLikeLabel = (e: Element): boolean => {
    if (e.querySelector('input, select, textarea, button')) return false;
    const forAttr = e.tagName === 'LABEL' ? e.getAttribute('for') : null;
    if (forAttr && forAttr !== ownId) return false;
    const t = (e.textContent || '').trim();
    return t.length > 0 && t.length <= 80;
  };
  let node: Element | null = el;
  for (let hop = 0; node && hop < 3; hop++, node = node.parentElement) {
    let prev = node.previousElementSibling;
    for (let back = 0; prev && back < 3; back++, prev = prev.previousElementSibling) {
      if (looksLikeLabel(prev)) return { name: cap(prev.textContent || ''), crossedBoundary };
    }
  }

  // Table cell / form-row wrapper.
  const cell = el.closest('td, th');
  if (cell) {
    for (let sib = cell.previousElementSibling, n = 0; sib && n < 3; sib = sib.previousElementSibling, n++) {
      if (sib.querySelector('input, select, textarea')) continue;
      const t = (sib.textContent || '').trim();
      if (t) return { name: cap(t), crossedBoundary };
    }
  }
  const row = el.closest('.form-group, .form-field, .form-row, .field, .question, .mb-3, [class*="col-"]');
  const rowLabel = row?.querySelector('label, .label, .control-label, .field-label');
  if (rowLabel?.textContent?.trim()) return { name: cap(rowLabel.textContent), crossedBoundary };

  for (const attr of ['placeholder', 'title']) {
    const v = el.getAttribute(attr);
    if (v && v.trim()) return { name: cap(v), crossedBoundary };
  }

  return { name: '', crossedBoundary };
}

/**
 * All fillable controls under `root`, descending through open shadow roots and same-origin
 * iframes. Each result carries whether reaching it crossed a shadow/iframe boundary.
 */
export function deepQueryControls(
  root: Document | ShadowRoot = document,
  crossed = false,
  depth = 0,
  seen = new Set<Element>(),
): Array<{ el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement; crossedBoundary: boolean }> {
  if (depth > 8) return [];
  const out: Array<{ el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement; crossedBoundary: boolean }> = [];

  for (const el of root.querySelectorAll<HTMLElement>('input, textarea, select, [contenteditable="true"]')) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      out.push({ el, crossedBoundary: crossed });
    }
  }

  // Open shadow roots.
  for (const host of root.querySelectorAll<HTMLElement>('*')) {
    if (host.shadowRoot) {
      out.push(...deepQueryControls(host.shadowRoot, true, depth + 1, seen));
    }
  }

  // Same-origin iframes.
  for (const frame of root.querySelectorAll<HTMLIFrameElement>('iframe, frame')) {
    const doc = sameOriginDoc(frame as HTMLIFrameElement);
    if (doc) out.push(...deepQueryControls(doc, true, depth + 1, seen));
  }

  return out;
}

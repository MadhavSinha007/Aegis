/**
 * Page-scan content script — Phase 1 "Scan page" perception, ported from
 * src/content/content.js into the merged TypeScript extension.
 *
 * Self-contained: chrome.scripting.executeScript injects one bundled file and this
 * runs in Chrome's isolated content-script world. It reads the DOM, builds a
 * PageSnapshot, and (optionally) draws the Set-of-Marks overlay. It never calls
 * fetch(). The screenshot is captured by the background, kept there, and never
 * reaches this script.
 */
import {
  PROTOCOL_VERSION,
  OP,
  type Envelope,
  type ElementRecord,
  type OpaqueRegion,
  type PageSnapshot,
  type Rect,
  type TextRun,
} from './agent-protocol';
import {
  MAX_ELEMENTS,
  MAX_TEXT_RUNS,
  MIN_OPAQUE_AREA,
  NAME_CAP,
  TEXT_CAP,
  cap,
  clampRect,
  r2,
  sensitivityOf,
} from './pagescan-core';
import { resolveAccessibleName } from './dom-accessible-name';

(() => {
  const world = globalThis as typeof globalThis & { __sihPageScanInstalled?: boolean };
  if (world.__sihPageScanInstalled) return;
  world.__sihPageScanInstalled = true;

  const markIds = new WeakMap<Element, number>();

  const INTERACTIVE_SELECTOR = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary', 'label[for]',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
    '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="option"]',
    '[role="combobox"]', '[role="textbox"]', '[role="searchbox"]', '[role="slider"]', '[role="spinbutton"]',
    '[onclick]', '[contenteditable=""]', '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  const OPAQUE_SELECTOR = 'img, canvas, video, svg, iframe, embed, object, picture';

  const vw = () => window.innerWidth || document.documentElement.clientWidth;
  const vh = () => window.innerHeight || document.documentElement.clientHeight;
  const toRect = (r: DOMRect | DOMRectReadOnly): Rect => ({ x: r2(r.left), y: r2(r.top), w: r2(r.width), h: r2(r.height) });
  const intersectsViewport = (r: DOMRect | DOMRectReadOnly) => r.bottom > 0 && r.right > 0 && r.top < vh() && r.left < vw();
  const clamp = (rect: Rect) => clampRect(rect, vw(), vh());

  function deepQueryAll(root: ParentNode, selector: string, out: Element[] = [], depth = 0): Element[] {
    if (depth > 12) return out;
    let found: NodeListOf<Element>;
    try { found = root.querySelectorAll(selector); } catch { return out; }
    for (const el of found) out.push(el);
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) deepQueryAll(el.shadowRoot, selector, out, depth + 1);
    }
    return out;
  }

  function isRendered(el: Element): boolean {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (cs.display === 'none') return false;
    if (parseFloat(cs.opacity) < 0.05) return false;
    if (el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') return false;
    if ((el as HTMLInputElement).disabled === true) return false;
    return true;
  }

  /** Occlusion test: sample three points; reachable if any hit resolves to the
   *  element, an ancestor, a descendant, or its shadow host. */
  function isReachable(el: Element, rect: Rect): boolean {
    const root = el.getRootNode() as Document | ShadowRoot;
    const pick: DocumentOrShadowRoot = 'elementFromPoint' in root ? root : document;
    const pts = [
      [rect.x + rect.w / 2, rect.y + rect.h / 2],
      [rect.x + rect.w * 0.25, rect.y + rect.h * 0.3],
      [rect.x + rect.w * 0.75, rect.y + rect.h * 0.7],
    ];
    for (const [px, py] of pts) {
      if (px < 0 || py < 0 || px >= vw() || py >= vh()) continue;
      let hit: Element | null;
      try { hit = pick.elementFromPoint(px, py); } catch { continue; }
      if (!hit) continue;
      if (hit === el || el.contains(hit) || hit.contains(el)) return true;
      if (root instanceof ShadowRoot && hit === root.host) return true;
    }
    return false;
  }

  // input types that are a trigger/toggle, not a free-text value.
  const BUTTONISH_INPUT = new Set(['button', 'submit', 'reset', 'image']);
  /** True when the element holds a user-entered VALUE that could be sensitive -- a text-ish
   *  input, a textarea, a select, or a contenteditable. Links / buttons / tabs / [tabindex]
   *  spans do not, so field sensitivity does not apply to them. */
  function holdsValue(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (tag === 'textarea' || tag === 'select') return true;
    if (el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === '') return true;
    if (tag === 'input') return !BUTTONISH_INPUT.has((el.getAttribute('type') || 'text').toLowerCase());
    const role = (el.getAttribute('role') || '').toLowerCase();
    return role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton';
  }

  function accessibleName(el: Element): string {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim().slice(0, NAME_CAP);
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const parts = labelledby.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean)
        .map((n) => cap(n!.textContent || '', 60));
      if (parts.length) return parts.join(' ').slice(0, NAME_CAP);
    }
    const id = (el as HTMLElement).id;
    if (id) {
      const lab = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (lab) { const t = cap(lab.textContent || ''); if (t) return t; }
    }
    const wrapping = el.closest('label');
    if (wrapping && wrapping !== el) { const t = cap(wrapping.textContent || ''); if (t) return t; }

    // Table / div-grid layouts with no for=/label: the caption sits in a preceding
    // sibling cell of the field's own <td>, or is the plain text of a form-row wrapper.
    // Real gov / enterprise portals are built this way and ship no autocomplete tokens.
    const cell = el.closest('td, th');
    if (cell) {
      for (let sib = cell.previousElementSibling, n = 0; sib && n < 3; sib = sib.previousElementSibling, n++) {
        if (sib.querySelector('input, select, textarea')) continue;
        const t = cap(sib.textContent || '');
        if (t) return t;
      }
    }
    const row = el.closest('.form-group, .form-field, .form-row, .field, .question, .mb-3');
    const rowLabel = row?.querySelector('label, .label, .control-label, .field-label');
    if (rowLabel) { const t = cap(rowLabel.textContent || ''); if (t) return t; }

    for (const attr of ['alt', 'placeholder', 'title', 'name']) {
      const v = el.getAttribute(attr);
      if (v && v.trim()) return v.trim().slice(0, NAME_CAP);
    }
    const input = el as HTMLInputElement;
    if (el.tagName === 'INPUT' && (input.type === 'submit' || input.type === 'button') && input.value) {
      return String(input.value).slice(0, NAME_CAP);
    }
    const own = cap(el.textContent || '');
    if (own) return own;
    const img = el.querySelector('img[alt]');
    if (img?.getAttribute('alt')) return img.getAttribute('alt')!.slice(0, NAME_CAP);
    return '';
  }

  function roleOf(el: Element): string {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'button';
    if (tag === 'input') {
      const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (['submit', 'button', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      return 'textbox';
    }
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return 'generic';
  }

  function collectInteractive(): ElementRecord[] {
    const raw = deepQueryAll(document, INTERACTIVE_SELECTOR);
    const seen = new Set<Element>();
    const candidates: { el: Element; rect: Rect; area: number }[] = [];
    for (const el of raw) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isRendered(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (!intersectsViewport(r)) continue;
      const rect = clamp(toRect(r));
      if (rect.w < 2 || rect.h < 2) continue;
      if (!isReachable(el, rect)) continue;
      candidates.push({ el, rect, area: rect.w * rect.h });
    }
    const kept = candidates.filter((c) => !candidates.some((other) => {
      if (other === c) return false;
      if (!c.el.contains(other.el)) return false;
      return other.area > c.area * 0.6;
    }));
    kept.sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x));

    const out: ElementRecord[] = [];
    for (const c of kept.slice(0, MAX_ELEMENTS)) {
      const el = c.el as HTMLInputElement;
      const id = out.length + 1;
      markIds.set(c.el, id);
      // A real data-entry element: <input> (non-button), <textarea>, <select>,
      // [contenteditable], or an ARIA textbox/combobox/spinbutton. Everything else in the
      // interactive inventory (links, buttons, carousel controls, nav icons, [tabindex]
      // spans) is NOT a field -- its `sensitivity` stays `none` and it is excluded from the
      // "sensitive fields" count entirely.
      const dataEntry = holdsValue(el);
      out.push({
        id,
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        type: (el.getAttribute('type') || '').toLowerCase() || null,
        name: accessibleName(el),
        rect: c.rect,
        interactive: true,
        isDataEntry: dataEntry,
        valueLen: typeof el.value === 'string' ? el.value.length : 0,
        domHints: {
          autocomplete: el.getAttribute('autocomplete'),
          inputmode: el.getAttribute('inputmode'),
          nameAttr: el.getAttribute('name'),
          hasPlaceholder: !!el.getAttribute('placeholder'),
          required: el.required === true || el.getAttribute('aria-required') === 'true',
          readOnly: el.readOnly === true,
        },
        ...(() => {
          if (!dataEntry) return { sensitivity: { level: 'none' as const, reasons: [] as string[] }, unscored: false };
          const resolved = resolveAccessibleName(el);
          const r = sensitivityOf({
            tag: el.tagName,
            type: el.getAttribute('type') || '',
            autocomplete: el.getAttribute('autocomplete') || '',
            nameAttr: `${el.getAttribute('name') || ''} ${el.id || ''}`,
            label: resolved.name || accessibleName(el),
            crossedBoundary: resolved.crossedBoundary,
            placeholder: `${el.getAttribute('placeholder') || ''} ${el.getAttribute('title') || ''}`,
            authorMarked: el.getAttribute('data-sensitive') != null,
          });
          return { sensitivity: { level: r.level, reasons: r.reasons }, unscored: r.unscored };
        })(),
        inShadow: el.getRootNode() instanceof ShadowRoot,
      });
    }
    return out;
  }

  function collectOpaqueRegions(): OpaqueRegion[] {
    const els = deepQueryAll(document, OPAQUE_SELECTOR);
    const out: OpaqueRegion[] = [];
    for (const el of els) {
      if (!isRendered(el)) continue;
      const r = el.getBoundingClientRect();
      if (!intersectsViewport(r)) continue;
      const rect = clamp(toRect(r));
      const area = rect.w * rect.h;
      if (area < MIN_OPAQUE_AREA) continue;
      const tag = el.tagName.toLowerCase();
      let sameOrigin = true;
      if (tag === 'iframe' || tag === 'embed' || tag === 'object') {
        try { sameOrigin = !!(el as HTMLIFrameElement).contentDocument; } catch { sameOrigin = false; }
      } else if (tag === 'img' && (el as HTMLImageElement).currentSrc) {
        try { sameOrigin = new URL((el as HTMLImageElement).currentSrc, location.href).origin === location.origin; }
        catch { sameOrigin = false; }
      }
      out.push({
        kind: (tag === 'picture' ? 'img' : tag) as OpaqueRegion['kind'],
        rect,
        area: Math.round(area),
        alt: (el.getAttribute('alt') || '').slice(0, 80) || null,
        sameOrigin,
      });
    }
    out.sort((a, b) => b.area - a.area);
    return out.slice(0, 120);
  }

  function collectTextRuns(): TextRun[] {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const raw = node.nodeValue;
        if (!raw || raw.trim().length < 2) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TITLE') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const out: TextRun[] = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (out.length >= MAX_TEXT_RUNS) break;
      const parent = node.parentElement;
      if (!parent || !isRendered(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      if (!rects.length) continue;
      const text = (node.nodeValue || '').replace(/\s+/g, ' ').trim().slice(0, TEXT_CAP);
      const editable = parent.isContentEditable;
      let elementId: number | null = null;
      let cur: Element | null = parent;
      for (let i = 0; i < 5 && cur; i++, cur = cur.parentElement) {
        const m = markIds.get(cur);
        if (m) { elementId = m; break; }
      }
      for (const r of rects) {
        if (out.length >= MAX_TEXT_RUNS) break;
        if (!intersectsViewport(r)) continue;
        if (r.width < 2 || r.height < 2) continue;
        out.push({ text, rect: clamp(toRect(r)), elementId, editable, lineOf: rects.length });
      }
    }
    return out;
  }

  function buildSnapshot(): PageSnapshot {
    const t: Record<string, number> = {};
    const mark = <T>(k: string, fn: () => T): T => {
      const s = performance.now();
      const v = fn();
      t[k] = r2(performance.now() - s);
      return v;
    };
    const elements = mark('elements', collectInteractive);
    const opaqueRegions = mark('opaque', collectOpaqueRegions);
    const textRuns = mark('text', collectTextRuns);

    // "Sensitive fields" is a count of DATA-ENTRY elements only. It is computed over the
    // subset of `elements` that are real inputs (`isDataEntry`), never the whole interactive
    // inventory -- so on a content page (nav icons, carousel controls, headline links, no
    // <form>) the count is structurally 0, not "1 per link". sensitiveHigh + sensitiveLow
    // can never exceed dataEntryCount.
    const dataEntry = elements.filter(e => e.isDataEntry);
    const sensCounts = { none: 0, low: 0, high: 0, critical: 0 } as Record<string, number>;
    for (const e of dataEntry) sensCounts[e.sensitivity.level] = (sensCounts[e.sensitivity.level] ?? 0) + 1;
    return {
      url: location.href,
      origin: location.origin,
      title: document.title,
      capturedAt: Date.now(),
      viewport: {
        w: vw(), h: vh(), dpr: window.devicePixelRatio || 1,
        scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY),
        docH: Math.round(document.documentElement.scrollHeight),
      },
      elements,
      opaqueRegions,
      textRuns,
      stats: {
        elements: elements.length,
        dataEntryFields: dataEntry.length,
        opaqueRegions: opaqueRegions.length,
        opaquePixels: opaqueRegions.reduce((a, o) => a + o.area, 0),
        viewportPixels: vw() * vh(),
        textRuns: textRuns.length,
        textChars: textRuns.reduce((a, r) => a + r.text.length, 0),
        // Hard invariant: never more sensitive fields than data-entry fields. CRITICAL folds
        // into the HIGH count for the summary (both are "sensitive, withheld"); the per-field
        // sensitivity level still carries the tier.
        sensitiveHigh: Math.min(sensCounts.high + sensCounts.critical, dataEntry.length),
        sensitiveLow: Math.min(sensCounts.low, dataEntry.length - sensCounts.high - sensCounts.critical),
        sensitiveCritical: Math.min(sensCounts.critical, dataEntry.length),
        crossOriginFrames: opaqueRegions.filter((o) => o.kind === 'iframe' && !o.sameOrigin).length,
      },
      timings: t,
    };
  }

  // --------------------------------------------------------------- overlay

  const OVERLAY_ID = '__sih_agent_overlay';
  const hideOverlay = () => document.getElementById(OVERLAY_ID)?.remove();

  function showOverlay(elements: ElementRecord[]) {
    hideOverlay();
    const host = document.createElement('div');
    host.id = OVERLAY_ID;
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .b{position:fixed;box-sizing:border-box;border:1.5px solid #185FA5;border-radius:3px;pointer-events:none}
      .b.low{border-color:#BA7517}
      .b.high{border-color:#A32D2D;background:rgba(163,45,45,.14)}
      .b.critical{border:2px solid #7A0C0C;background:rgba(122,12,12,.20)}
      .b.unscored{border-style:dashed;border-color:#BA7517}
      .t{position:fixed;font:500 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;
         color:#fff;background:#185FA5;padding:0 4px;border-radius:3px;pointer-events:none;white-space:nowrap}
      .t.low{background:#BA7517}
      .t.high{background:#A32D2D}
      .t.critical{background:#7A0C0C}
      .t.unscored{background:#BA7517}`;
    shadow.append(style);
    const frag = document.createDocumentFragment();
    for (const e of elements) {
      const lvl = e.sensitivity.level;
      // critical > high > low; a floor-only HIGH renders as "unscored" (dashed).
      const cls = e.unscored ? ' unscored'
        : lvl === 'critical' ? ' critical'
        : lvl === 'high' ? ' high'
        : lvl === 'low' ? ' low'
        : '';
      const box = document.createElement('div');
      box.className = 'b' + cls;
      box.style.cssText = `left:${e.rect.x}px;top:${e.rect.y}px;width:${e.rect.w}px;height:${e.rect.h}px`;
      const tag = document.createElement('div');
      tag.className = 't' + cls;
      tag.textContent = String(e.id);
      const ty = e.rect.y > 16 ? e.rect.y - 15 : e.rect.y + 1;
      tag.style.cssText = `left:${e.rect.x}px;top:${ty}px`;
      frag.append(box, tag);
    }
    shadow.append(frag);
    (document.body || document.documentElement).append(host);
  }

  // --------------------------------------------------------------- routing

  chrome.runtime.onMessage.addListener((msg: Envelope, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (!msg || msg.v !== PROTOCOL_VERSION || msg.kind !== 'REQ') return false;
    const res = (payload: unknown) =>
      sendResponse({ v: PROTOCOL_VERSION, id: msg.id, kind: 'RES', op: msg.op, payload, ts: Date.now() });
    try {
      switch (msg.op) {
        case OP.PAGE_PING:
          res({ alive: true, href: location.href });
          return true;
        case OP.PAGE_SNAPSHOT: {
          const started = performance.now();
          const snap = buildSnapshot();
          snap.timings.total = r2(performance.now() - started);
          if ((msg.payload as { overlay?: boolean })?.overlay) showOverlay(snap.elements);
          res({ snapshot: snap });
          return true;
        }
        case OP.PAGE_OVERLAY_SHOW:
          showOverlay(buildSnapshot().elements);
          res({ shown: true });
          return true;
        case OP.PAGE_OVERLAY_HIDE:
          hideOverlay();
          res({ shown: false });
          return true;
        default:
          return false;
      }
    } catch (err) {
      sendResponse({
        v: PROTOCOL_VERSION, id: msg.id, kind: 'RES', op: msg.op,
        error: { code: 'content_error', detail: String((err as Error)?.message || err) }, ts: Date.now(),
      });
      return true;
    }
  });

  addEventListener('scroll', hideOverlay, { passive: true, once: true });
})();

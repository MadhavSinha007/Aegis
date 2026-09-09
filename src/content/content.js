/**
 * Content script. Self-contained on purpose: chrome.scripting.executeScript
 * injects a single file and ES module imports are not available there.
 * Op strings must stay in sync with src/lib/protocol.js.
 */
(() => {
  if (window.__sihAgentInstalled) return;
  window.__sihAgentInstalled = true;

  const api = globalThis.browser ?? globalThis.chrome;

  const OP_SNAPSHOT = 'page.snapshot';
  const OP_OVERLAY_SHOW = 'page.overlay.show';
  const OP_OVERLAY_HIDE = 'page.overlay.hide';
  const OP_PING = 'page.ping';

  const MAX_ELEMENTS = 300;
  const MAX_TEXT_RUNS = 900;
  const MIN_OPAQUE_AREA = 32 * 32;
  const NAME_CAP = 120;
  const TEXT_CAP = 240;

  const INTERACTIVE_SELECTOR = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary', 'label[for]',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]', '[role="switch"]',
    '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]', '[role="option"]',
    '[role="combobox"]', '[role="textbox"]', '[role="searchbox"]', '[role="slider"]', '[role="spinbutton"]',
    '[onclick]', '[contenteditable=""]', '[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  const OPAQUE_SELECTOR = 'img, canvas, video, svg, iframe, embed, object, picture';

  // ---------------------------------------------------------------- utilities

  const vw = () => window.innerWidth || document.documentElement.clientWidth;
  const vh = () => window.innerHeight || document.documentElement.clientHeight;

  function r2(n) { return Math.round(n * 100) / 100; }

  function toRect(r) {
    return { x: r2(r.left), y: r2(r.top), w: r2(r.width), h: r2(r.height) };
  }

  function intersectsViewport(r) {
    return r.bottom > 0 && r.right > 0 && r.top < vh() && r.left < vw();
  }

  function clampToViewport(rect) {
    const x = Math.max(0, rect.x);
    const y = Math.max(0, rect.y);
    const w = Math.min(rect.x + rect.w, vw()) - x;
    const h = Math.min(rect.y + rect.h, vh()) - y;
    return { x: r2(x), y: r2(y), w: r2(Math.max(0, w)), h: r2(Math.max(0, h)) };
  }

  /** Query across the light DOM and every open shadow root beneath it. */
  function deepQueryAll(root, selector, out = [], depth = 0) {
    if (depth > 12) return out;
    let found;
    try { found = root.querySelectorAll(selector); } catch { return out; }
    for (const el of found) out.push(el);
    const hosts = root.querySelectorAll('*');
    for (const el of hosts) {
      if (el.shadowRoot) deepQueryAll(el.shadowRoot, selector, out, depth + 1);
    }
    return out;
  }

  function isRendered(el) {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false;
    if (cs.display === 'none') return false;
    if (parseFloat(cs.opacity) < 0.05) return false;
    if (el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.disabled === true) return false;
    return true;
  }

  /**
   * Occlusion test. Sample three points; the element counts as reachable if any
   * hit resolves to itself, an ancestor, or a descendant. This is what removes
   * elements sitting behind modals and cookie banners, and it is the single
   * biggest driver of element-inventory precision.
   */
  function isReachable(el, rect) {
    const root = el.getRootNode();
    const pick = root && root.elementFromPoint ? root : document;
    const pts = [
      [rect.x + rect.w / 2, rect.y + rect.h / 2],
      [rect.x + rect.w * 0.25, rect.y + rect.h * 0.3],
      [rect.x + rect.w * 0.75, rect.y + rect.h * 0.7],
    ];
    for (const [px, py] of pts) {
      if (px < 0 || py < 0 || px >= vw() || py >= vh()) continue;
      let hit;
      try { hit = pick.elementFromPoint(px, py); } catch { continue; }
      if (!hit) continue;
      if (hit === el || el.contains(hit) || hit.contains(el)) return true;
      // shadow host case: the hit is the host of the tree our element lives in
      if (root instanceof ShadowRoot && hit === root.host) return true;
    }
    return false;
  }

  function textOf(el, cap = NAME_CAP) {
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.length > cap ? t.slice(0, cap) + '\u2026' : t;
  }

  function accessibleName(el) {
    const aria = el.getAttribute?.('aria-label');
    if (aria && aria.trim()) return aria.trim().slice(0, NAME_CAP);

    const labelledby = el.getAttribute?.('aria-labelledby');
    if (labelledby) {
      const parts = labelledby.split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => textOf(n, 60));
      if (parts.length) return parts.join(' ').slice(0, NAME_CAP);
    }

    if (el.id) {
      const lab = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lab) { const t = textOf(lab); if (t) return t; }
    }
    const wrapping = el.closest?.('label');
    if (wrapping && wrapping !== el) { const t = textOf(wrapping); if (t) return t; }

    for (const attr of ['alt', 'placeholder', 'title', 'name']) {
      const v = el.getAttribute?.(attr);
      if (v && v.trim()) return v.trim().slice(0, NAME_CAP);
    }
    if (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button') && el.value) {
      return String(el.value).slice(0, NAME_CAP);
    }
    const own = textOf(el);
    if (own) return own;
    const img = el.querySelector?.('img[alt]');
    if (img?.alt) return img.alt.slice(0, NAME_CAP);
    return '';
  }

  function roleOf(el) {
    const explicit = el.getAttribute?.('role');
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'button';
    if (tag === 'input') {
      const t = (el.type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image') return 'button';
      if (t === 'range') return 'slider';
      if (t === 'number') return 'spinbutton';
      return 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'generic';
  }

  /**
   * Phase 1 sensitivity: DOM signals only, and deliberately conservative.
   * Phase 2 replaces this with the full rule + checksum + NER cascade.
   * Anything marked HIGH here must never be transmitted in any form.
   */
  function sensitivityOf(el) {
    const reasons = [];
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute?.('type') || '').toLowerCase();
    const ac = (el.getAttribute?.('autocomplete') || '').toLowerCase();
    const nameAttr = `${el.getAttribute?.('name') || ''} ${el.id || ''}`.toLowerCase();

    if (tag === 'input' && type === 'password') reasons.push('input_type_password');
    if (/\b(cc-number|cc-csc|cc-exp)\b/.test(ac)) reasons.push('autocomplete_payment');
    if (/(password|passwd|pwd|otp|cvv|cvc|secret|token|apikey|api_key)/.test(nameAttr)) {
      reasons.push('name_attr_credential');
    }
    if (el.getAttribute?.('data-sensitive') != null) reasons.push('author_marked');

    if (reasons.length) return { level: 'high', reasons };

    const lowSignals = [];
    if (/\b(email|tel|name|given-name|family-name|street-address|postal-code|bday|sex)\b/.test(ac)) {
      lowSignals.push(`autocomplete_${ac.split(/\s+/).pop()}`);
    }
    if (tag === 'input' && ['email', 'tel', 'date'].includes(type)) lowSignals.push(`input_type_${type}`);
    if (lowSignals.length) return { level: 'low', reasons: lowSignals };

    return { level: 'none', reasons: [] };
  }

  // ------------------------------------------------------------- harvesting

  function collectInteractive() {
    const raw = deepQueryAll(document, INTERACTIVE_SELECTOR);
    const seen = new Set();
    const candidates = [];

    for (const el of raw) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (!isRendered(el)) continue;

      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      if (!intersectsViewport(r)) continue;

      const rect = clampToViewport(toRect(r));
      if (rect.w < 2 || rect.h < 2) continue;
      if (!isReachable(el, rect)) continue;

      candidates.push({ el, rect, area: rect.w * rect.h });
    }

    // Collapse nested interactives (<a><button>...): keep the innermost, which is
    // what a click actually lands on.
    const kept = candidates.filter((c) => {
      return !candidates.some((other) => {
        if (other === c) return false;
        if (!c.el.contains(other.el)) return false;
        return other.area > c.area * 0.6;
      });
    });

    kept.sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x));

    const out = [];
    for (const c of kept.slice(0, MAX_ELEMENTS)) {
      const el = c.el;
      const id = out.length + 1;
      el.__sihMarkId = id;
      out.push({
        id,
        tag: el.tagName.toLowerCase(),
        role: roleOf(el),
        type: (el.getAttribute?.('type') || '').toLowerCase() || null,
        name: accessibleName(el),
        rect: c.rect,
        interactive: true,
        valueLen: typeof el.value === 'string' ? el.value.length : 0,
        domHints: {
          autocomplete: el.getAttribute?.('autocomplete') || null,
          inputmode: el.getAttribute?.('inputmode') || null,
          nameAttr: el.getAttribute?.('name') || null,
          hasPlaceholder: !!el.getAttribute?.('placeholder'),
          required: el.required === true || el.getAttribute?.('aria-required') === 'true',
          readOnly: el.readOnly === true,
        },
        sensitivity: sensitivityOf(el),
        inShadow: el.getRootNode() instanceof ShadowRoot,
      });
    }
    return out;
  }

  /**
   * Everything the DOM cannot describe in text. Phase 3 runs the face detector,
   * OCR and the ViT classifier on exactly these rects. Nothing else gets pixels.
   */
  function collectOpaqueRegions() {
    const els = deepQueryAll(document, OPAQUE_SELECTOR);
    const out = [];
    for (const el of els) {
      if (!isRendered(el)) continue;
      const r = el.getBoundingClientRect();
      if (!intersectsViewport(r)) continue;
      const rect = clampToViewport(toRect(r));
      const area = rect.w * rect.h;
      if (area < MIN_OPAQUE_AREA) continue;

      const tag = el.tagName.toLowerCase();
      let sameOrigin = true;
      if (tag === 'iframe' || tag === 'embed' || tag === 'object') {
        try { sameOrigin = !!el.contentDocument; } catch { sameOrigin = false; }
      } else if (tag === 'img' && el.currentSrc) {
        try { sameOrigin = new URL(el.currentSrc, location.href).origin === location.origin; }
        catch { sameOrigin = false; }
      }

      out.push({
        kind: tag === 'picture' ? 'img' : tag,
        rect,
        area: Math.round(area),
        alt: (el.getAttribute?.('alt') || '').slice(0, 80) || null,
        sameOrigin,
      });
    }
    out.sort((a, b) => b.area - a.area);
    return out.slice(0, 120);
  }

  /**
   * Text as line boxes, not element boxes. Range.getClientRects() gives one rect
   * per rendered line, which is the granularity redaction needs.
   */
  function collectTextRuns() {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const raw = node.nodeValue;
        if (!raw || raw.trim().length < 2) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        const tag = p.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TITLE') {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const out = [];
    let node;
    while ((node = walker.nextNode())) {
      if (out.length >= MAX_TEXT_RUNS) break;
      const parent = node.parentElement;
      if (!parent || !isRendered(parent)) continue;

      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      if (!rects.length) continue;

      const text = node.nodeValue.replace(/\s+/g, ' ').trim().slice(0, TEXT_CAP);
      const editable = parent.isContentEditable;
      const markId = (() => {
        let cur = parent;
        for (let i = 0; i < 5 && cur; i++, cur = cur.parentElement) {
          if (cur.__sihMarkId) return cur.__sihMarkId;
        }
        return null;
      })();

      // Single-line runs are the common case; multi-line runs get one entry per
      // line box so a redaction box never spans a paragraph.
      for (const r of rects) {
        if (out.length >= MAX_TEXT_RUNS) break;
        if (!intersectsViewport(r)) continue;
        if (r.width < 2 || r.height < 2) continue;
        out.push({
          text: rects.length === 1 ? text : text,
          rect: clampToViewport(toRect(r)),
          elementId: markId,
          editable,
          lineOf: rects.length,
        });
      }
    }
    return out;
  }

  function buildSnapshot() {
    const t = {};
    const mark = (k, fn) => { const s = performance.now(); const v = fn(); t[k] = r2(performance.now() - s); return v; };

    const elements = mark('elements', collectInteractive);
    const opaqueRegions = mark('opaque', collectOpaqueRegions);
    const textRuns = mark('text', collectTextRuns);

    const sensCounts = { none: 0, low: 0, high: 0 };
    for (const e of elements) sensCounts[e.sensitivity.level]++;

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
        opaqueRegions: opaqueRegions.length,
        opaquePixels: opaqueRegions.reduce((a, o) => a + o.area, 0),
        viewportPixels: vw() * vh(),
        textRuns: textRuns.length,
        textChars: textRuns.reduce((a, r) => a + r.text.length, 0),
        sensitiveHigh: sensCounts.high,
        sensitiveLow: sensCounts.low,
        crossOriginFrames: opaqueRegions.filter((o) => o.kind === 'iframe' && !o.sameOrigin).length,
      },
      timings: t,
    };
  }

  // --------------------------------------------------------------- overlay

  const OVERLAY_ID = '__sih_agent_overlay';

  function hideOverlay() {
    document.getElementById(OVERLAY_ID)?.remove();
  }

  function showOverlay(elements) {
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
      .t{position:fixed;font:500 11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;
         color:#fff;background:#185FA5;padding:0 4px;border-radius:3px;pointer-events:none;white-space:nowrap}
      .t.low{background:#BA7517}
      .t.high{background:#A32D2D}
    `;
    shadow.append(style);

    const frag = document.createDocumentFragment();
    for (const e of elements) {
      const lvl = e.sensitivity.level;
      const cls = lvl === 'high' ? ' high' : lvl === 'low' ? ' low' : '';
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

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.v !== 1 || msg.kind !== 'REQ') return false;
    const res = (payload) => sendResponse({ v: 1, id: msg.id, kind: 'RES', op: msg.op, payload, ts: Date.now() });

    try {
      switch (msg.op) {
        case OP_PING:
          res({ alive: true, href: location.href });
          return true;
        case OP_SNAPSHOT: {
          const started = performance.now();
          const snap = buildSnapshot();
          snap.timings.total = r2(performance.now() - started);
          if (msg.payload?.overlay) showOverlay(snap.elements);
          res({ snapshot: snap });
          return true;
        }
        case OP_OVERLAY_SHOW:
          showOverlay(buildSnapshot().elements);
          res({ shown: true });
          return true;
        case OP_OVERLAY_HIDE:
          hideOverlay();
          res({ shown: false });
          return true;
        default:
          return false;
      }
    } catch (err) {
      sendResponse({ v: 1, id: msg.id, kind: 'RES', op: msg.op, error: { code: 'content_error', detail: String(err?.message || err) }, ts: Date.now() });
      return true;
    }
  });

  addEventListener('scroll', hideOverlay, { passive: true, once: true });
})();

/**
 * Paste this whole file into the DevTools console on any page and press enter.
 *
 * It re-implements just enough of content.js to measure the two numbers that
 * decide Phase 3's design, without needing the extension loaded. Use it on real
 * sites you would never want to load an unpacked extension into.
 *
 * Returns the raw object as well as printing, so you can do:
 *   const r = __aegisProbe(); copy(JSON.stringify(r))
 *
 * This is a measurement tool, not production code. Phase 5 replaces it with a
 * harness that drives the real content script.
 */
window.__aegisProbe = function probe() {
  const vw = innerWidth, vh = innerHeight;
  const t = {};
  const time = (k, fn) => { const s = performance.now(); const v = fn(); t[k] = +(performance.now() - s).toFixed(1); return v; };

  const INTERACTIVE = [
    'a[href]','button','input:not([type="hidden"])','select','textarea','summary','label[for]',
    '[role="button"]','[role="link"]','[role="checkbox"]','[role="radio"]','[role="switch"]',
    '[role="tab"]','[role="menuitem"]','[role="option"]','[role="combobox"]','[role="textbox"]',
    '[role="searchbox"]','[role="slider"]','[onclick]','[contenteditable="true"]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');
  const OPAQUE = 'img, canvas, video, svg, iframe, embed, object, picture';

  function deepAll(root, sel, out = [], d = 0) {
    if (d > 12) return out;
    try { out.push(...root.querySelectorAll(sel)); } catch { return out; }
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) deepAll(el.shadowRoot, sel, out, d + 1);
    return out;
  }
  function rendered(el) {
    const cs = getComputedStyle(el);
    return !(cs.visibility === 'hidden' || cs.display === 'none' || parseFloat(cs.opacity) < 0.05
             || el.getAttribute('aria-hidden') === 'true' || el.disabled === true);
  }
  function inView(r) { return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw; }
  function clamp(r) {
    const x = Math.max(0, r.left), y = Math.max(0, r.top);
    return { x, y, w: Math.max(0, Math.min(r.right, vw) - x), h: Math.max(0, Math.min(r.bottom, vh) - y) };
  }
  function reachable(el, b) {
    const root = el.getRootNode();
    const pick = root && root.elementFromPoint ? root : document;
    for (const [px, py] of [[b.x + b.w / 2, b.y + b.h / 2], [b.x + b.w * .25, b.y + b.h * .3], [b.x + b.w * .75, b.y + b.h * .7]]) {
      if (px < 0 || py < 0 || px >= vw || py >= vh) continue;
      let hit; try { hit = pick.elementFromPoint(px, py); } catch { continue; }
      if (hit && (hit === el || el.contains(hit) || hit.contains(el))) return true;
      if (root instanceof ShadowRoot && hit === root.host) return true;
    }
    return false;
  }

  // ---- interactive elements (with and without the occlusion filter, so you can
  //      see exactly what occlusion filtering is buying you) --------------------
  let rawCount = 0;
  const elements = time('elements', () => {
    const kept = [];
    for (const el of new Set(deepAll(document, INTERACTIVE))) {
      if (!rendered(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || !inView(r)) continue;
      rawCount++;
      const b = clamp(r);
      if (b.w < 2 || b.h < 2) continue;
      if (!reachable(el, b)) continue;
      kept.push({ el, b, area: b.w * b.h });
    }
    return kept.filter(c => !kept.some(o => o !== c && c.el.contains(o.el) && o.area > c.area * .6));
  });

  // ---- opaque regions -------------------------------------------------------
  const opaque = time('opaque', () => {
    const out = [];
    for (const el of new Set(deepAll(document, OPAQUE))) {
      if (!rendered(el)) continue;
      const r = el.getBoundingClientRect();
      if (!inView(r)) continue;
      const b = clamp(r);
      const area = b.w * b.h;
      if (area < 32 * 32) continue;
      const tag = el.tagName.toLowerCase();
      out.push({
        kind: tag === 'picture' ? 'img' : tag,
        area,
        w: Math.round(b.w), h: Math.round(b.h),
        src: (el.currentSrc || el.src || el.getAttribute('src') || '').slice(0, 140) || null,
      });
    }
    return out.sort((a, b) => b.area - a.area);
  });

  // ---- text line boxes ------------------------------------------------------
  const textRuns = time('text', () => {
    const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!n.nodeValue || n.nodeValue.trim().length < 2) return NodeFilter.FILTER_REJECT;
        const p = n.parentElement; if (!p) return NodeFilter.FILTER_REJECT;
        return /^(SCRIPT|STYLE|NOSCRIPT|TITLE)$/.test(p.tagName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      },
    });
    let n, count = 0, chars = 0;
    while ((n = w.nextNode()) && count < 900) {
      if (!n.parentElement || !rendered(n.parentElement)) continue;
      const rg = document.createRange(); rg.selectNodeContents(n);
      for (const r of rg.getClientRects()) {
        if (!inView(r) || r.width < 2 || r.height < 2) continue;
        count++; chars += n.nodeValue.trim().length;
      }
    }
    return { count, chars };
  });

  // ---- the numbers that matter ---------------------------------------------
  const vpPixels = vw * vh;
  const opaquePixels = opaque.reduce((a, o) => a + o.area, 0);
  const areaPct = (opaquePixels / vpPixels) * 100;

  // Inference COST tracks region count, not region area. One 900x620 canvas is
  // one model call; sixty 120x90 thumbnails are sixty. Bucket by size, and
  // dedupe by src, because repeated avatars and icons are one unique crop.
  const big = opaque.filter(o => o.w >= 224 && o.h >= 224);
  const mid = opaque.filter(o => !(o.w >= 224 && o.h >= 224) && o.w >= 96 && o.h >= 96);
  const small = opaque.filter(o => o.w < 96 || o.h < 96);
  const uniqueSrc = new Set(opaque.map(o => o.src || 'inline')).size;

  const out = {
    url: location.href.slice(0, 110),
    viewport: `${vw}x${vh}`,
    elements: { kept: elements.length, beforeOcclusionFilter: rawCount, droppedByOcclusion: rawCount - elements.length },
    opaque: {
      total: opaque.length,
      unique: uniqueSrc,
      big: big.length, mid: mid.length, small: small.length,
      areaPct: +areaPct.toFixed(1),
      largest: opaque.slice(0, 3).map(o => `${o.kind} ${o.w}x${o.h}`),
    },
    text: textRuns,
    timings: { ...t, total: +Object.values(t).reduce((a, b) => a + b, 0).toFixed(1) },
  };

  console.log('%c aegis probe ', 'background:#0d3550;color:#fff;padding:2px 6px;border-radius:3px', out.url);
  console.table({
    'interactive elements':   { value: out.elements.kept,   note: `${out.elements.droppedByOcclusion} dropped as occluded` },
    'opaque regions':         { value: out.opaque.total,    note: `${out.opaque.unique} unique · ${out.opaque.big} big / ${out.opaque.mid} mid / ${out.opaque.small} small` },
    'opaque area of viewport':{ value: `${out.opaque.areaPct}%`, note: out.opaque.largest.join(', ') },
    'text line boxes':        { value: out.text.count,      note: `${out.text.chars} chars` },
    'snapshot time':          { value: `${out.timings.total} ms`, note: `elements ${t.elements} · opaque ${t.opaque} · text ${t.text}` },
  });
  return out;
};
__aegisProbe();

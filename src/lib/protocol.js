/**
 * Wire protocol for every message in the system.
 *
 * There are four actors:
 *   popup      - user-facing control surface
 *   background - orchestrator; owns capture, owns the network boundary
 *   content    - runs in the page; owns DOM reads and action execution
 *   host       - inference host (offscreen doc on Chrome, background on Firefox). Phase 3.
 *
 * Rules that must not be broken:
 *   1. content never calls fetch(). It has no network role at all.
 *   2. background is the ONLY actor allowed to call fetch(), and only via
 *      lib/egress.js, which asserts payload.sanitized === true. Phase 4.
 *   3. Every message is an Envelope. No bare objects.
 */

export const PROTOCOL_VERSION = 1;

export const OP = {
  // background -> content
  PAGE_SNAPSHOT: 'page.snapshot',
  OVERLAY_SHOW: 'page.overlay.show',
  OVERLAY_HIDE: 'page.overlay.hide',
  PAGE_PING: 'page.ping',

  // popup -> background
  AGENT_SCAN: 'agent.scan',
  AGENT_OVERLAY_TOGGLE: 'agent.overlayToggle',
};

export const ERR = {
  NO_TAB: 'no_active_tab',
  RESTRICTED_PAGE: 'restricted_page',
  INJECT_FAILED: 'inject_failed',
  CONTENT_TIMEOUT: 'content_timeout',
  CAPTURE_FAILED: 'capture_failed',
};

let seq = 0;

export function envelope(op, payload = {}, kind = 'REQ') {
  return {
    v: PROTOCOL_VERSION,
    id: `${Date.now().toString(36)}-${(seq++).toString(36)}`,
    kind,
    op,
    payload,
    ts: Date.now(),
  };
}

export function ok(req, payload = {}) {
  return { v: PROTOCOL_VERSION, id: req.id, kind: 'RES', op: req.op, payload, ts: Date.now() };
}

export function fail(req, code, detail = '') {
  return {
    v: PROTOCOL_VERSION,
    id: req?.id ?? 'unknown',
    kind: 'RES',
    op: req?.op ?? 'unknown',
    error: { code, detail },
    ts: Date.now(),
  };
}

/**
 * PageSnapshot - the single structure every downstream phase consumes.
 *
 * {
 *   url, title, capturedAt,
 *   viewport: { w, h, dpr, scrollX, scrollY, docH },
 *   elements: [ElementRecord],
 *   opaqueRegions: [OpaqueRegion],   // the pixel-pass work list
 *   textRuns: [TextRun],             // input to the PII scanner
 *   stats: { ... },
 *   timings: { ms per stage }
 * }
 *
 * ElementRecord {
 *   id: number            // Set-of-Marks label. Stable within one snapshot only.
 *   tag, role, type
 *   name: string          // computed accessible name, capped
 *   rect: {x,y,w,h}       // CSS px, viewport-relative, origin top-left
 *   interactive: true
 *   valueLen: number      // length only. The value itself is never harvested here.
 *   domHints: { autocomplete, inputmode, nameAttr, hasPlaceholder, required, readOnly }
 *   sensitivity: { level: 'none'|'low'|'high', reasons: string[] }
 *   inShadow: boolean
 * }
 *
 * OpaqueRegion {
 *   kind: 'img'|'canvas'|'video'|'svg'|'iframe'|'embed'
 *   rect, alt, sameOrigin, area
 * }
 *   ^ Everything the DOM cannot explain. Phase 3 runs vision models on exactly
 *     these rects and nothing else. That restriction is the whole latency budget.
 *
 * TextRun {
 *   text: string          // trimmed, capped at 240 chars
 *   rect: {x,y,w,h}       // per line box, from Range.getClientRects()
 *   elementId: number|null
 *   editable: boolean
 * }
 *   ^ Line-box rects, not element rects. Redacting "the third line of this
 *     paragraph" needs line boxes; element rects would black out the paragraph.
 */

export const SENSITIVITY = { NONE: 'none', LOW: 'low', HIGH: 'high' };

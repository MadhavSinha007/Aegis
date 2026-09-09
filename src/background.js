import { OP, ERR, envelope, ok, fail } from './lib/protocol.js';

const api = globalThis.browser ?? globalThis.chrome;

/** Long edge of the image we will eventually send. Anything larger buys the
 *  server VLM nothing and costs round-trip time. */
const TARGET_LONG_EDGE = 1024;
const JPEG_QUALITY = 0.82;
const CONTENT_TIMEOUT_MS = 4000;

const RESTRICTED = /^(chrome|edge|about|moz-extension|chrome-extension|devtools|view-source):/i;
const RESTRICTED_HOSTS = /(chromewebstore\.google\.com|chrome\.google\.com\/webstore|addons\.mozilla\.org)/i;

// ---------------------------------------------------------------- helpers

function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

async function activeTab() {
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  return tab ?? null;
}

function sendToContent(tabId, msg, timeout = CONTENT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(ERR.CONTENT_TIMEOUT)), timeout);
    try {
      api.tabs.sendMessage(tabId, msg).then(
        (r) => { clearTimeout(timer); resolve(r); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    } catch (e) {
      clearTimeout(timer);
      reject(e);
    }
  });
}

async function ensureContent(tabId) {
  try {
    const pong = await sendToContent(tabId, envelope(OP.PAGE_PING), 400);
    if (pong?.payload?.alive) return true;
  } catch { /* not injected yet */ }

  await api.scripting.executeScript({
    target: { tabId, allFrames: false },
    files: ['content/content.js'],
  });
  const pong = await sendToContent(tabId, envelope(OP.PAGE_PING), 1500);
  return !!pong?.payload?.alive;
}

/**
 * Capture the visible viewport and downscale it.
 * Returns { dataUrl, w, h, bytes, ms }.
 *
 * Note: this bitmap is raw and unredacted. It stays inside the extension
 * process. Nothing in this file is permitted to transmit it. Phase 4 adds
 * lib/egress.js as the only path to the network, and it refuses any payload
 * that is not stamped sanitized:true by the redaction module.
 */
// Decode a base64 data: URL to a Blob without fetch(). A stricter MV3
// `connect-src` (as in the merged TypeScript extension) blocks fetch() of a
// data: URL in the service worker; this avoids depending on the policy at all.
function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const mime = dataUrl.slice(5, comma).split(';')[0] || 'application/octet-stream';
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function captureAndDownscale(windowId) {
  const t0 = performance.now();
  const dataUrl = await api.tabs.captureVisibleTab(windowId, { format: 'png' });

  const bmp = await createImageBitmap(dataUrlToBlob(dataUrl));

  const scale = Math.min(1, TARGET_LONG_EDGE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));

  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();

  const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  const buf = new Uint8Array(await outBlob.arrayBuffer());

  return {
    dataUrl: `data:image/jpeg;base64,${bytesToBase64(buf)}`,
    w, h,
    srcW: bmp.width, srcH: bmp.height,
    bytes: buf.length,
    ms: Math.round(performance.now() - t0),
  };
}

// ------------------------------------------------------------------- scan

async function runScan(req) {
  const tab = await activeTab();
  if (!tab?.id) return fail(req, ERR.NO_TAB, 'No active tab in this window.');
  if (RESTRICTED.test(tab.url || '') || RESTRICTED_HOSTS.test(tab.url || '')) {
    return fail(req, ERR.RESTRICTED_PAGE, 'Browsers block extensions on this page. Open a normal site and scan again.');
  }

  const t0 = performance.now();

  let injected = false;
  try {
    injected = await ensureContent(tab.id);
  } catch (e) {
    return fail(req, ERR.INJECT_FAILED, String(e?.message || e));
  }
  if (!injected) return fail(req, ERR.INJECT_FAILED, 'Content script did not respond after injection.');
  const tInject = performance.now();

  let snapRes;
  try {
    snapRes = await sendToContent(tab.id, envelope(OP.PAGE_SNAPSHOT, { overlay: !!req.payload?.overlay }));
  } catch (e) {
    return fail(req, ERR.CONTENT_TIMEOUT, String(e?.message || e));
  }
  if (snapRes?.error) return fail(req, snapRes.error.code, snapRes.error.detail);
  const snapshot = snapRes.payload.snapshot;
  const tSnap = performance.now();

  let capture = null;
  let captureError = null;
  try {
    capture = await captureAndDownscale(tab.windowId);
  } catch (e) {
    captureError = String(e?.message || e);
  }
  const tCap = performance.now();

  return ok(req, {
    snapshot,
    capture,
    captureError,
    timings: {
      inject: Math.round(tInject - t0),
      snapshot: Math.round(tSnap - tInject),
      capture: Math.round(tCap - tSnap),
      total: Math.round(tCap - t0),
    },
  });
}

async function toggleOverlay(req) {
  const tab = await activeTab();
  if (!tab?.id) return fail(req, ERR.NO_TAB);
  try {
    await ensureContent(tab.id);
    const op = req.payload?.on ? OP.OVERLAY_SHOW : OP.OVERLAY_HIDE;
    const r = await sendToContent(tab.id, envelope(op));
    return ok(req, r?.payload ?? {});
  } catch (e) {
    return fail(req, ERR.INJECT_FAILED, String(e?.message || e));
  }
}

// ----------------------------------------------------------------- router

api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.v !== 1 || msg.kind !== 'REQ') return false;

  const handler = {
    [OP.AGENT_SCAN]: runScan,
    [OP.AGENT_OVERLAY_TOGGLE]: toggleOverlay,
  }[msg.op];

  if (!handler) return false;

  handler(msg)
    .then(sendResponse)
    .catch((e) => sendResponse(fail(msg, 'background_error', String(e?.message || e))));
  return true;
});

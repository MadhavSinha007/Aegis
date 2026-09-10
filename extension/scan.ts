/**
 * Background-side "Scan page" orchestrator — Phase 1, ported from src/background.js.
 *
 * Injects pagescan.js into the active tab, asks it for a PageSnapshot, captures and
 * downscales the visible viewport, and returns the snapshot plus capture *stats*.
 * The bitmap itself is created, measured and dropped here; nothing in this module
 * transmits it, and it never reaches the popup or the planner.
 */
import { OP, ERR, envelope, type ScanResult, type CaptureStats, type PageSnapshot, type ServerVerdict } from './agent-protocol';
import { toScanSummary } from './pagescan-core';
import { ORIGIN } from './config';
import { analyzeScene } from './analyzer-io';
import { showPageScanEffect } from './page-scan-effect';

const TARGET_LONG_EDGE = 1024;
const JPEG_QUALITY = 0.82;
const CONTENT_TIMEOUT_MS = 4000;
const RESTRICTED = /^(chrome|edge|about|moz-extension|chrome-extension|devtools|view-source):/i;
const RESTRICTED_HOSTS = /(chromewebstore\.google\.com|chrome\.google\.com\/webstore|addons\.mozilla\.org)/i;

export class ScanError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

function sendToContent<T = unknown>(tabId: number, msg: unknown, timeout = CONTENT_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ScanError(ERR.CONTENT_TIMEOUT, 'Page did not answer in time.')), timeout);
    chrome.tabs.sendMessage(tabId, msg).then(
      (r) => { clearTimeout(timer); resolve(r as T); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function ensureContent(tabId: number): Promise<boolean> {
  try {
    const pong = await sendToContent<{ payload?: { alive?: boolean } }>(tabId, envelope(OP.PAGE_PING), 400);
    if (pong?.payload?.alive) return true;
  } catch { /* not injected yet */ }
  await chrome.scripting.executeScript({ target: { tabId, allFrames: false }, files: ['pagescan.js'] });
  const pong = await sendToContent<{ payload?: { alive?: boolean } }>(tabId, envelope(OP.PAGE_PING), 1500);
  return !!pong?.payload?.alive;
}

/** Decode a base64 data: URL to a Blob WITHOUT fetch(): the MV3 extension CSP
 *  `connect-src 'self' http://localhost:PORT` blocks fetch() of a data: URL in the
 *  service worker. */
function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',');
  const header = dataUrl.slice(5, comma); // after "data:"
  const mime = header.split(';')[0] || 'application/octet-stream';
  const bin = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/**
 * Raw, unredacted bitmap of the visible viewport. It stays in this service worker except for
 * one optional hop to the device-local analyzer (a loopback process, not the planner). Only
 * its dimensions and byte size go into the ScanResult; the PNG data URL is returned separately
 * so the caller can hand it to the analyzer and then drop it.
 */
async function captureAndDownscale(windowId: number | undefined): Promise<{ stats: CaptureStats; pngDataUrl: string }> {
  const t0 = performance.now();
  const pngDataUrl = await chrome.tabs.captureVisibleTab(windowId as number, { format: 'png' });
  const bmp = await createImageBitmap(dataUrlToBlob(pngDataUrl));
  const scale = Math.min(1, TARGET_LONG_EDGE / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(bmp, 0, 0, w, h);
  const srcWidth = bmp.width;
  const srcHeight = bmp.height;
  bmp.close();
  const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  const bytes = outBlob.size;
  return { stats: { width: w, height: h, srcWidth, srcHeight, bytes, ms: Math.round(performance.now() - t0) }, pngDataUrl };
}

export async function runScan(opts: { overlay: boolean }): Promise<ScanResult> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) throw new ScanError(ERR.NO_TAB, 'No active tab in this window.');
  const url = tab.url || '';
  if (RESTRICTED.test(url) || RESTRICTED_HOSTS.test(url)) {
    throw new ScanError(ERR.RESTRICTED_PAGE, 'Browsers block extensions on this page. Open a normal site and scan again.');
  }
  await showPageScanEffect(tab.id);
  const t0 = performance.now();
  let injected = false;
  try {
    injected = await ensureContent(tab.id);
  } catch (e) {
    throw new ScanError(ERR.INJECT_FAILED, String((e as Error)?.message || e));
  }
  if (!injected) throw new ScanError(ERR.INJECT_FAILED, 'Page-scan script did not respond after injection.');
  const tInject = performance.now();

  let snapRes: { payload?: { snapshot?: PageSnapshot }; error?: { code: string; detail: string } };
  try {
    snapRes = await sendToContent(tab.id, envelope(OP.PAGE_SNAPSHOT, { overlay: opts.overlay }));
  } catch (e) {
    throw new ScanError(ERR.CONTENT_TIMEOUT, String((e as Error)?.message || e));
  }
  if (snapRes?.error) throw new ScanError(snapRes.error.code, snapRes.error.detail);
  const snapshot = snapRes.payload!.snapshot!;
  const tSnap = performance.now();

  let capture: CaptureStats | null = null;
  let captureError: string | null = null;
  let pngDataUrl: string | undefined;
  try {
    const c = await captureAndDownscale(tab.windowId);
    capture = c.stats;
    pngDataUrl = c.pngDataUrl;
  } catch (e) {
    captureError = String((e as Error)?.message || e);
  }
  const tCap = performance.now();

  // Send the server ONLY the counts-only summary. This is the single network call the scan
  // flow makes; the content script never fetches (protocol rule 1). No snapshot text, name,
  // URL or pixel ever crosses here — the server's PageScanSummary rejects anything but numbers.
  const summary = toScanSummary(snapshot);
  let verdict: ServerVerdict | null = null;
  let verdictError: string | null = null;
  try {
    const res = await fetch(`${ORIGIN}/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(summary),
      redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (res.ok) verdict = (await res.json()) as ServerVerdict;
    else verdictError = `server responded ${res.status}`;
  } catch {
    verdictError = 'server unavailable';
  }

  // Best-effort device-local analysis: OCR + PII + secrets over the screenshot and the DOM
  // text runs, returning redaction rects. Feeds redaction, NOT the planner. If the analyzer
  // service (loopback :ANALYZER_PORT) isn't running this is simply null.
  let analysis: ScanResult['analysis'] = null;
  {
    // Hard timeout: a hung/absent analyzer must never stall the scan.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    const scene = await analyzeScene(
      pngDataUrl,
      snapshot.textRuns.map(r => r.text),
      snapshot.viewport.dpr,
      ac.signal,
    ).finally(() => clearTimeout(timer));
    if (scene) {
      const pii = new Set<string>();
      const secrets = new Set<string>();
      for (const ln of scene.lines) { ln.pii.forEach(p => pii.add(p)); ln.secrets.forEach(s => secrets.add(s)); }
      for (const f of scene.textFindings) { f.pii.forEach(p => pii.add(p)); f.secrets.forEach(s => secrets.add(s)); }
      analysis = {
        ocrEngine: scene.ocrEngine,
        faceEngine: scene.faceEngine,
        piiTypes: [...pii].sort(),
        secretTypes: [...secrets].sort(),
        redactionCount: scene.redactions.length,
        textFindingCount: scene.textFindings.length,
        faceRegionCount: scene.faces.length,
        faceDetection: scene.faceDetection,
      };
    }
  }
  pngDataUrl = undefined; // drop the frame

  return {
    snapshot,
    capture,
    captureError,
    summary,
    verdict,
    verdictError,
    analysis,
    timings: {
      inject: Math.round(tInject - t0),
      snapshot: Math.round(tSnap - tInject),
      capture: Math.round(tCap - tSnap),
      total: Math.round(tCap - t0),
    },
  };
}

export async function toggleOverlay(on: boolean): Promise<void> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab?.id) return;
  try {
    await ensureContent(tab.id);
    await sendToContent(tab.id, envelope(on ? OP.PAGE_OVERLAY_SHOW : OP.PAGE_OVERLAY_HIDE));
  } catch { /* best-effort */ }
}

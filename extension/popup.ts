import { inspectScreenshot } from './vision';
import { buildLocalPreview, type TextRegion } from './preview';
import { buildAnalyzerPreview } from './preview-analyzer';
import { toPlannerInput, PlannerBlocked } from './planner-gate';
import type { SanitizedContext } from './contract';
import { KIND_LABEL, type FieldKind } from './autofill-protocol';
import { scanFeedback, revealScanResult } from './scan-feedback';
import { encryptLocal, decryptLocal } from './local-crypto';
import { ORIGIN } from './config';
const pageScanFeedback = scanFeedback(document.querySelector<HTMLElement>('#page-scan-feedback')!);
const formScanFeedback = scanFeedback(document.querySelector<HTMLElement>('#af-scan-feedback')!);
const run = document.querySelector<HTMLButtonElement>('#run')!;
const address = document.querySelector<HTMLInputElement>('#local-address')!;
const cancel = document.querySelector<HTMLButtonElement>('#cancel')!;
const status = document.querySelector<HTMLElement>('#status')!;
const payload = document.querySelector<HTMLElement>('#payload')!;
const metrics = document.querySelector<HTMLElement>('#metrics')!;
const plannerMode = document.querySelector<HTMLElement>('#planner-mode')!;
const decision = document.querySelector<HTMLElement>('#decision')!;
let activePlannerMode = 'unknown';
const PLANNER_LABEL: Record<string, string> = {
  vlm: 'Planner: Qwen VLM (local)',
  deterministic: 'Planner: deterministic (demo)',
  unknown: 'Planner: unknown',
  unavailable: 'Planner: unavailable',
};
const previewStatus = document.querySelector<HTMLElement>('#preview-status')!;
const previewImage = document.querySelector<HTMLImageElement>('#preview-image')!;
const plannerInputStatus = document.querySelector<HTMLElement>('#planner-input-status')!;
const plannerInputContext = document.querySelector<HTMLElement>('#planner-input-context')!;
const plannerInputImage = document.querySelector<HTMLImageElement>('#planner-input-image')!;

/** The "view planner input" audit panel: the literal SanitizedContext + redacted screenshot
 *  the model received on the last request, or the block reason if none was built. */
interface PanelAudit {
  redactionCount: number; piiTypes: string[]; secretTypes: string[]; analyzerMs: number;
  faceRegionCount?: number; faceDetection?: 'ok' | 'unavailable';
  fieldReasoning?: Array<{
    ref: string; kind: string; sensitivity: string;
    necessity?: string; necessityScore?: number; unscored?: boolean; disclosure?: string; why?: string;
    contributors: Array<{ signal: string; level: string; why: string }>;
  }>;
}

function renderPlannerInputPanel(
  context: SanitizedContext | null,
  redactedScreenshot: string | null,
  audit: PanelAudit | null,
  blocked?: string,
) {
  if (!context) {
    plannerInputStatus.textContent = blocked
      ? `Planner NOT invoked — input blocked (${blocked}). Nothing was sent.`
      : 'No planner input built yet.';
    plannerInputContext.textContent = '—';
    plannerInputImage.classList.add('hidden');
    plannerInputImage.removeAttribute('src');
    return;
  }
  const kinds = [...(audit?.piiTypes ?? []), ...(audit?.secretTypes ?? [])];
  const removedCount = audit?.fieldReasoning?.filter(f => f.disclosure === 'remove').length ?? 0;
  const faces = audit?.faceRegionCount ?? 0;
  const textRegions = Math.max(0, (audit?.redactionCount ?? 0) - faces);
  // Face regions are their own labelled category -- reported alongside, never inside, the
  // PII text redaction count.
  const faceNote = audit?.faceDetection === 'unavailable'
    ? ', face detection unavailable'
    : faces > 0 ? `, ${faces} face region(s) redacted` : '';
  plannerInputStatus.textContent =
    `Sanitized locally: ${context.fields.length} field(s) kept/abstracted` +
    (removedCount ? `, ${removedCount} removed — not sent` : '') +
    `, ${textRegions} PII text region(s) redacted${faceNote}` +
    (kinds.length ? ` [${kinds.slice(0, 6).join(', ')}]` : '') + ` · ${audit?.analyzerMs ?? 0} ms.`;
  // The literal context, plus the two-axis disclosure reasoning per field -- BOTH scores
  // (sensitivity + necessity) and the Keep/Abstract/Remove decision. Audit only, never on
  // the wire. The KEPT/ABSTRACTED fields and the REMOVED fields are shown in SEPARATE
  // lists, so a viewer sees the literal diff between "what's on the page" and "what the
  // planner received" -- the removed list is the part that never left the device.
  const fr = audit?.fieldReasoning ?? [];
  const line = (f: NonNullable<PanelAudit['fieldReasoning']>[number]) => {
    const sens = (f.unscored ? 'UNSCORED' : f.sensitivity.toUpperCase());
    const nec = f.necessity ? `${f.necessity.toUpperCase()} (${(f.necessityScore ?? 0).toFixed(2)})` : '?';
    const pol = (f.disclosure ?? '?').toUpperCase();
    const head = `  ${f.ref.slice(0, 8)}  ${f.kind}  sensitivity=${sens}  necessity=${nec}  -> ${pol}`;
    const why = f.why ? `\n      ${f.why}` : '';
    const sig = f.contributors.map(c => `\n      ${c.signal}: ${c.level}  ${c.why}`).join('');
    return head + why + sig;
  };
  const kept = fr.filter(f => f.disclosure !== 'remove');
  const removed = fr.filter(f => f.disclosure === 'remove');
  const reasoning = fr.length
    ? '\n\n// disclosure policy (audit only, not sent) — Contextual Integrity / MINIM:\n' +
      `// sent to the planner (${kept.length}):\n` + (kept.map(line).join('\n') || '  —') +
      `\n\n// removed — NOT sent (${removed.length}); sensitive + not needed for this task:\n` +
      (removed.map(line).join('\n') || '  —')
    : '';
  plannerInputContext.textContent = JSON.stringify(context, null, 2) + reasoning;
  if (redactedScreenshot) {
    plannerInputImage.src = redactedScreenshot;
    plannerInputImage.classList.remove('hidden');
  }
}
// Reconnect only for a fresh user action. Never replay a task callback into a new worker.
let port!: chrome.runtime.Port;
let portConnected = false;
const portListeners: Array<(m: any) => void> = [];
function onBackgroundMessage(fn: (m: any) => void) { portListeners.push(fn); }
function connectPort() {
  const connected = chrome.runtime.connect({ name: 'privacy-popup' });
  port = connected; portConnected = true;
  for (const fn of portListeners) connected.onMessage.addListener(message => { if (port === connected && portConnected) fn(message); });
  connected.onDisconnect.addListener(() => { if (port === connected) handlePortDisconnect(); });
}
function send(message: unknown) {
  const type = (message as { type?: string }).type;
  const fresh = ['START', 'SCAN', 'AUTOFILL_DISCOVER', 'AUTOFILL_START', 'OVERLAY_TOGGLE'].includes(type ?? '');
  if (!portConnected && !fresh) return;
  try {
    if (!portConnected) connectPort();
    port.postMessage(message);
  } catch {
    // The port can close before onDisconnect arrives. Stop this run; do not resend it.
    handlePortDisconnect();
    status.textContent = afStatus.textContent = 'Connection interrupted. Retry, or reopen the extension.';
    scanMsg.hidden = false; scanMsg.textContent = 'Connection interrupted. Retry, or reopen the extension.';
  }
}
let generation = 0;
// Aborts the in-flight local preview build when the run is superseded (new run, Cancel, or
// popup disconnect). It cannot interrupt a synchronous WASM inference already running, but it
// stops the build from starting further recognizer calls and, together with the `generation`
// token below, guarantees a superseded build's result is never published to the DOM.
let previewAbort = new AbortController();
function supersedePreview() { previewAbort.abort(); previewAbort = new AbortController(); }
// The preview build deliberately outlives the fill flow, so Cancel must stay usable until
// EITHER the task or the preview settles -- not be forced off the moment RESULT arrives.
let taskBusy = false;
let previewBuilding = false;
function refreshCancel() { cancel.disabled = !(taskBusy || previewBuilding); }
function busy(value: boolean) { taskBusy = value; run.disabled = value; refreshCancel(); }
function resetPreview() {
  previewStatus.textContent = 'Not sent. Local-only preview.';
  previewImage.classList.add('hidden');
  previewImage.removeAttribute('src');
}
run.addEventListener('click', () => {
  const localAddress = address.value.trim();
  if (localAddress.length > 200 || /[\r\n]/.test(localAddress)) { status.textContent = 'Enter a one-line street address, up to 200 characters.'; return; }
  generation++;
  supersedePreview();
  previewBuilding = false;
  activePlannerMode = 'unknown'; decision.textContent = '';
  busy(true); status.textContent = 'Capturing locally…'; metrics.textContent = ''; plannerMode.textContent = ''; payload.textContent = 'No request sent.';
  resetPreview();
  // A toolbar-action popup reports the browser window it's anchored to here (it has no
  // separate window of its own), which is the one activeTab was actually granted for --
  // more reliable than the background service worker guessing "current window" itself.
  const token = generation;
  void chrome.windows.getCurrent().then(w => { if (token === generation) send({ type: 'START', windowId: w.id, address: localAddress }); })
    .catch(() => { if (token === generation) { busy(false); status.textContent = 'Could not access the window. Reopen the extension.'; } });
});
cancel.addEventListener('click', () => {
  generation++;
  const wasBuilding = previewBuilding;
  supersedePreview();
  previewBuilding = false;
  refreshCancel();
  // The aborted build's own .then returns early (signal aborted) and won't touch the UI, so
  // set the terminal preview state here whenever a build was actually in flight -- regardless
  // of whether the fill task was still running too.
  if (wasBuilding) previewStatus.textContent = 'Not sent. Preview cancelled.';
  send({ type: 'CANCEL' });
});
onBackgroundMessage(message => {
  if (message.type === 'CAPTURE') {
    // Task captured: the background now holds the value inside its one-use Task binding, so
    // the popup no longer keeps the plaintext in a live DOM input (real-site plan: "clear it
    // after task capture"). CAPTURE is only posted once the background has built the Task.
    address.value = '';
    const token = generation;
    activePlannerMode = message.plannerMode;
    plannerMode.textContent = PLANNER_LABEL[message.plannerMode] ?? PLANNER_LABEL.unknown;
    status.textContent = 'Running local vision…';
    // The redaction chokepoint. Every planner input is built here, from the analyzer's
    // perception, with redaction burned in. If the analyzer is down / slow / empty / malformed
    // this throws and we report { ok:false, blocked } -> background does NOT call the planner.
    // Runs BEFORE inspectScreenshot's VISION so a gate failure wins.
    const dpr = message.textRegions?.supported ? message.textRegions.devicePixelRatio : 1;
    const domText = message.textRegions?.supported
      ? (message.textRegions.regions as TextRegion[]).map(r => r.text) : [];
    void (async () => {
      let vision: { textPixels: number };
      try {
        vision = await inspectScreenshot(message.screenshot);
      } catch {
        if (token === generation) send({ type: 'VISION', taskId: message.taskId, ok: false });
        return;
      }
      if (token !== generation) return;
      metrics.textContent = `PP-OCRv4 · ${vision.textPixels} text pixels`;
      try {
        const gated = await toPlannerInput({
          pageId: crypto.randomUUID(),
          originClass: 'unknown',
          constraints: ['fill'],
          fields: [],
          taskGoal: 'fill-shipping-address',
          screenshotDataUrl: message.screenshot,
          domText,
          devicePixelRatio: dpr,
        });
        if (token !== generation) return;
        renderPlannerInputPanel(gated.context, gated.redactedScreenshotDataUrl, gated.audit);
        send({ type: 'VISION', taskId: message.taskId, ok: true, textPixels: vision.textPixels });
      } catch (e) {
        if (token !== generation) return;
        const reason = e instanceof PlannerBlocked ? e.reason : 'analyzer-error';
        renderPlannerInputPanel(null, null, null, reason);
        send({ type: 'VISION', taskId: message.taskId, ok: false, blocked: reason });
      }
    })();
    // Local-only, additive, best-effort: never affects the real gating/fill decision above or
    // what background.ts actually sends. A failure here only means "no local preview shown".
    if (message.textRegions?.supported) {
      previewStatus.textContent = 'Building local sanitized preview…';
      previewBuilding = true;
      refreshCancel();
      const regions = message.textRegions.regions as TextRegion[];
      // The preview outlives the fill flow: normal completion posts RESULT, which bumps
      // `generation`, so `generation` must NOT gate the preview here or every real preview is
      // dropped as "stale". The captured AbortSignal is the correct liveness check -- only an
      // actual supersede (new run / Cancel / disconnect) aborts it.
      const signal = previewAbort.signal;
      const dpr = message.textRegions.devicePixelRatio;
      void (async () => {
        // D2: prefer the device-local analyzer (OCR + Presidio PII + secret shapes). If it
        // isn't running it returns 'unavailable' and we fall back to the in-popup OCR + regex.
        const viaAnalyzer = await buildAnalyzerPreview(message.screenshot, regions, dpr, signal).catch(() => null);
        if (signal.aborted) return;
        if (viaAnalyzer && viaAnalyzer.outcome === 'redacted' && viaAnalyzer.redactedDataUrl) {
          previewImage.src = viaAnalyzer.redactedDataUrl;
          previewImage.classList.remove('hidden');
          const kinds = [...viaAnalyzer.piiTypes, ...viaAnalyzer.secretTypes];
          previewStatus.textContent = `Not sent. ${viaAnalyzer.maskedRegionCount} region(s) masked locally via analyzer` +
            (kinds.length ? ` [${kinds.slice(0, 6).join(', ')}]` : '') + ` · ${Math.round(viaAnalyzer.timingMs)} ms.`;
          return;
        }
        const preview = await buildLocalPreview(message.screenshot, regions, dpr, { signal });
        if (signal.aborted) return;
        if (preview.outcome === 'redacted' && preview.redactedDataUrl) {
          previewImage.src = preview.redactedDataUrl;
          previewImage.classList.remove('hidden');
          previewStatus.textContent = `Not sent. ${preview.maskedRegionCount} region(s) masked locally · ` +
            `${Math.round(preview.timingMs.total)} ms.`;
        } else {
          const reasonText = {
            'uncertain-region': '(a text region was below the reliable recognition threshold)',
            'too-many-regions': '(too much text on this page to preview quickly)',
            'region-too-wide': '(a text region was too wide to read reliably)',
            'time-budget-exceeded': '(local preview took too long here)',
            'cancelled': '(run superseded)',
            'unsupported-structure': '',
          }[preview.withheldReason ?? 'unsupported-structure'] ?? '';
          previewStatus.textContent = `Not sent. Preview withheld ${reasonText}.`;
        }
      })()
        .catch(() => { if (!signal.aborted) previewStatus.textContent = 'Not sent. Preview unavailable.'; })
        .finally(() => { if (signal === previewAbort.signal) { previewBuilding = false; refreshCancel(); } });
    } else {
      previewStatus.textContent = 'Not sent. Preview unavailable (page contains unsupported content for local analysis).';
    }
  } else if (message.type === 'PAYLOAD') {
    payload.textContent = JSON.stringify(message.payload, null, 2);
    status.textContent = 'Planner receives references only…';
  } else if (message.type === 'RESULT') {
    generation++; busy(false); status.textContent = message.status;
    if (message.reason === 'success') decision.textContent = activePlannerMode === 'vlm'
      ? 'Qwen selected the authorized address reference for the shipping-address field using sanitized page context.'
      : 'The demo planner selected the authorized address reference for the shipping-address field using sanitized page context.';
    // Machine-checkable outcome for tests; not rendered, so it can't leak page/planner text.
    status.dataset.reason = message.reason ?? '';
  }
});
function handlePortDisconnect() {
  portConnected = false;
  const contextGone = !chrome.runtime?.id;
  // Any in-flight run is dead once the worker went away -- tidy the transient UI.
  pageScanFeedback.stop(); formScanFeedback.stop();
  scanBtn.disabled = false; scanBtn.textContent = 'Scan page';
  generation++; supersedePreview(); previewBuilding = false; busy(false);
  afGeneration++;
  try { afScan.disabled = false; afCancel.disabled = true; afRun.disabled = afShownKinds.size === 0; } catch { /* autofill wiring not ready */ }
  if (contextGone) {
    scanBtn.disabled = true; afScan.disabled = true; afRun.disabled = true; scanOverlay.disabled = true;
    scanMsg.hidden = false; scanMsg.textContent = 'Extension reloaded. Reopen this popup.';
    run.disabled = true; status.textContent = 'Extension reloaded. Reopen this popup.';
    return;
  }
  status.textContent = 'Connection interrupted. Start again to reconnect.';
  afStatus.textContent = 'Connection interrupted. Scan again to reconnect.';
}

// ---------------------------------------------------------------- Page perception
// Phase 1 "Scan page", ported from src/popup/popup.js into the merged popup. Rides the
// same authenticated port. The full snapshot stays in the popup; the server receives
// only the counts-only summary (scan.ts) and returns a pixel-budget verdict.
const scanBtn = document.querySelector<HTMLButtonElement>('#scan')!;
const scanOverlay = document.querySelector<HTMLInputElement>('#scan-overlay')!;
const scanMsg = document.querySelector<HTMLElement>('#scan-msg')!;
const scanSite = document.querySelector<HTMLElement>('#scan-site')!;
const scanReadout = document.querySelector<HTMLElement>('#scan-readout')!;
const scanBudget = document.querySelector<HTMLElement>('#scan-budget')!;
const scanTiming = document.querySelector<HTMLElement>('#scan-timing')!;
const scanShot = document.querySelector<HTMLElement>('#scan-shot')!;
const scanShotNote = document.querySelector<HTMLElement>('#scan-shot-note')!;
const scanTableWrap = document.querySelector<HTMLElement>('#scan-table-wrap')!;
const scanTbody = document.querySelector<HTMLElement>('#scan-tbody')!;
const scanCopy = document.querySelector<HTMLButtonElement>('#scan-copy')!;
const scanVerdict = document.querySelector<HTMLElement>('#scan-verdict')!;
const scanVerdictHead = document.querySelector<HTMLElement>('#scan-verdict-head')!;
const scanVerdictNote = document.querySelector<HTMLElement>('#scan-verdict-note')!;
const scanPixel = document.querySelector<HTMLMeterElement>('#scan-pixel')!;
const $scan = (id: string) => document.getElementById(id)!;

type Elem = {
  id: number; role: string; type: string | null; name: string;
  rect: { x: number; y: number; w: number; h: number };
  sensitivity: { level: 'none' | 'low' | 'high' | 'critical'; reasons: string[] };
  unscored?: boolean;
};
type Snapshot = { url: string; stats: Record<string, number>; elements: Elem[] };
let scanSnapshot: Snapshot | null = null;
let scanFilter: 'all' | 'sensitive' | 'unnamed' = 'all';

const SCAN_FRIENDLY: Record<string, string> = {
  no_active_tab: 'No active tab found. Focus a browser tab and try again.',
  restricted_page: 'Browsers block extensions on this page. Open a normal website and scan again.',
  inject_failed: 'Could not run in this page. Reload the tab, then scan again.',
  content_timeout: 'The page did not answer in time. Reload the tab and scan again.',
  capture_failed: 'Screen capture was refused by the browser.',
};

// --- tab switching ---
for (const tab of document.querySelectorAll<HTMLButtonElement>('.tab')) {
  tab.addEventListener('click', () => {
    for (const t of document.querySelectorAll<HTMLButtonElement>('.tab')) {
      const on = t === tab;
      t.classList.toggle('is-on', on);
      t.setAttribute('aria-selected', String(on));
    }
    (document.querySelector<HTMLElement>('#tab-fill')!).hidden = tab.dataset.tab !== 'fill';
    (document.querySelector<HTMLElement>('#tab-autofill')!).hidden = tab.dataset.tab !== 'autofill';
    (document.querySelector<HTMLElement>('#tab-scan')!).hidden = tab.dataset.tab !== 'scan';
    (document.querySelector<HTMLElement>('#tab-connectors')!).hidden = tab.dataset.tab !== 'connectors';
  });
}
function showScanTab() {
  document.querySelector<HTMLButtonElement>('.tab[data-tab="scan"]')!.click();
}

function renderScanTable() {
  scanTbody.textContent = '';
  if (!scanSnapshot) return;
  const rows = scanSnapshot.elements.filter(e => {
    if (scanFilter === 'sensitive') return e.sensitivity.level !== 'none' || e.unscored;
    if (scanFilter === 'unnamed') return !e.name;
    return true;
  });
  for (const e of rows) {
    const tr = document.createElement('tr');
    // An unscored field (floor-only HIGH) is styled as its own state, not confirmed HIGH.
    tr.className = e.unscored ? 'unscored' : e.sensitivity.level;
    const id = document.createElement('td'); id.className = 'idc'; id.textContent = String(e.id);
    const role = document.createElement('td'); role.className = 'role';
    role.textContent = e.type ? `${e.role}:${e.type}` : e.role;
    const name = document.createElement('td'); name.className = e.name ? 'nm' : 'nm none';
    name.textContent = e.name || 'no accessible name'; name.title = e.name || '';
    if (e.sensitivity.reasons.length) {
      const why = document.createElement('span'); why.className = 'why';
      why.textContent = e.sensitivity.reasons.join(', '); name.append(why);
    }
    const box = document.createElement('td'); box.className = 'box';
    box.textContent = `${Math.round(e.rect.x)},${Math.round(e.rect.y)} ${Math.round(e.rect.w)}×${Math.round(e.rect.h)}`;
    tr.append(id, role, name, box);
    scanTbody.append(tr);
  }
}

function renderVerdict(v: { pixelBudgetPct: number; withinBudget: boolean; sensitiveFields: number; note: string } | null, err: string | null) {
  scanVerdict.hidden = false;
  scanVerdict.classList.toggle('ok', !!v?.withinBudget);
  scanVerdict.classList.toggle('over', !!v && !v.withinBudget);
  if (v) {
    scanVerdictHead.textContent = v.withinBudget ? 'Server: within pixel budget' : 'Server: pixel budget exceeded';
    scanVerdictNote.textContent = `${v.pixelBudgetPct.toFixed(1)}% viewport · ${v.sensitiveFields} sensitive field(s) withheld · ${v.note}`;
  } else {
    scanVerdictHead.textContent = 'Server verdict unavailable';
    scanVerdictNote.textContent = err ?? 'no response';
  }
}

function renderScan(result: {
  snapshot: Snapshot;
  capture: { width: number; height: number; srcWidth: number; srcHeight: number; bytes: number } | null;
  captureError: string | null;
  timings: { inject: number; snapshot: number; capture: number; total: number };
  verdict: { pixelBudgetPct: number; withinBudget: boolean; sensitiveFields: number; note: string } | null;
  verdictError: string | null;
  analysis?: {
    ocrEngine: string | null; faceEngine: string | null;
    piiTypes: string[]; secretTypes: string[];
    redactionCount: number; textFindingCount: number;
    faceRegionCount: number; faceDetection: 'ok' | 'unavailable';
  } | null;
}) {
  scanSnapshot = result.snapshot;
  const s = result.snapshot.stats;
  scanSite.textContent = result.snapshot.url.replace(/^https?:\/\//, '').slice(0, 52) || 'SIH 26171 · local perception';
  $scan('scan-n-elements').textContent = String(s.elements);
  $scan('scan-n-fields').textContent = String(s.dataEntryFields ?? 0);
  $scan('scan-n-opaque').textContent = String(s.opaqueRegions);
  // "Sensitive fields" = evidence-backed HIGH/LOW only. Fields whose HIGH is just the
  // fail-safe floor (kind unresolved, no signal) are counted separately as "unscored" --
  // an unscored field may just need a retry; a HIGH field needs explicit confirmation.
  const unscored = result.snapshot.elements.filter(e => e.unscored).length;
  const sensitiveScored = Math.max(0, (s.sensitiveHigh + s.sensitiveLow) - unscored);
  $scan('scan-n-sensitive').textContent = String(sensitiveScored);
  $scan('scan-n-critical').textContent = String(s.sensitiveCritical ?? 0);
  $scan('scan-n-unscored').textContent = String(unscored);
  $scan('scan-n-text').textContent = String(s.textRuns);
  const pct = s.viewportPixels ? Math.min(100, (s.opaquePixels / s.viewportPixels) * 100) : 0;
  scanPixel.value = pct;
  $scan('scan-pixel-pct').textContent = `${pct.toFixed(1)}%`;
  $scan('scan-t-inject').textContent = `${result.timings.inject}ms`;
  $scan('scan-t-snapshot').textContent = `${result.timings.snapshot}ms`;
  $scan('scan-t-capture').textContent = `${result.timings.capture}ms`;
  $scan('scan-t-total').textContent = `${result.timings.total}ms`;
  if (result.capture) {
    const c = result.capture;
    scanShotNote.textContent =
      `capture ${c.srcWidth}×${c.srcHeight} → ${c.width}×${c.height} · ${(c.bytes / 1024).toFixed(0)} KB · measured on-device, never leaves this machine`;
  } else {
    scanShotNote.textContent = `capture failed: ${result.captureError ?? 'unknown'}`;
  }
  if (result.analysis) {
    const a = result.analysis;
    const kinds = [...a.piiTypes, ...a.secretTypes];
    const textRegions = Math.max(0, a.redactionCount - a.faceRegionCount);
    // Face regions are reported as their OWN category, never merged into the PII count.
    const faceNote = a.faceDetection === 'unavailable'
      ? ', face detection unavailable'
      : a.faceRegionCount > 0 ? `, ${a.faceRegionCount} face region(s) redacted` : '';
    scanShotNote.textContent += (kinds.length || a.faceRegionCount || a.faceDetection === 'unavailable')
      ? ` · local analyzer: ${textRegions} PII text region(s)${faceNote}` +
        (kinds.length ? `, ${kinds.length} sensitive type(s) [${kinds.slice(0, 6).join(', ')}]` : '')
      : ' · local analyzer: no sensitive content found';
  }
  renderVerdict(result.verdict, result.verdictError);
  renderScanTable();
  scanReadout.hidden = false;
  scanBudget.hidden = false;
  scanTiming.hidden = false;
  scanShot.hidden = false;
  scanTableWrap.hidden = false;
  scanCopy.disabled = false;
}

scanBtn.addEventListener('click', () => {
  scanBtn.disabled = true;
  scanBtn.textContent = 'Scanning…';
  scanMsg.hidden = true;
  for (const section of [scanReadout, scanBudget, scanTiming, scanShot, scanTableWrap, scanVerdict]) section.hidden = true;
  scanSnapshot = null; scanCopy.disabled = true;
  pageScanFeedback.start();
  showScanTab();
  send({ type: 'SCAN', overlay: scanOverlay.checked });
});
scanOverlay.addEventListener('change', () => send({ type: 'OVERLAY_TOGGLE', on: scanOverlay.checked }));

for (const chip of document.querySelectorAll<HTMLButtonElement>('.chip')) {
  chip.addEventListener('click', () => {
    for (const c of document.querySelectorAll<HTMLButtonElement>('.chip')) c.classList.toggle('is-on', c === chip);
    scanFilter = (chip.dataset.filter as typeof scanFilter) ?? 'all';
    renderScanTable();
  });
}

scanCopy.addEventListener('click', async () => {
  if (!scanSnapshot) return;
  await navigator.clipboard.writeText(JSON.stringify(scanSnapshot, null, 2));
  scanCopy.textContent = 'Copied';
  setTimeout(() => { scanCopy.textContent = 'Copy snapshot JSON'; }, 1200);
});

// ---------------------------------------------------------------- Autofill (protocol 3)
// Multi-field private autofill. Values live only in these inputs (and, once captured, in the
// background's one-use vault); the planner sees opaque refs only.
const afScan = document.querySelector<HTMLButtonElement>('#af-scan')!;
const afRun = document.querySelector<HTMLButtonElement>('#af-run')!;
const afCancel = document.querySelector<HTMLButtonElement>('#af-cancel')!;
const afStatus = document.querySelector<HTMLElement>('#af-status')!;
const afPayload = document.querySelector<HTMLElement>('#af-payload')!;
const afMetrics = document.querySelector<HTMLElement>('#af-metrics')!;
const afRefusals = document.querySelector<HTMLElement>('#af-refusals')!;
const afRefusalsList = document.querySelector<HTMLElement>('#af-refusals-list')!;
const afGrid = document.querySelector<HTMLElement>('.af-grid')!;

const CHECK_LABEL: Record<string, string> = {
  'scope-binding': 'Scope', 'reference-integrity': 'DOM changed', visibility: 'Hidden field',
  'cross-origin-high': 'Cross-origin', 'kind-mismatch': 'Wrong field type',
  'sensitivity-ceiling': 'Needs your OK', 'never-autofill': 'Never auto-filled', schema: 'Bad plan',
};

/** Render the on-device validator's structured refusals so the user sees WHY, not just that. */
function renderRefusals(refusals: Array<{ check: string; ref: string; reason: string; needsConfirmation?: boolean }>) {
  afRefusalsList.textContent = '';
  if (!refusals.length) { afRefusals.hidden = true; return; }
  for (const r of refusals) {
    const li = document.createElement('li');
    const tag = document.createElement('strong');
    tag.textContent = `${CHECK_LABEL[r.check] ?? r.check}${r.needsConfirmation ? ' (confirm to allow)' : ''}: `;
    li.append(tag, document.createTextNode(r.reason));
    afRefusalsList.append(li);
  }
  afRefusals.hidden = false;
}
const afFieldsNote = document.querySelector<HTMLElement>('#af-fields-note')!;
const afRows = [...afGrid.querySelectorAll<HTMLElement>('label[data-kind]')];
const afInputs = [...afGrid.querySelectorAll<HTMLInputElement>('input[data-ref]')];
let afGeneration = 0;
let afShownKinds = new Set<FieldKind>();

const AF_RESULT_TEXT: Record<string, string> = {
  success: 'Done. Fields filled locally.',
  'no-fields': 'No fillable personal-data fields found on this page.',
  'nothing-to-fill': 'None of this page\'s fields match a value you entered.',
  'wrong-tab': 'No website open. Switch to a tab with a real web form (not chrome:// or the Extensions page), then click Scan this form.',
  'permission-needed': "Couldn't read that tab. Click the toolbar icon while the website tab is focused, then Scan this form again.",
  'file-access': "This is a local file. In chrome://extensions open this extension's Details and turn on \"Allow access to file URLs\", then Scan this form again.",
  'observation-failed': 'Blocked: could not read the page fields.',
  'capture-failed': 'Blocked: screen capture failed. Wait a moment and retry.',
  'vision-failed': 'Blocked: local vision check failed.',
  stale: 'Blocked: the page changed during the run. Nothing further was filled.',
  'planner-rejected': 'Blocked: the planner response failed validation. Nothing filled.',
  timeout: 'Blocked: task timed out.',
  cancelled: 'Cancelled.',
  navigated: 'Blocked: the page navigated. Task cleared.',
};

function afBusy(on: boolean) { afRun.disabled = on || afShownKinds.size === 0; afCancel.disabled = !on; afScan.disabled = on; }

afScan.addEventListener('click', () => {
  afGeneration++;
  afScan.disabled = true;
  afRun.disabled = true;
  afGrid.hidden = true;
  formScanFeedback.start();
  afStatus.textContent = 'Reading the form fields locally…';
  afStatus.dataset.reason = '';
  const token = afGeneration;
  void chrome.windows.getCurrent().then(w => { if (token === afGeneration) send({ type: 'AUTOFILL_DISCOVER', windowId: w.id }); }).catch(() => {
    if (token !== afGeneration) return;
    formScanFeedback.stop(); afScan.disabled = false;
    afStatus.textContent = 'Could not access the window. Reopen the extension and retry.';
  });
});

afRun.addEventListener('click', () => {
  // Left blank here on purpose is allowed through (no local "enter a value first" guard):
  // the background falls back to the Saved details store (extensionProfileEntries()) for
  // whatever isn't explicitly overridden above, so "Fill this page" with nothing typed still
  // uses the SAME saved details a chat-triggered fill would use.
  const entries = afInputs
    .filter(i => !i.closest('label')!.hidden)
    .map(i => [i.dataset.ref!, i.value.trim()] as [string, string])
    .filter(([, v]) => v !== '');
  afGeneration++;
  afBusy(true);
  afStatus.textContent = 'Reading the form locally…';
  afPayload.textContent = 'No request sent.';
  afMetrics.textContent = '';
  renderRefusals([]);
  const token = afGeneration;
  void chrome.windows.getCurrent().then(w => { if (token === afGeneration) send({ type: 'AUTOFILL_START', windowId: w.id, entries }); })
    .catch(() => { if (token === afGeneration) { afBusy(false); afStatus.textContent = 'Could not access the window. Reopen the extension.'; } });
});
afCancel.addEventListener('click', () => { afGeneration++; send({ type: 'AUTOFILL_CANCEL' }); });

onBackgroundMessage(message => {
  if (message.type === 'AUTOFILL_FIELDS') {
    formScanFeedback.stop();
    afScan.disabled = false;
    if (message.error) {
      afGrid.hidden = true;
      afShownKinds = new Set();
      afRun.disabled = true;
      const text = AF_RESULT_TEXT[message.error] ?? 'Could not read the form.';
      afStatus.textContent = text;
      afStatus.dataset.reason = message.error;
      afFieldsNote.textContent = text;
      return;
    }
    const controls = message.controls as Array<{ fieldKind: FieldKind; state: 'empty' | 'filled' }>;
    const kinds = [...new Set(controls.map(c => c.fieldKind))];
    const filled = new Set(controls.filter(c => c.state === 'filled').map(c => c.fieldKind));
    afShownKinds = new Set(kinds);
    for (const row of afRows) {
      row.hidden = !afShownKinds.has(row.dataset.kind as FieldKind);
    }
    afGrid.hidden = kinds.length === 0;
    if (kinds.length) revealScanResult(afGrid);
    afRun.disabled = kinds.length === 0;
    afFieldsNote.textContent = `This form asks for: ${kinds
      .map(k => KIND_LABEL[k] + (filled.has(k) ? ' (already filled)' : ''))
      .join(', ')}. Fill in the ones you want, then Fill this page.`;
    afStatus.textContent = 'Enter values for the fields you want filled.';
  } else if (message.type === 'AUTOFILL_CAPTURE') {
    const token = afGeneration;
    for (const i of afInputs) i.value = '';                 // task captured -> clear plaintext
    afStatus.textContent = `Running local vision on ${message.controls.length} field(s)…`;
    void inspectScreenshot(message.screenshot).then(result => {
      if (token !== afGeneration) return;
      afMetrics.textContent = `PP-OCRv4 · ${Math.round(result.milliseconds)} ms · ${result.textPixels} text pixels`;
      send({ type: 'AUTOFILL_VISION', taskId: message.taskId, ok: true, textPixels: result.textPixels });
    }).catch(() => {
      if (token === afGeneration) send({ type: 'AUTOFILL_VISION', taskId: message.taskId, ok: false });
    });
  } else if (message.type === 'AUTOFILL_PAYLOAD') {
    afPayload.textContent = JSON.stringify(message.payload, null, 2);
    afStatus.textContent = 'Planner receives field references only…';
  } else if (message.type === 'AUTOFILL_SCHEMA_A') {
    // The Schema A -> Qwen -> Schema B loop. Show the LITERAL sanitized context sent to the
    // planner, with an explicit header stating what is and is NOT in it -- so a viewer sees
    // "no image / no screenshot" as a stated fact, not an absence they have to notice.
    const ctx = message.context as SanitizedContext;
    const reasoning = (message.reasoning ?? []) as Array<{ ref: string; kind: string; sensitivity: string; necessity?: string; disclosure?: string; why?: string }>;
    const removed = reasoning.filter(r => r.disclosure === 'remove');
    const header =
      '// SENT TO THE LOCAL PLANNER (Qwen, 127.0.0.1) — contract Schema A:\n' +
      `//   ${ctx.fields.length} field descriptor(s), enum-only + opaque refs\n` +
      '//   NO screenshot / image  ·  NO page text  ·  NO field values  ·  NO URL / labels\n' +
      `//   (this contact-form flow sends structure only; the face/OCR scene flow sends a REDACTED image)\n`;
    const removedBlock = removed.length
      ? '\n\n// REMOVED — NOT sent (sensitive + not needed for this task):\n' +
        removed.map(r => `//   ${r.ref.slice(0, 8)}  ${r.kind}  sensitivity=${(r.sensitivity || '').toUpperCase()}  -> REMOVE`).join('\n')
      : '\n\n// REMOVED — NOT sent: none';
    afPayload.textContent = header + '\n' + JSON.stringify(ctx, null, 2) + removedBlock;
    afStatus.textContent = 'Local planner reasoning over the sanitized context…';
  } else if (message.type === 'AUTOFILL_REFUSALS') {
    renderRefusals(message.refusals as Array<{ check: string; ref: string; reason: string; needsConfirmation?: boolean }>);
  } else if (message.type === 'AUTOFILL_RESULT') {
    afBusy(false);
    afStatus.textContent = AF_RESULT_TEXT[message.reason] ?? 'Done.';
    afStatus.dataset.reason = message.reason ?? '';
    if (message.reason === 'success') afMetrics.textContent = `Filled ${message.filled} of ${message.planned} planned field(s).`;
  }
});

onBackgroundMessage(message => {
  if (message.type === 'SCAN_RESULT') {
    pageScanFeedback.stop();
    scanBtn.disabled = false;
    scanBtn.textContent = 'Scan page';
    if (message.captureError && message.capture === null) {
      scanMsg.hidden = false;
      scanMsg.textContent = `Elements read successfully, but capture failed: ${message.captureError}`;
    }
    renderScan(message);
    revealScanResult(scanReadout);
    revealScanResult(scanTableWrap);
  } else if (message.type === 'SCAN_ERROR') {
    pageScanFeedback.stop();
    scanBtn.disabled = false;
    scanBtn.textContent = 'Scan page';
    scanMsg.hidden = false;
    scanMsg.textContent = SCAN_FRIENDLY[message.code] || `${message.code}: ${message.detail}`;
  }
});

try { connectPort(); } catch { handlePortDisconnect(); }

// --- Connectors tab: opens the Aegis side panel (its own native extension-context connection
// -- no handshake needed, unlike the standalone web page's cross-origin connect flow). The
// side panel is otherwise only reachable via Chrome's own side-panel picker menu, with no
// button anywhere in the extension itself and no way to close it again from in-extension UI.
// State is tracked here (chrome.storage.session -- cleared on browser restart, right for this
// kind of ephemeral UI flag) since Chrome has no API to query whether a side panel is
// currently open; best-effort if the user closes it via Chrome's own UI instead of Disconnect.
type ConnectorsState = 'not-connected' | 'connecting' | 'connected';
const CONNECTORS_STATE_KEY = 'aegis.connectorsPanelOpen';
const connectorsWidget = document.querySelector<HTMLElement>('#connectors-widget')!;
const connectorsDot = document.querySelector<HTMLElement>('#connectors-dot')!;
const connectorsLabel = document.querySelector<HTMLElement>('#connectors-label')!;
const connectorsConnectBtn = document.querySelector<HTMLButtonElement>('#connectors-connect')!;
const connectorsDisconnectBtn = document.querySelector<HTMLButtonElement>('#connectors-disconnect')!;
const connectorsNote = document.querySelector<HTMLElement>('#connectors-note')!;

function renderConnectorsState(state: ConnectorsState, detail?: string) {
  connectorsWidget.dataset.state = state;
  connectorsDot.dataset.state = state === 'not-connected' ? 'off' : state;
  connectorsLabel.textContent = state === 'connecting' ? 'Connecting…'
    : state === 'connected' ? 'Connected — side panel open'
    : 'Not connected';
  connectorsConnectBtn.hidden = state !== 'not-connected';
  connectorsConnectBtn.disabled = state === 'connecting';
  connectorsDisconnectBtn.hidden = state !== 'connected';
  connectorsNote.textContent = detail || (state === 'connected'
    ? 'The side panel is open on this window. Disconnect closes it again.'
    : 'Opens the side panel bound to this window. Everything inside it -- agent mode, saved-details fill, message input, audit cards -- is unchanged.');
}

async function currentWindowAndTab(): Promise<{ windowId: number; tabId?: number }> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.windowId !== undefined) return { windowId: tab.windowId, tabId: tab.id };
  const win = await chrome.windows.getCurrent();
  return { windowId: win.id! };
}

connectorsConnectBtn.addEventListener('click', () => {
  void (async () => {
    renderConnectorsState('connecting');
    try {
      const { windowId, tabId } = await currentWindowAndTab();
      if (tabId !== undefined) await chrome.sidePanel.setOptions({ tabId, enabled: true, path: 'sidepanel.html' });
      await chrome.sidePanel.open({ windowId });
      renderConnectorsState('connected');
      await chrome.storage.session.set({ [CONNECTORS_STATE_KEY]: true }).catch(() => {});
    } catch (e) {
      renderConnectorsState('not-connected', e instanceof Error ? `Could not open the side panel: ${e.message}` : 'Could not open the side panel.');
    }
  })();
});

connectorsDisconnectBtn.addEventListener('click', () => {
  void (async () => {
    try {
      const { tabId } = await currentWindowAndTab();
      if (tabId !== undefined) await chrome.sidePanel.setOptions({ tabId, enabled: false });
    } catch { /* best effort -- still reflect disconnected locally */ }
    renderConnectorsState('not-connected');
    await chrome.storage.session.set({ [CONNECTORS_STATE_KEY]: false }).catch(() => {});
  })();
});

chrome.storage.session.get(CONNECTORS_STATE_KEY).then(got => {
  renderConnectorsState(got?.[CONNECTORS_STATE_KEY] ? 'connected' : 'not-connected');
}).catch(() => renderConnectorsState('not-connected'));

// Bonus: opens the relay page (web/mcp-relay.html, served by the local Aegis server) that
// bridges an MCP-connected external agent's tool calls into this same extension -- see
// extension/mcp-bridge.ts. A plain new-tab open, same as any other "open a page" action; the
// relay page's own Connect button drives the actual chrome.runtime.connect handshake.
document.querySelector<HTMLButtonElement>('#connectors-mcp-open')?.addEventListener('click', () => {
  void chrome.tabs.create({ url: `${ORIGIN}/mcp-relay` });
});

// --- Saved details (Autofill tab): the ONE place personal + login details are entered and
// stored now -- chat (sidepanel.ts) no longer holds a copy of its own. SAVED_DETAILS_STORE_KEY
// is the SAME chrome.storage.local key background.ts's extensionProfileEntries() already reads
// -- a chat-triggered fill (startAutofill/startLoginAutofill) resolves from this SAME storage
// whenever it isn't given explicit entries, so this is a UI relocation onto EXISTING storage
// and reference-resolution, not new logic. USERNAME_1/PASSWORD_1 are encrypted with the same
// local-crypto AES-GCM sidepanel.ts used to use; every other field stays plain JSON.
const SAVED_DETAILS_STORE_KEY = 'aegis.sidepanel.profile';
const SAVED_DETAILS_ENCRYPTED_REFS = new Set(['USERNAME_1', 'PASSWORD_1']);
const savedDetailInputs = [...document.querySelectorAll<HTMLInputElement>(
  '#af-saved-grid input[data-ref], #af-saved-credentials input[data-ref]')];

async function loadSavedDetails() {
  try {
    const got = await chrome.storage.local.get(SAVED_DETAILS_STORE_KEY);
    const stored = (got?.[SAVED_DETAILS_STORE_KEY] ?? {}) as Record<string, string>;
    for (const el of savedDetailInputs) {
      const ref = el.dataset.ref!;
      const value = stored[ref];
      if (typeof value !== 'string' || !value) continue;
      if (SAVED_DETAILS_ENCRYPTED_REFS.has(ref)) {
        try { el.value = await decryptLocal(value); } catch { /* corrupt/undecryptable -- leave blank, do not throw */ }
      } else {
        el.value = value;
      }
    }
  } catch { /* storage unavailable -- fields just start empty */ }
}
let savedDetailsWrite = Promise.resolve();
function saveSavedDetail(el: HTMLInputElement) {
  const ref = el.dataset.ref!;
  const value = el.value.trim();
  // Only update the edited ref: chat's fallback read, or a future edit here, can race this
  // read-modify-write -- serialize local edits so two rapid changes cannot clobber each other.
  savedDetailsWrite = savedDetailsWrite.then(async () => {
    const got = await chrome.storage.local.get(SAVED_DETAILS_STORE_KEY);
    const profile = { ...((got?.[SAVED_DETAILS_STORE_KEY] ?? {}) as Record<string, string>) };
    if (value) profile[ref] = SAVED_DETAILS_ENCRYPTED_REFS.has(ref) ? await encryptLocal(value) : value;
    else delete profile[ref];
    await chrome.storage.local.set({ [SAVED_DETAILS_STORE_KEY]: profile });
  }).catch(() => { /* storage unavailable -- do not expose a value anywhere else */ });
}
for (const el of savedDetailInputs) el.addEventListener('change', () => saveSavedDetail(el));
void loadSavedDetails();

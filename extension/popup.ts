import { inspectScreenshot } from './vision';
import { buildLocalPreview, type TextRegion } from './preview';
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
const port = chrome.runtime.connect({ name: 'privacy-popup' });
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
  void chrome.windows.getCurrent().then(w => port.postMessage({ type: 'START', windowId: w.id, address: localAddress }));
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
  port.postMessage({ type: 'CANCEL' });
});
port.onMessage.addListener(message => {
  if (message.type === 'CAPTURE') {
    // Task captured: the background now holds the value inside its one-use Task binding, so
    // the popup no longer keeps the plaintext in a live DOM input (real-site plan: "clear it
    // after task capture"). CAPTURE is only posted once the background has built the Task.
    address.value = '';
    const token = generation;
    activePlannerMode = message.plannerMode;
    plannerMode.textContent = PLANNER_LABEL[message.plannerMode] ?? PLANNER_LABEL.unknown;
    status.textContent = 'Running local vision…';
    void inspectScreenshot(message.screenshot).then(result => {
      if (token !== generation) return;
      metrics.textContent = `PP-OCRv4 · ${Math.round(result.milliseconds)} ms inference · ${result.textPixels} text pixels · ${result.width}×${result.height} map`;
      port.postMessage({ type: 'VISION', taskId: message.taskId, ok: true, textPixels: result.textPixels });
    }).catch(() => {
      if (token === generation) port.postMessage({ type: 'VISION', taskId: message.taskId, ok: false });
    });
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
      void buildLocalPreview(message.screenshot, regions, message.textRegions.devicePixelRatio, { signal })
        .then(preview => {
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
        })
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
port.onDisconnect.addListener(() => {
  generation++; supersedePreview(); previewBuilding = false; busy(false);
  run.disabled = true; status.textContent = 'Connection closed. Reopen the extension.';
  afGeneration++;
  try { afRun.disabled = true; afCancel.disabled = true; } catch { /* autofill wiring not ready */ }
});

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
  sensitivity: { level: 'none' | 'low' | 'high'; reasons: string[] };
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
  });
}
function showScanTab() {
  document.querySelector<HTMLButtonElement>('.tab[data-tab="scan"]')!.click();
}

function renderScanTable() {
  scanTbody.textContent = '';
  if (!scanSnapshot) return;
  const rows = scanSnapshot.elements.filter(e => {
    if (scanFilter === 'sensitive') return e.sensitivity.level !== 'none';
    if (scanFilter === 'unnamed') return !e.name;
    return true;
  });
  for (const e of rows) {
    const tr = document.createElement('tr');
    tr.className = e.sensitivity.level;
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
}) {
  scanSnapshot = result.snapshot;
  const s = result.snapshot.stats;
  scanSite.textContent = result.snapshot.url.replace(/^https?:\/\//, '').slice(0, 52) || 'SIH 26171 · local perception';
  $scan('scan-n-elements').textContent = String(s.elements);
  $scan('scan-n-opaque').textContent = String(s.opaqueRegions);
  $scan('scan-n-sensitive').textContent = String(s.sensitiveHigh + s.sensitiveLow);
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
  showScanTab();
  port.postMessage({ type: 'SCAN', overlay: scanOverlay.checked });
});
scanOverlay.addEventListener('change', () => port.postMessage({ type: 'OVERLAY_TOGGLE', on: scanOverlay.checked }));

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
const afRun = document.querySelector<HTMLButtonElement>('#af-run')!;
const afCancel = document.querySelector<HTMLButtonElement>('#af-cancel')!;
const afStatus = document.querySelector<HTMLElement>('#af-status')!;
const afPayload = document.querySelector<HTMLElement>('#af-payload')!;
const afMetrics = document.querySelector<HTMLElement>('#af-metrics')!;
const afInputs = [...document.querySelectorAll<HTMLInputElement>('.af-grid input[data-ref]')];
let afGeneration = 0;

const AF_RESULT_TEXT: Record<string, string> = {
  success: 'Done. Fields filled locally.',
  'no-fields': 'No fillable personal-data fields found on this page.',
  'nothing-to-fill': 'None of this page\'s fields match a value you entered.',
  'wrong-tab': 'Open an http(s) page in this window, then reopen the extension.',
  'permission-needed': 'Could not access the tab. Make the site tab active and click the toolbar icon again.',
  'observation-failed': 'Blocked: could not read the page fields.',
  'capture-failed': 'Blocked: screen capture failed. Wait a moment and retry.',
  'vision-failed': 'Blocked: local vision check failed.',
  stale: 'Blocked: the page changed during the run. Nothing further was filled.',
  'planner-rejected': 'Blocked: the planner response failed validation. Nothing filled.',
  timeout: 'Blocked: task timed out.',
  cancelled: 'Cancelled.',
  navigated: 'Blocked: the page navigated. Task cleared.',
};

function afBusy(on: boolean) { afRun.disabled = on; afCancel.disabled = !on; }

afRun.addEventListener('click', () => {
  const entries = afInputs
    .map(i => [i.dataset.ref!, i.value.trim()] as [string, string])
    .filter(([, v]) => v !== '');
  if (!entries.length) { afStatus.textContent = 'Enter at least one value first.'; return; }
  afGeneration++;
  afBusy(true);
  afStatus.textContent = 'Reading the form locally…';
  afPayload.textContent = 'No request sent.';
  afMetrics.textContent = '';
  void chrome.windows.getCurrent().then(w => port.postMessage({ type: 'AUTOFILL_START', windowId: w.id, entries }));
});
afCancel.addEventListener('click', () => { afGeneration++; port.postMessage({ type: 'AUTOFILL_CANCEL' }); });

port.onMessage.addListener(message => {
  if (message.type === 'AUTOFILL_CAPTURE') {
    const token = afGeneration;
    for (const i of afInputs) i.value = '';                 // task captured -> clear plaintext
    afStatus.textContent = `Running local vision on ${message.controls.length} field(s)…`;
    void inspectScreenshot(message.screenshot).then(result => {
      if (token !== afGeneration) return;
      afMetrics.textContent = `PP-OCRv4 · ${Math.round(result.milliseconds)} ms · ${result.textPixels} text pixels`;
      port.postMessage({ type: 'AUTOFILL_VISION', taskId: message.taskId, ok: true, textPixels: result.textPixels });
    }).catch(() => {
      if (token === afGeneration) port.postMessage({ type: 'AUTOFILL_VISION', taskId: message.taskId, ok: false });
    });
  } else if (message.type === 'AUTOFILL_PAYLOAD') {
    afPayload.textContent = JSON.stringify(message.payload, null, 2);
    afStatus.textContent = 'Planner receives field references only…';
  } else if (message.type === 'AUTOFILL_RESULT') {
    afBusy(false);
    afStatus.textContent = AF_RESULT_TEXT[message.reason] ?? 'Done.';
    afStatus.dataset.reason = message.reason ?? '';
    if (message.reason === 'success') afMetrics.textContent = `Filled ${message.filled} of ${message.planned} planned field(s).`;
  }
});

port.onMessage.addListener(message => {
  if (message.type === 'SCAN_RESULT') {
    scanBtn.disabled = false;
    scanBtn.textContent = 'Scan page';
    if (message.captureError && message.capture === null) {
      scanMsg.hidden = false;
      scanMsg.textContent = `Elements read successfully, but capture failed: ${message.captureError}`;
    }
    renderScan(message);
  } else if (message.type === 'SCAN_ERROR') {
    scanBtn.disabled = false;
    scanBtn.textContent = 'Scan page';
    scanMsg.hidden = false;
    scanMsg.textContent = SCAN_FRIENDLY[message.code] || `${message.code}: ${message.detail}`;
  }
});

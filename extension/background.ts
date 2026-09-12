import { buildPayload } from './protocol';
import { Task, type Binding } from './task';
import { readCapped } from './planner-io';
import { ORIGIN, FIXTURE_URL as FIXTURE, PLANNER_URL as PLANNER } from './config';
import { runScan, toggleOverlay, ScanError } from './scan';
import { startAutofill, autofillVision, finishAutofill, getActiveAutofill, discoverAutofillFields, activeWebTab, RESTRICTED as AF_RESTRICTED } from './autofill-run';

const PLANNER_BODY_LIMIT = 4096;
// Trims a trailing slash or an accidental ?query/#hash before the exact-match check below --
// still exactly one allowed path, just tolerant of how a URL can get typed/bookmarked/pasted.
// This does not widen what page the agent can act on; FIXTURE itself stays a fixed literal.
const normalizeFixtureUrl = (url: string) => url.replace(/[?#].*$/, '').replace(/\/$/, '');
// Fixed, machine-checkable outcomes. Never interpolate a caught Error's message into this
// enum or into the RESULT the popup receives — that stays the one guarantee that no
// page-derived or planner-derived string reaches the popup DOM.
type Reason = 'success' | 'observation-failed' | 'wrong-tab' | 'permission-needed' |
  'field-not-visible' | 'field-not-empty' | 'capture-failed' | 'vision-failed' |
  'stale-observation' | 'planner-action-rejected' | 'execution-rejected' | 'timeout' |
  'cancelled' | 'navigated' | 'address-needed' | 'planner-blocked';
class RunError extends Error { constructor(public reason: Reason, message: string) { super(message); } }
function fail(reason: Reason, message: string): never { throw new RunError(reason, message); }
type Run = {
  port: chrome.runtime.Port; abort: AbortController; timer: ReturnType<typeof setTimeout>;
  task?: Task; tabId?: number; documentId?: string; binding?: Binding;
  stage: 'observe' | 'vision' | 'plan'; href?: string; pageKind?: 'form' | 'unknown';
};
let active: Run | undefined;
function post(run: Run, message: unknown) { try { run.port.postMessage(message); } catch { /* Closed popup. */ } }
function live(run: Run) {
  if (active !== run || run.abort.signal.aborted) fail('cancelled', 'Cancelled');
}
function finish(run: Run, status: string, reason: Reason) {
  if (active !== run) return;
  active = undefined;
  clearTimeout(run.timer);
  run.abort.abort();
  run.task?.cancel();
  if (run.binding) {
    void chrome.tabs.sendMessage(run.binding.tabId, { type: 'CANCEL', taskId: run.binding.taskId },
      { documentId: run.documentId }).catch(() => {});
  }
  post(run, { type: 'RESULT', status, reason });
}
async function current(run: Run): Promise<Binding> {
  live(run);
  const b = run.binding!;
  const tab = await chrome.tabs.get(b.tabId);
  live(run);
  if (tab.url !== run.href) fail('stale-observation', 'Navigation');
  const result = await chrome.tabs.sendMessage(b.tabId, {
    type: 'CHECK', taskId: b.taskId, observationId: b.observationId, target: b.target,
  }, { documentId: run.documentId });
  live(run);
  if (!result?.ok) fail('stale-observation', 'Stale page');
  // `version` and `documentId` are the only two fields of the returned binding that can
  // ever differ from the frozen copy in production (tabId/taskId/observationId are echoed
  // back unchanged, and `target` is already forced equal by content.ts's own check()).
  // They are the live discriminators that make this a real freshness check.
  return { ...b, documentId: result.documentId, origin: result.origin, target: result.target, version: result.version };
}
async function start(run: Run, windowId: number | undefined, address: unknown) {
  // windowId comes from the popup's own chrome.windows.getCurrent() rather than
  // { currentWindow: true }: a service worker has no window of its own, so "current window"
  // there means "last focused," which is not guaranteed to be the window the user actually
  // clicked the toolbar icon in (e.g. a second monitor/window). Falling back to
  // lastFocusedWindow only if the popup somehow didn't send one.
  const [tab] = windowId !== undefined
    ? await chrome.tabs.query({ active: true, windowId })
    : await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  live(run);
  if (!tab?.id) fail('wrong-tab', 'No active tab');
  if (!tab.url || !/^https?:\/\//.test(tab.url)) fail('wrong-tab', 'Unsupported page');
  run.href = tab.url;
  const fixture = normalizeFixtureUrl(tab.url) === FIXTURE;
  const value = typeof address === 'string' ? address.trim() : '';
  if ((!value && !fixture) || value.length > 200 || /[\r\n]/.test(value)) fail('address-needed', 'Street address required');
  run.tabId = tab.id;
  let injected: chrome.scripting.InjectionResult[];
  try {
    injected = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  } catch {
    // The overwhelmingly likely cause: activeTab wasn't granted for this tab (e.g. the
    // fixture tab wasn't the active tab in this window when the toolbar icon was clicked).
    fail('permission-needed', 'Injection failed');
  }
  live(run);
  run.documentId = injected[0]?.documentId;
  if (!run.documentId) fail('observation-failed', 'Missing document binding');
  const taskId = crypto.randomUUID(), observationId = crypto.randomUUID();
  const observed = await chrome.tabs.sendMessage(tab.id, { type: 'OBSERVE', taskId, observationId }, { documentId: run.documentId });
  live(run);
  if (!observed?.ok) {
    const passthrough: Reason[] = ['field-not-visible', 'field-not-empty'];
    fail(passthrough.includes(observed?.reason) ? observed.reason : 'observation-failed', 'Observation failed');
  }
  if (observed.origin !== new URL(tab.url).origin) fail('observation-failed', 'Unsupported observation');
  run.binding = { taskId, observationId, target: observed.target, documentId: observed.documentId,
    tabId: tab.id, origin: observed.origin, version: observed.version };
  run.pageKind = observed.pageKind === 'form' ? 'form' : 'unknown';
  run.task = new Task(run.binding, value || '991 Vault Lane, Testville 00000');
  const before = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  live(run);
  if (before[0]?.id !== tab.id) fail('observation-failed', 'Tab switched');
  let screenshot: string;
  try {
    screenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
  } catch {
    // Chrome rate-limits captureVisibleTab (a handful of calls per second per window); a
    // rapid retry right after a prior attempt is the most likely cause of this specific throw.
    fail('capture-failed', 'Screen capture failed');
  }
  const after = await chrome.tabs.query({ active: true, windowId: tab.windowId });
  live(run);
  if (after[0]?.id !== tab.id) fail('observation-failed', 'Tab switched');
  await current(run);
  run.stage = 'vision';
  // Local-only, additive, best-effort: feeds the popup's own in-memory Phase 2 preview
  // (extension/preview.ts). Never part of the real gating/fill flow below, and never touches
  // what actually reaches the planner -- a failure here degrades only the local preview, never
  // the task itself.
  const textRegions = await chrome.tabs.sendMessage(tab.id, { type: 'COLLECT_TEXT_REGIONS' }, { documentId: run.documentId })
    .catch(() => ({ ok: false }));
  post(run, {
    type: 'CAPTURE', taskId, screenshot, plannerMode: await plannerMode(run),
    textRegions: textRegions?.ok && textRegions.supported
      ? { supported: true, regions: textRegions.regions, devicePixelRatio: textRegions.devicePixelRatio }
      : { supported: false },
  });
}
/** Best-effort: report which planner the server will actually use, so the popup can label it
 * honestly. Anything unexpected -- fetch failure, non-200, missing/unknown field -- is
 * 'unavailable'/'unknown', never optimistically assumed to be the model. */
async function plannerMode(run: Run): Promise<'deterministic' | 'vlm' | 'unknown' | 'unavailable'> {
  try {
    const res = await fetch(`${ORIGIN}/health`, {
      signal: run.abort.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return 'unavailable';
    const mode = (await res.json())?.plannerMode;
    return mode === 'vlm' || mode === 'deterministic' ? mode : 'unknown';
  } catch {
    return 'unavailable';
  }
}
async function plan(run: Run, message: { taskId: string; ok: boolean; textPixels: number; blocked?: string }) {
  live(run);
  // Fail CLOSED: the popup runs the redaction chokepoint (planner-gate.toPlannerInput) before
  // it ever reports vision success. If the analyzer was down / slow / empty / malformed the
  // popup sends { ok:false, blocked:<reason> } and the planner is NOT invoked at all.
  if (message.blocked) fail('planner-blocked', `Planner blocked: ${message.blocked}`);
  if (run.stage !== 'vision' || message.taskId !== run.binding?.taskId || message.ok !== true) {
    fail('vision-failed', 'Vision failed');
  }
  run.stage = 'plan';
  const observed = await current(run);
  if (observed.version !== run.binding!.version || observed.documentId !== run.binding!.documentId ||
      observed.target !== run.binding!.target || observed.origin !== run.binding!.origin) fail('stale-observation', 'Stale observation');
  const payload = buildPayload(run.binding!, { pageKind: run.pageKind ?? 'unknown', textPixels: message.textPixels });
  post(run, { type: 'PAYLOAD', payload });
  // The only external request in the extension; redirects and credentials are forbidden.
  const response = await fetch(PLANNER, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    signal: run.abort.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  live(run);
  if (!response.ok) fail('planner-action-rejected', 'Planner unavailable');
  const text = await readCapped(response, PLANNER_BODY_LIMIT).catch(() => fail('planner-action-rejected', 'Oversized action'));
  live(run);
  const checked = await current(run);
  let value: string;
  try {
    value = run.task!.consume(JSON.parse(text), checked);
  } catch {
    fail('planner-action-rejected', 'Unauthorized action');
  }
  live(run);
  const result = await chrome.tabs.sendMessage(checked.tabId, {
    type: 'FILL', taskId: checked.taskId, observationId: checked.observationId, target: checked.target, value,
  }, { documentId: run.documentId });
  live(run);
  if (!result?.ok) fail('execution-rejected', 'Execution rejected');
  finish(run, 'Filled locally. Task cleared.', 'success');
}
/** The message text stays a fixed literal regardless of `e`; only the enum reason varies,
 * and only across a closed set of values this file itself defines. */
function reasonOf(e: unknown, fallback: Reason): Reason {
  return e instanceof RunError ? e.reason : fallback;
}
const STATUS: Record<Reason, string> = {
  success: 'Filled locally. Task cleared.',
  'address-needed': 'Enter your street address (one line, up to 200 characters) before filling this site.',
  'observation-failed': 'Blocked: no single supported shipping address field was found, or capture failed.',
  'wrong-tab': 'Blocked: open an HTTP or HTTPS page in this window, then reopen the extension.',
  'permission-needed': "Blocked: couldn't access the tab. Make sure the website tab is active, then click the toolbar icon again to reopen this popup and retry.",
  'field-not-visible': 'Blocked: field is not fully visible. Enlarge the window and retry.',
  'field-not-empty': 'Blocked: the field already has a value. Clear it yourself if you want to replace it, then retry.',
  'capture-failed': 'Blocked: screen capture failed. Wait a moment (Chrome limits how often this can run) and retry.',
  'vision-failed': 'Blocked: vision, planner or freshness check failed.',
  'planner-blocked': 'Blocked: the device-local analyzer is unavailable, so no planner input could be sanitized. The planner was not called.',
  'stale-observation': 'Blocked: vision, planner or freshness check failed.',
  'planner-action-rejected': 'Blocked: vision, planner or freshness check failed.',
  'execution-rejected': 'Blocked: vision, planner or freshness check failed.',
  timeout: 'Blocked: task timed out. Nothing further executed.',
  cancelled: 'Cancelled. Task cleared.',
  navigated: 'Blocked: page navigated. Task cleared.',
};
// The side panel is opened from Chrome's side-panel menu (or a bound shortcut). The toolbar
// action keeps its popup -- the single shipping-address demo flow -- unchanged.
try { void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }); } catch { /* no sidePanel */ }
try {
  chrome.action?.onClicked?.addListener?.(async (tab) => {
    // If the action has a popup this never fires; kept for a build that clears default_popup.
    try { await chrome.sidePanel?.open?.({ windowId: tab.windowId }); } catch { /* no sidePanel */ }
  });
} catch { /* no action.onClicked */ }

const SIDEPANEL_PORTS = new Set(['privacy-popup', 'privacy-sidepanel']);
const SIDEPANEL_URLS = new Set([chrome.runtime.getURL('popup.html'), chrome.runtime.getURL('sidepanel.html')]);
// The one other allowed caller: the standalone chat page's "Connect to extension" flow,
// reached via externally_connectable (see manifest.json). Same port name as the side panel --
// it drives the EXACT SAME AUTOFILL_START / SIDEPANEL_CHAT messages through the ONE handler
// below, so the two surfaces can never drift out of sync with each other.
const STANDALONE_PORT_NAME = 'privacy-standalone';

/** The ONE message router for every internal caller (popup, side panel) AND the standalone
 *  page's externally_connectable port. Nothing about the pipeline (startAutofill,
 *  autofillVision, route_planner downstream, the validator) is duplicated per-caller -- this
 *  function IS the shared entry point; only the connect-time origin check above it differs
 *  between chrome.runtime.onConnect and chrome.runtime.onConnectExternal. */
function handlePrivacyPort(port: chrome.runtime.Port) {
  port.onMessage.addListener(message => {
    if (message.type === 'START') {
      if (active) finish(active, STATUS.cancelled, 'cancelled');
      const run: Run = { port, abort: new AbortController(), stage: 'observe', timer: setTimeout(() => {
        finish(run, STATUS.timeout, 'timeout');
      }, 30_000) };
      active = run;
      void start(run, message.windowId, message.address).catch(e => finish(run, STATUS[reasonOf(e, 'observation-failed')], reasonOf(e, 'observation-failed')));
    } else if (active?.port === port && message.type === 'VISION') {
      const run = active;
      void plan(run, message).catch(e => finish(run, STATUS[reasonOf(e, 'vision-failed')], reasonOf(e, 'vision-failed')));
    } else if (active?.port === port && message.type === 'CANCEL') {
      finish(active, STATUS.cancelled, 'cancelled');
    } else if (message.type === 'SCAN') {
      // Phase 1 "Scan page": independent of the fill state machine above. Reads the
      // active tab's DOM and returns a PageSnapshot + capture stats; sends nothing out.
      void runScan({ overlay: !!message.overlay })
        .then(result => { try { port.postMessage({ type: 'SCAN_RESULT', ...result }); } catch { /* closed popup */ } })
        .catch(e => {
          try {
            port.postMessage({
              type: 'SCAN_ERROR',
              code: e instanceof ScanError ? e.code : 'scan_failed',
              detail: String(e?.message || e),
            });
          } catch { /* closed popup */ }
        });
    } else if (message.type === 'OVERLAY_TOGGLE') {
      void toggleOverlay(!!message.on);
    } else if (message.type === 'AUTOFILL_DISCOVER') {
      void discoverAutofillFields(port, message.windowId);
    } else if (message.type === 'STANDALONE_HANDSHAKE') {
      // The standalone page's "Connect" flow: resolve which tab a page-aware turn would
      // target, WITHOUT starting a run (no scan, no vault, no network call) -- just a
      // liveness + tab-scope check so the page can show an honest connected/not-found state
      // before the user sends anything. Never runs for the side panel (it targets a tab it
      // resolves itself at send-time; this message only exists for the external port).
      //
      // The connecting page is ITSELF an http(s) tab (the chat window), so the plain
      // "active tab" query can resolve to the chat window's own tab -- excluding it is not
      // optional, it's the whole point of "connect this chat to a DIFFERENT tab".
      const ownTabId = port.sender?.tab?.id;
      void chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(async ([primary]) => {
        let tab = primary;
        if (!tab || tab.id === ownTabId || !tab.url || !/^(https?|file):\/\//.test(tab.url) || AF_RESTRICTED.test(tab.url)) {
          // The chat tab itself was the "active" one (or the primary query failed/unusable) --
          // fall back to the most-recently-active OTHER tab across all normal windows.
          const all = await chrome.tabs.query({}).catch(() => []);
          const candidates = all
            .filter(t => t.id !== ownTabId && t.url && /^(https?|file):\/\//.test(t.url) && !AF_RESTRICTED.test(t.url))
            .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
          tab = candidates[0];
        }
        try {
          port.postMessage({
            type: 'STANDALONE_HANDSHAKE_RESULT',
            ok: !!tab?.id,
            tab: tab?.id !== undefined && tab.url ? { id: tab.id, host: new URL(tab.url).host || tab.url } : null,
          });
        } catch { /* port closed */ }
      }).catch(() => {
        try { port.postMessage({ type: 'STANDALONE_HANDSHAKE_RESULT', ok: false, tab: null }); } catch { /* closed */ }
      });
    } else if (message.type === 'AUTOFILL_START') {
      // `instruction` / `tabScope` / `targetTabId` are optional -- the popup Autofill tab
      // sends none of them; the side panel AND the standalone page's connect flow send all
      // three. Passed straight through to the run, unchanged from Phase 1.
      void startAutofill(port, message.windowId, message.entries ?? [], {
        instruction: typeof message.instruction === 'string' ? message.instruction : undefined,
        tabScope: message.tabScope,
        targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
      });
    } else if (message.type === 'SIDEPANEL_CHAT') {
      // Plain conversation with local Qwen -- NO page access, NO scan. Shared by the side
      // panel's general-chat mode and (when NOT connected) the standalone page.
      void plainChat(port, message.chatId, message.messages);
    } else if (message.type === 'AUTOFILL_VISION') {
      void autofillVision(getActiveAutofill(), message);
    } else if (message.type === 'AUTOFILL_CANCEL') {
      finishAutofill(getActiveAutofill(), 'cancelled');
    }
  });
  port.onDisconnect.addListener(() => {
    if (active?.port === port) finish(active, STATUS.cancelled, 'cancelled');
    const af = getActiveAutofill();
    if (af?.port === port) finishAutofill(af, 'cancelled');
  });
}

chrome.runtime.onConnect.addListener(port => {
  if (!SIDEPANEL_PORTS.has(port.name) || port.sender?.id !== chrome.runtime.id ||
      !port.sender?.url || !SIDEPANEL_URLS.has(port.sender.url)) { port.disconnect(); return; }
  handlePrivacyPort(port);
});

// externally_connectable: only a page whose origin matches manifest.json's
// externally_connectable.matches (http://localhost/*) can reach this at all -- Chrome enforces
// that before the port is ever handed to this listener. The extra name check keeps it to the
// one channel the standalone page's connect flow actually uses.
try {
  chrome.runtime.onConnectExternal?.addListener(port => {
    if (port.name !== STANDALONE_PORT_NAME) { port.disconnect(); return; }
    handlePrivacyPort(port);
  });
} catch { /* no onConnectExternal (older Chrome) -- standalone Connect will report unavailable */ }
/** General chat with local Qwen -- NO page context. Forwards the conversation to the backend
 *  /api/chat (same endpoint the standalone chat window uses) and streams a single reply back
 *  on the port. Nothing here scans a tab or touches the pipeline. */
async function plainChat(port: chrome.runtime.Port, chatId: string, messages: unknown) {
  const send = (m: unknown) => { try { port.postMessage(m); } catch { /* closed */ } };
  const list = Array.isArray(messages) ? messages : [];
  const clean = list
    .filter((m): m is { role: string; content: string } =>
      !!m && typeof m === 'object' && typeof (m as { content?: unknown }).content === 'string'
      && ['user', 'assistant'].includes((m as { role?: string }).role ?? ''))
    .slice(-12)
    .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!clean.length) { send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: false }); return; }
  try {
    const res = await fetch(`${ORIGIN}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: clean }),
      redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) { send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: false }); return; }
    const json = await res.json() as { reply?: unknown; provider?: unknown };
    if (typeof json.reply !== 'string' || json.provider !== 'qwen-local') {
      send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: false }); return;
    }
    send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: true, reply: json.reply });
  } catch {
    send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: false });
  }
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (active?.tabId === tabId && (change.status === 'loading' || change.url)) {
    finish(active, STATUS.navigated, 'navigated');
  }
  const af = getActiveAutofill();
  if (af?.tabId === tabId && (change.status === 'loading' || change.url)) finishAutofill(af, 'navigated');
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (active?.tabId === tabId) finish(active, STATUS.cancelled, 'cancelled');
  const af = getActiveAutofill();
  if (af?.tabId === tabId) finishAutofill(af, 'cancelled');
});

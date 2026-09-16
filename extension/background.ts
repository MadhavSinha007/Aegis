import { runBrowserChat, answerBrowserConfirmation, cancelBrowserChat } from './browser-agent';
import { buildPayload } from './protocol';
import { Task, type Binding } from './task';
import { readCapped } from './planner-io';
import { ORIGIN, FIXTURE_URL as FIXTURE, PLANNER_URL as PLANNER, NAMED_PRADAN_URL, STANDALONE_PORT_NAME, MCP_RELAY_PORT_NAME } from './config';
import { runScan, toggleOverlay, ScanError } from './scan';
import { startAutofill, autofillVision, finishAutofill, getActiveAutofill, discoverAutofillFields, activeWebTab, watchNextAutofillFinish, RESTRICTED as AF_RESTRICTED } from './autofill-run';
import { runAgentPlan, discoverClickableTargets, type AgentPlanStep } from './agent-actions';
import { getAgentMode, setAgentMode, type AgentMode } from './agent-mode';
import { getSharedChatHistory, clearSharedChatHistory } from './shared-chat';
import { classifyChatIntent, extractNavigateTarget, ACT as ACT_PATTERN } from './chat-intent';
import { executeBrowserAction, observeBrowser, safeBrowserUrl, type BrowserSession } from './browser-tools';
import { encryptLocal, decryptLocal } from './local-crypto';
import { PROFILE_STORE_KEY, PROFILE_REFS, CREDENTIAL_REFS, extensionProfileEntries } from './profile-store';
import { handleMcpRelayPort } from './mcp-bridge';

// TEMPORARY: a build marker to confirm which build the loaded extension is actually running --
// two fixes in a row showed zero effect when tested, which is the exact signature of a stale
// unpacked-extension load, not a code problem. Check chrome://extensions -> Aegis -> "service
// worker" (Inspect views) console for this line; if it is missing or shows an old timestamp,
// the extension was not actually reloaded from the current dist/. Remove once confirmed.
console.log('[Aegis BUILD]', new Date().toISOString());

async function storeExternalProfile(port: chrome.runtime.Port, message: { requestId?: string; entries?: unknown }) {
  const reject = () => { try { port.postMessage({ type: 'PROFILE_STORE_RESULT', requestId: message.requestId,
    error: 'invalid-profile' }); } catch { /* closed */ } };
  if (!port.sender?.tab || !Array.isArray(message.entries)) { reject(); return; }
  const clean = message.entries.filter((entry): entry is [string, string] =>
    Array.isArray(entry) && entry.length === 2 && PROFILE_REFS.has(entry[0]) &&
    typeof entry[1] === 'string' && entry[1].length > 0 && entry[1].length <= 200);
  if (clean.length !== message.entries.length || clean.length > PROFILE_REFS.size) { reject(); return; }
  const prior = ((await chrome.storage.local.get(PROFILE_STORE_KEY))[PROFILE_STORE_KEY] || {}) as Record<string, string>;
  for (const [ref, value] of clean) prior[ref] = CREDENTIAL_REFS.has(ref) ? await encryptLocal(value.trim()) : value.trim();
  await chrome.storage.local.set({ [PROFILE_STORE_KEY]: prior });
  try { port.postMessage({ type: 'PROFILE_STORE_RESULT', requestId: message.requestId,
    refs: Object.keys(prior).filter(ref => PROFILE_REFS.has(ref)) }); } catch { /* closed */ }
}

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

// --- Agent actions: navigate / click / submit, mode-gated confirmation round-trip ----------
// A background service worker cannot show a dialog itself -- runAgentPlan()'s confirmStep
// callback posts an AGENT_CONFIRM_REQUEST to the SAME port the plan came in on and waits for
// an AGENT_CONFIRM_RESPONSE carrying the same confirmId. One pending confirm at a time per
// run (runAgentPlan halts on the first unapproved/refused step, so there is never more than
// one outstanding prompt for a given plan).
const pendingConfirms = new Map<string, (approved: boolean) => void>();
function resolvePendingConfirm(confirmId: string, approved: boolean) {
  const resolve = pendingConfirms.get(confirmId);
  if (resolve) { pendingConfirms.delete(confirmId); resolve(approved); }
}

async function runAgentPlanForPort(port: chrome.runtime.Port, message: {
  windowId?: number; scanId?: string; observationId?: string; steps?: AgentPlanStep[];
  confirmedHighOrigins?: string[]; confirmedNavigationUrls?: string[]; allowlistedNavigationUrls?: string[];
  targetTabId?: number;
}) {
  const steps = Array.isArray(message.steps) ? message.steps : [];
  const scanId = typeof message.scanId === 'string' ? message.scanId : '';
  const observationId = typeof message.observationId === 'string' ? message.observationId : scanId;
  if (!steps.length || !scanId) {
    try { port.postMessage({ type: 'AGENT_PLAN_RESULT', results: [], error: 'empty-plan' }); } catch { /* closed */ }
    return;
  }
  try {
    const results = await runAgentPlan(
      message.windowId, scanId, observationId, steps,
      (step, reasons) => new Promise<boolean>(resolve => {
        const confirmId = crypto.randomUUID();
        pendingConfirms.set(confirmId, resolve);
        try { port.postMessage({ type: 'AGENT_CONFIRM_REQUEST', confirmId, step, reasons }); } catch { resolve(false); }
      }),
      {
        confirmedHighOrigins: new Set(message.confirmedHighOrigins ?? []),
        confirmedNavigationUrls: new Set(message.confirmedNavigationUrls ?? []),
        allowlistedNavigationUrls: new Set(message.allowlistedNavigationUrls ?? []),
        targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
      },
    );
    try { port.postMessage({ type: 'AGENT_PLAN_RESULT', results }); } catch { /* closed */ }
  } catch (e) {
    try { port.postMessage({ type: 'AGENT_PLAN_RESULT', results: [], error: String((e as Error)?.message ?? e) }); } catch { /* closed */ }
  }
}

// --- On-page "sign-in form detected" banner ------------------------------------------------
// A structural, local-only scan (the SAME login_form page-role check already used by the
// chat "log in" flow) runs automatically once a normal http(s) tab finishes loading. When it
// finds a login form, an on-page banner (page-banner.ts) offers to fill it -- no network call,
// no chat message required. Approving opens the side panel and hands off into the EXACT same
// encrypted-vault login pipeline the "log in" chat command already uses.
const sidepanelPortsByTab = new Map<number, chrome.runtime.Port>();
const bannerShownForHref = new Map<number, string>();
const pendingAutoLogin = new Set<number>();

async function showBanner(tabId: number, state: 'scanning' | 'found' | 'working' | 'hidden', detail?: string) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['page-banner.js'] });
    await chrome.tabs.sendMessage(tabId, { type: 'AEGIS_BANNER_SET', state, detail });
  } catch { /* restricted page, or the tab closed mid-injection */ }
}

async function checkForSensitiveForm(tabId: number, href: string) {
  if (bannerShownForHref.get(tabId) === href) return; // already handled this exact page
  // chrome.tabs.onUpdated's 'complete' status does not guarantee the page has finished
  // painting/hydrating (seen in practice: an immediate scan sometimes runs against a DOM that
  // hasn't settled yet) -- one short retry catches that without meaningfully delaying detection
  // on the (common) case where the page was already ready.
  let pageRoles: string[] | undefined;
  for (const delayMs of [0, 500]) {
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
    try { pageRoles = (await observeBrowser({ tabId })).pageRoles; } catch { return; }
    if (pageRoles?.includes('login_form')) break;
  }
  if (!pageRoles?.includes('login_form')) return;
  bannerShownForHref.set(tabId, href);
  await showBanner(tabId, 'scanning');
  await new Promise(resolve => setTimeout(resolve, 700));
  await showBanner(tabId, 'found', 'Sign-in form detected. Fill it with your saved details?');
}

function triggerAutoLogin(port: chrome.runtime.Port, tabId: number) {
  const chatId = crypto.randomUUID();
  void runBrowserChat(port, chatId, 'log in', () => plainChat(port, chatId, 'log in'), {
    targetTabId: tabId,
    onLoginForm: loginTabId => startLoginAutofill(port, { chatId, windowId: undefined }, 'log in', loginTabId, null),
  });
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id !== chrome.runtime.id || !sender.tab?.id || !message || typeof message !== 'object') return;
  const tabId = sender.tab.id;
  if (message.type === 'AEGIS_BANNER_APPROVE') {
    const existing = sidepanelPortsByTab.get(tabId);
    if (existing) { triggerAutoLogin(existing, tabId); return; }
    pendingAutoLogin.add(tabId);
    // Called synchronously (no prior await) so the side panel's user-gesture requirement is
    // satisfied by the click that produced this message.
    void chrome.sidePanel.open({ tabId, windowId: sender.tab.windowId }).catch(() => { pendingAutoLogin.delete(tabId); });
  }
});

/** The ONE message router for every internal caller (popup, side panel) AND the standalone
 *  page's externally_connectable port. Nothing about the pipeline (startAutofill,
 *  autofillVision, route_planner downstream, the validator) is duplicated per-caller -- this
 *  function IS the shared entry point; only the connect-time origin check above it differs
 *  between chrome.runtime.onConnect and chrome.runtime.onConnectExternal. */
function handlePrivacyPort(port: chrome.runtime.Port) {
  const ownTabId = port.sender?.tab?.id;
  if (ownTabId !== undefined && port.name !== STANDALONE_PORT_NAME) {
    sidepanelPortsByTab.set(ownTabId, port);
    port.onDisconnect.addListener(() => { if (sidepanelPortsByTab.get(ownTabId) === port) sidepanelPortsByTab.delete(ownTabId); });
    if (pendingAutoLogin.delete(ownTabId)) triggerAutoLogin(port, ownTabId);
  }
  port.onMessage.addListener(message => {
    if (port.name === STANDALONE_PORT_NAME && message.type === 'PROFILE_STORE') {
      void storeExternalProfile(port, message).catch(() => {
        try { port.postMessage({ type: 'PROFILE_STORE_RESULT', requestId: message.requestId, error: 'storage-failed' }); } catch { /* closed */ }
      });
    } else if (port.name === STANDALONE_PORT_NAME && message.type === 'PROFILE_REFS_GET') {
      void chrome.storage.local.get(PROFILE_STORE_KEY).then(got => {
        const profile = got[PROFILE_STORE_KEY] as Record<string, string> | undefined;
        try { port.postMessage({ type: 'PROFILE_REFS_RESULT', requestId: message.requestId,
          refs: Object.keys(profile || {}).filter(ref => PROFILE_REFS.has(ref)) }); } catch { /* closed */ }
      });
    } else if (message.type === 'BROWSER_CONFIRM_RESPONSE') {
      answerBrowserConfirmation(port, message.confirmId, message.approved === true);
    } else if (message.type === 'BROWSER_CANCEL') {
      cancelBrowserChat(port);
    } else if (message.type === 'BROWSER_RESET') {
      cancelBrowserChat();
    } else if (message.type === 'START') {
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
            ok: true,
            tab: tab?.id !== undefined && tab.url ? { id: tab.id, host: new URL(tab.url).host || tab.url } : null,
          });
        } catch { /* port closed */ }
      }).catch(() => {
        try { port.postMessage({ type: 'STANDALONE_HANDSHAKE_RESULT', ok: true, tab: null }); } catch { /* closed */ }
      });
    } else if (message.type === 'INTENT_CLASSIFY') {
      const intent = classifyChatIntent(typeof message.text === 'string' ? message.text : '');
      try { port.postMessage({ type: 'INTENT_CLASSIFY_RESULT', requestId: message.requestId, intent }); } catch { /* closed */ }
    } else if (message.type === 'AUTOMATED_TURN') {
      const text = typeof message.text === 'string' ? message.text.trim() : '';
      const intent = classifyChatIntent(text);
      // "PRADAN" is a deliberate local-demo alias. Resolving it here keeps named-site
      // navigation deterministic and prevents the planner from guessing a public URL.
      const namedPradan = /\b(?:open|visit|go\s+to|navigate\s+to|browse\s+to|launch)\s+(?:the\s+)?pradan\b/i.test(text);
      const navigateTarget = intent === 'navigate'
        ? (namedPradan ? NAMED_PRADAN_URL : extractNavigateTarget(text))
        : null;
      const isCompound = intent === 'navigate' && !!navigateTarget && ACT_PATTERN.test(text);
      const isDirectLogin = /^\s*(?:first\s+)?(?:(?:please|can you|could you|can u)\s+)?(?:log\s*in|login|sign\s*in)(?:\s+(?:to|with)\b.*)?[.!]?\s*$/i.test(text);
      const { loginPart, continuation } = splitLoginContinuation(text);
      const isLoginWithContinuation = /^\s*(?:first\s+)?(?:(?:please|can you|could you|can u)\s+)?(?:log\s*in|login|sign\s*in)\b/i.test(loginPart) && !!continuation;
      const usesSavedDetails = /\b(form|saved|my\s+(?:name|email|phone|address|coordinate)|email|address|coordinate|contact\s+details?)\b/i.test(text) || isDirectLogin || isLoginWithContinuation;
      // The client's audit-card UI keys off intent 'act'/'inspect' to show the scan/plan/
      // validator trail -- a compound "navigate + act" instruction DOES scan and fill after
      // navigating, so it gets that same UI, even though classifyChatIntent's own (routing)
      // answer stays 'navigate' (checked above, unaffected by what the client is told here).
      try { port.postMessage({ type: 'AUTOMATED_INTENT', chatId: message.chatId, intent: isCompound ? 'act' : intent }); } catch { /* closed */ }
      if (isCompound) {
        // Compound instruction ("open ilovepdf.com and login"): the navigation half is
        // deterministic and unambiguous -- do it directly, no model judgment needed -- then
        // hand the SAME instruction to the deterministic fill pipeline (scan -> Schema A/B ->
        // local-validator -> PASSWORD_1 reference-resolution -> CRITICAL confirm gate) against
        // the now-loaded page for the login/fill half. Browser-tools' own planner has no
        // reference-resolution mechanism at all (its `fill` action takes literal text, which is
        // exactly why it was previously telling the user "passwords require user takeover" --
        // correct for ITS action vocabulary, wrong for what the user actually asked). A pure
        // "open X" with nothing else requested still falls through to the plain navigate
        // branch below, unchanged.
        void navigateThenFill(port, message, text, navigateTarget);
      } else if (intent === 'conversation') {
        void plainChat(port, message.chatId, text);
      } else if (intent === 'navigate') {
        // Named local aliases are resolved above. Feed the resolved, literal destination to
        // the browser service so its existing single-navigation completion path applies and
        // Qwen never has to guess what "PRADAN" means.
        const browserOrder = namedPradan && navigateTarget ? `open ${navigateTarget}` : text;
        // A pure "open X" can still land on a login wall mid-navigation (a protected catalog
        // page redirecting through SSO) even though the instruction never said "log in" --
        // hand off to the credential pipeline the same way an explicit login instruction does,
        // resuming the SAME original text afterward, instead of letting the browser-agent
        // planner silently declare "done" while actually blocked behind an unresolved form.
        void runBrowserChat(port, message.chatId, browserOrder, () => plainChat(port, message.chatId, text), {
          onLoginForm: tabId => startLoginAutofill(port, message, browserOrder, tabId, text),
          targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
        });
      } else if (intent === 'act' && (isDirectLogin || isLoginWithContinuation)) {
        if (port.name === STANDALONE_PORT_NAME) {
          void runStandaloneLoginBrowser(port, message, text, continuation);
        } else {
          // Pin the tab explicitly: without this, observeBrowser() falls back to "whatever
          // tab Chrome currently reports active," which a saved-details resume can no longer
          // guarantee is the target page -- filling credentials now happens in the popup's
          // own Autofill tab, a real tab switch that can leave a DIFFERENT tab active by the
          // time the resumed turn actually runs.
          void runBrowserChat(port, message.chatId, 'log in', () => plainChat(port, message.chatId, text), {
            onLoginForm: tabId => startLoginAutofill(port, message, 'log in', tabId, continuation),
            targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
          });
        }
      } else if (intent === 'act' && !usesSavedDetails) {
        // Generic clicks/search-box interactions use the browser agent's extension-sanitized
        // semantic observation. Personal-data/form fills stay in the vault/Schema-A path.
        // Same login-wall handoff as the navigate branch above -- "browse to download X" can
        // hit a protected page's SSO redirect without ever having said "log in".
        void runBrowserChat(port, message.chatId, text, () => plainChat(port, message.chatId, text), {
          onLoginForm: tabId => startLoginAutofill(port, message, text, tabId, text),
          targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
        });
      } else {
        // Saved personal/login details live ONLY in the Autofill tab's own storage now (the
        // shared PROFILE_STORE_KEY, also read by extensionProfileEntries()) -- chat never
        // holds a copy of its own, so an explicit entries array from chat is no longer
        // expected; fall back to the shared store exactly like AUTOFILL_START and the
        // standalone page already do below.
        void (async () => startAutofill(port, message.windowId,
          message.entries?.length ? message.entries : await extensionProfileEntries(), {
          instruction: text, intent,
          tabScope: message.tabScope,
          targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
        }))();
      }
    } else if (message.type === 'AUTOFILL_START') {
      // `instruction` / `tabScope` / `targetTabId` are optional -- the popup Autofill tab
      // sends none of them; the side panel AND the standalone page's connect flow send all
      // three. Passed straight through to the run, unchanged from Phase 1.
      void (async () => {
        const entries = message.entries?.length ? message.entries : await extensionProfileEntries();
        await startAutofill(port, message.windowId, entries, {
          instruction: typeof message.instruction === 'string' ? message.instruction : undefined,
          intent: message.intent,
          tabScope: message.tabScope,
          targetTabId: typeof message.targetTabId === 'number' ? message.targetTabId : undefined,
        });
      })();
    } else if (message.type === 'SIDEPANEL_CHAT') {
      // Plain conversation with local Qwen -- NO page access, NO scan. Shared by the side
      // panel's general-chat mode and (when NOT connected) the standalone page. `text` is
      // just the NEW user turn -- plainChat() builds the actual context from the shared,
      // persisted history (shared-chat.ts), not from whatever the caller's own array holds.
      const text = message.text ?? message.messages?.at(-1)?.content;
      if (classifyChatIntent(typeof text === 'string' ? text : '') === 'conversation') {
        void plainChat(port, message.chatId, text);
      } else {
        void runBrowserChat(port, message.chatId, typeof text === 'string' ? text : '', () => plainChat(port, message.chatId, text));
      }
    } else if (message.type === 'CHAT_HISTORY_GET') {
      // Both surfaces call this on load to render whatever the OTHER surface already added,
      // instead of starting from an empty thread every time a page/panel is (re)opened.
      void getSharedChatHistory().then(history => { try { port.postMessage({ type: 'CHAT_HISTORY_RESULT', history }); } catch { /* closed */ } }).catch(() => { /* polling retries; sends report connectivity errors */ });
    } else if (message.type === 'CHAT_HISTORY_CLEAR') {
      cancelBrowserChat();
      void clearSharedChatHistory().then(() => { try { port.postMessage({ type: 'CHAT_HISTORY_RESULT', history: [] }); } catch { /* closed */ } }).catch(() => { try { port.postMessage({ type: 'CHAT_HISTORY_ERROR' }); } catch { /* closed */ } });
    } else if (message.type === 'AUTOFILL_VISION') {
      void autofillVision(getActiveAutofill(), message);
    } else if (message.type === 'AUTOFILL_CANCEL') {
      finishAutofill(getActiveAutofill(), 'cancelled');
    } else if (message.type === 'AGENT_MODE_GET') {
      void getAgentMode().then(mode => { try { port.postMessage({ type: 'AGENT_MODE_RESULT', mode }); } catch { /* closed */ } });
    } else if (message.type === 'AGENT_MODE_SET') {
      // The one-time "this is what Bypass does and does not remove" confirmation dialog is
      // the SIDE PANEL'S job (shown before this message is ever sent) -- this handler is the
      // storage primitive, trusting the caller already gated the switch-to-bypass UX.
      const mode: AgentMode = ['confirm', 'plan-approve', 'bypass'].includes(message.mode) ? message.mode : 'confirm';
      void setAgentMode(mode).then(() => { try { port.postMessage({ type: 'AGENT_MODE_RESULT', mode }); } catch { /* closed */ } });
    } else if (message.type === 'AGENT_PLAN_RUN') {
      void runAgentPlanForPort(port, message);
    } else if (message.type === 'AGENT_CONFIRM_RESPONSE') {
      resolvePendingConfirm(message.confirmId, !!message.approved);
    } else if (message.type === 'AGENT_DISCOVER_CLICKABLES') {
      // targetTabId (when the caller has one, e.g. the credential-fill demo continuation
      // pinning the exact tab it just filled) takes priority over guessing "whichever tab
      // Chrome currently reports active" -- a saved-details resume can leave a DIFFERENT tab
      // active by the time this runs (filling credentials now happens in the popup's own
      // Autofill tab, a real tab switch).
      void discoverClickableTargets(message.windowId, typeof message.targetTabId === 'number' ? message.targetTabId : undefined)
        .then(r => { try { port.postMessage({ type: 'AGENT_CLICKABLES_RESULT', ...r }); } catch { /* closed */ } })
        .catch(e => { try { port.postMessage({ type: 'AGENT_CLICKABLES_RESULT', error: String((e as Error)?.message ?? e) }); } catch { /* closed */ } });
    }
  });
  port.onDisconnect.addListener(() => {
    cancelBrowserChat(port);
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
// that before the port is ever handed to this listener. The extra name+path check keeps each
// channel to the one page it's meant for: the standalone chat page at "/", the MCP relay page
// (web/mcp-relay.html) at "/mcp-relay" -- a different, separately-scoped bridge (see
// extension/mcp-bridge.ts), routed to its OWN handler rather than handlePrivacyPort's chat/
// autofill message set.
const EXTERNAL_PORT_PATHS: Record<string, string> = { [STANDALONE_PORT_NAME]: '/', [MCP_RELAY_PORT_NAME]: '/mcp-relay' };
try {
  chrome.runtime.onConnectExternal?.addListener(port => {
    const sender = port.sender?.url ? new URL(port.sender.url) : null;
    const localOrigin = new URL(ORIGIN);
    const expectedPath = EXTERNAL_PORT_PATHS[port.name];
    if (!expectedPath || !sender || sender.protocol !== 'http:' ||
        !['localhost', '127.0.0.1'].includes(sender.hostname) || sender.port !== localOrigin.port || sender.pathname !== expectedPath) {
      port.disconnect(); return;
    }
    if (port.name === MCP_RELAY_PORT_NAME) { handleMcpRelayPort(port); return; }
    handlePrivacyPort(port);
  });
} catch { /* no onConnectExternal (older Chrome) -- standalone Connect will report unavailable */ }
/** Forward one turn to the same local conversation used by the web UI. */
async function plainChat(port: chrome.runtime.Port, chatId: string, newUserText: unknown) {
  const send = (m: unknown) => { try { port.postMessage(m); } catch { /* closed */ } };
  const text = typeof newUserText === 'string' ? newUserText.trim() : '';
  try {
    const response = await fetch(ORIGIN + '/api/conversation', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }), signal: AbortSignal.timeout(35000),
      redirect: 'error', credentials: 'omit', cache: 'no-store',
    });
    const result = await response.json();
    send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: response.ok,
      ...result, reason: response.status === 403 ? 'origin-rejected' : 'model-unavailable' });
  } catch {
    send({ type: 'SIDEPANEL_CHAT_RESULT', chatId, ok: false, reason: 'backend-unreachable' });
  }
}

/** Splits "go to X and login, then navigate to Y and download Z" into the login-relevant
 *  clause and an optional CONTINUATION clause for further browser-agent-driven steps (catalog
 *  navigation, a download) once the login fill actually completes. Deliberately simple: splits
 *  on the first "then"/"after that" -- everything after is handed to the browser-agent chat
 *  loop as its own plain-language instruction once login succeeds, not parsed further here.
 *  Without this, a single real-world message combining "login" with further steps would
 *  silently stop after the login fill -- the rest of the instruction was never acted on. */
function splitLoginContinuation(text: string): { loginPart: string; continuation: string | null } {
  const m = /,?\s*(?:and\s+)?then\b\s*|\bafter\s+that\b,?\s*/i.exec(text);
  if (!m) return { loginPart: text, continuation: null };
  const loginPart = text.slice(0, m.index).trim();
  const continuation = text.slice(m.index + m[0].length).trim();
  return { loginPart: loginPart || text, continuation: continuation || null };
}

async function runStandaloneLoginBrowser(
  port: chrome.runtime.Port,
  message: { chatId: string; windowId?: number; entries?: Parameters<typeof startAutofill>[2]; tabScope?: unknown; targetTabId?: number },
  instruction: string, continuation: string | null,
) {
  let handedOff = false;
  try {
    await runBrowserChat(port, message.chatId, 'log in', () => plainChat(port, message.chatId, instruction), {
      targetTabId: message.targetTabId,
      onLoginForm: async tabId => {
        handedOff = true;
        await startLoginAutofill(port, message, 'log in', tabId, continuation);
      },
    });
  } catch { /* a failed handoff is reported below without revealing page or vault values */ }
  if (!handedOff) {
    try { port.postMessage({ type: 'AUTOMATED_FLOW_RESULT', chatId: message.chatId, ok: false,
      error: 'The login form was not reached. No credentials were submitted.' }); } catch { /* closed */ }
  }
}

async function submitStandaloneLogin(
  port: chrome.runtime.Port,
  message: { chatId: string; windowId?: number },
  tabId: number, continuation: string | null,
) {
  const send = (m: unknown) => { try { port.postMessage({ chatId: message.chatId, ...m as object }); } catch { /* closed */ } };
  try {
    const discovered = await discoverClickableTargets(message.windowId, tabId);
    const submit = discovered.clickables.find(c => c.isSubmit);
    if (!submit) throw new Error('No submit button was found on the login form.');
    const step: AgentPlanStep = { type: 'submit', ref: submit.target, url: null, valueRef: null,
      rationale: 'submit the locally filled login form' };
    const results = await runAgentPlan(message.windowId, discovered.scanId, discovered.observationId,
      [step], (candidate, reasons) => new Promise<boolean>(resolve => {
        const confirmId = crypto.randomUUID();
        pendingConfirms.set(confirmId, resolve);
        try { port.postMessage({ type: 'AGENT_CONFIRM_REQUEST', chatId: message.chatId,
          confirmId, step: candidate, reasons }); } catch { pendingConfirms.delete(confirmId); resolve(false); }
      }), { targetTabId: tabId });
    send({ type: 'AGENT_PLAN_RESULT', results });
    if (results.length !== 1 || !results[0].executed) throw new Error('The login submission was refused or cancelled.');
    if (continuation) {
      const completed = await runBrowserChat(port, message.chatId, continuation,
        () => plainChat(port, message.chatId, continuation), { targetTabId: tabId });
      if (!completed) throw new Error('The follow-up browser task did not complete.');
    }
    send({ type: 'AUTOMATED_FLOW_RESULT', ok: true });
  } catch (e) {
    send({ type: 'AUTOMATED_FLOW_RESULT', ok: false,
      error: e instanceof Error ? e.message.slice(0, 200) : 'The login workflow stopped.' });
  }
}

/** Navigate only to the destination the user explicitly named, then let Qwen repeatedly
 * inspect the current page and select semantic refs until it reaches a real login form.
 * Internal routes are never predefined here. */
async function navigateThenFill(
  port: chrome.runtime.Port,
  message: { chatId: string; windowId?: number; entries?: Parameters<typeof startAutofill>[2]; tabScope?: unknown; targetTabId?: number },
  instruction: string, target: string,
) {
  const send = (m: unknown) => { try { port.postMessage(m); } catch { /* closed */ } };
  const { continuation } = splitLoginContinuation(instruction);
  try {
    const url = safeBrowserUrl(target);
    const session: BrowserSession = typeof message.targetTabId === 'number' ? { tabId: message.targetTabId } : {};
    send({ type: 'BROWSER_PROGRESS', chatId: message.chatId, text: `Navigating to ${url}…` });
    // excludeTabId exists to stop automation from hijacking the tab that HOSTS the automation UI
    // itself (the standalone chat page occupies a real tab). It must never also exclude the tab
    // we were just asked to act on -- for the real side panel, "the tab the panel is attached
    // to" and "the tab message.targetTabId resolved to" are typically the SAME tab (a side panel
    // is not a tab itself; it follows whichever tab is active), so excluding it here rejected the
    // exact tab the user meant, surfacing as "Selected tab is unavailable or protected."
    const excludeTabId = port.sender?.tab?.id !== session.tabId ? port.sender?.tab?.id : undefined;
    await executeBrowserAction({ kind: 'navigate', url }, session, excludeTabId);
    // The explicit destination was already opened. The browser planner now owns only the
    // remaining login goal, which starts with a grounded observation of this loaded page.
    if (port.name === STANDALONE_PORT_NAME) {
      void runStandaloneLoginBrowser(port, { ...message, targetTabId: session.tabId }, instruction, continuation);
    } else {
      void runBrowserChat(port, message.chatId, 'log in', () => plainChat(port, message.chatId, instruction), {
        targetTabId: session.tabId,
        onLoginForm: tabId => startLoginAutofill(port, message, 'log in', tabId, continuation),
      });
    }
  } catch (e) {
    send({ type: 'SIDEPANEL_CHAT_RESULT', chatId: message.chatId, ok: false,
      error: e instanceof Error ? e.message : 'Navigation failed.' });
    if (port.name === STANDALONE_PORT_NAME) send({ type: 'AUTOMATED_FLOW_RESULT', chatId: message.chatId,
      ok: false, error: 'The requested site could not be opened.' });
  }
}

/** The planner has proved the current page contains a visible username/password/submit
 * structure. The credential pipeline alone resolves encrypted values and fills password refs. */
async function startLoginAutofill(
  port: chrome.runtime.Port,
  message: { chatId: string; windowId?: number; entries?: Parameters<typeof startAutofill>[2]; tabScope?: unknown; targetTabId?: number },
  instruction: string, tabId: number, continuation: string | null,
) {
  const send = (m: unknown) => { try { port.postMessage(m); } catch { /* closed */ } };
  if (continuation || port.name === STANDALONE_PORT_NAME) {
    watchNextAutofillFinish((reason, _filled, filledValueRefs) => {
      const complete = reason === 'success' && ['USERNAME_1', 'PASSWORD_1']
        .every(ref => filledValueRefs.includes(ref));
      if (complete) {
        if (port.name === STANDALONE_PORT_NAME) {
          void submitStandaloneLogin(port, message, tabId, continuation);
        } else if (continuation) {
          send({ type: 'AUTOFILL_CONTINUATION_READY', chatId: message.chatId, text: continuation });
        }
      } else if (port.name === STANDALONE_PORT_NAME) {
        send({ type: 'AUTOMATED_FLOW_RESULT', chatId: message.chatId, ok: false,
          error: 'The credential fill was not completed; nothing was submitted.' });
      }
    });
  }
  const entries = port.name === STANDALONE_PORT_NAME
    ? await extensionProfileEntries()
    : message.entries?.length ? message.entries : await extensionProfileEntries();
  // A login is atomic: if either credential is missing, scan the form and ask for the
  // missing values locally. Never fill just one field and then submit or resume.
  const completeVault = ['USERNAME_1', 'PASSWORD_1'].every(ref => entries.some(e => e[0] === ref));
  const loginEntries = completeVault ? entries : [];
  void startAutofill(port, message.windowId, loginEntries as Parameters<typeof startAutofill>[2], {
    instruction, intent: 'act', tabScope: message.tabScope as never,
    targetTabId: tabId,
  });
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (active?.tabId === tabId && (change.status === 'loading' || change.url)) {
    finish(active, STATUS.navigated, 'navigated');
  }
  const af = getActiveAutofill();
  if (af?.tabId === tabId && (change.status === 'loading' || change.url)) finishAutofill(af, 'navigated');
  if (change.status === 'complete' && tab.url && /^https?:\/\//.test(tab.url) && !AF_RESTRICTED.test(tab.url)) {
    void checkForSensitiveForm(tabId, tab.url);
  }
});
chrome.tabs.onRemoved.addListener(tabId => {
  if (active?.tabId === tabId) finish(active, STATUS.cancelled, 'cancelled');
  const af = getActiveAutofill();
  if (af?.tabId === tabId) finishAutofill(af, 'cancelled');
  sidepanelPortsByTab.delete(tabId);
  bannerShownForHref.delete(tabId);
  pendingAutoLogin.delete(tabId);
});

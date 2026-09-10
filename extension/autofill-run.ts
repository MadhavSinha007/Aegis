// Background-side orchestrator for the protocol-3 multi-field autofill flow. Kept separate
// from background.ts's single shipping-address state machine; rides the same authenticated
// popup port. The only network call is the one POST to /autofill with buildAutofillPayload's
// ids/enums/opaque-refs body -- no page text, no screenshot, no value.
import { buildAutofillPayload, parseAutofillPlan, REF_FOR_KIND, type AutofillControl, type FieldKind, type ValueRef } from './autofill-protocol';
import { AutofillVault } from './autofill-vault';
import { readCapped } from './planner-io';
import { ORIGIN } from './config';
import { showPageScanEffect } from './page-scan-effect';

const PLAN_BODY_LIMIT = 16_384;
const RESTRICTED = /^(chrome|edge|about|moz-extension|chrome-extension|devtools|view-source):/i;
type Reason = 'success' | 'no-fields' | 'nothing-to-fill' | 'wrong-tab' | 'permission-needed'
  | 'file-access' | 'observation-failed' | 'capture-failed' | 'vision-failed' | 'stale'
  | 'planner-rejected' | 'timeout' | 'cancelled' | 'navigated';
class RunError extends Error { constructor(public reason: Reason) { super(reason); } }
function fail(r: Reason): never { throw new RunError(r); }

type Run = {
  port: chrome.runtime.Port; abort: AbortController; timer: ReturnType<typeof setTimeout>;
  stage: 'observe' | 'vision' | 'plan';
  tabId?: number; documentId?: string; href?: string;
  observationId: string; taskId: string;
  vault: AutofillVault; availableKinds: FieldKind[];
  sentControls: AutofillControl[];
  pageKind: 'checkout' | 'signup' | 'form' | 'unknown';
};
let active: Run | undefined;

const post = (run: Run, m: unknown) => { try { run.port.postMessage(m); } catch { /* closed */ } };
const live = (run: Run) => { if (active !== run || run.abort.signal.aborted) fail('cancelled'); };

export function finishAutofill(run: Run | undefined, reason: Reason, filled = 0, planned = 0) {
  if (!run || active !== run) return;
  active = undefined;
  clearTimeout(run.timer);
  run.abort.abort();
  run.vault.clear();
  if (run.tabId !== undefined && run.documentId) {
    void chrome.tabs.sendMessage(run.tabId, { type: 'AF_CANCEL', observationId: run.observationId },
      { documentId: run.documentId }).catch(() => {});
  }
  post(run, { type: 'AUTOFILL_RESULT', reason, filled, planned });
}

async function afSend<T>(run: Run, message: unknown): Promise<T> {
  live(run);
  const r = await chrome.tabs.sendMessage(run.tabId!, message, { documentId: run.documentId });
  live(run);
  return r as T;
}

export async function startAutofill(port: chrome.runtime.Port, windowId: number | undefined,
                                    entries: Array<[ValueRef, string]>) {
  if (active) finishAutofill(active, 'cancelled');
  const vault = new AutofillVault(entries);
  const run: Run = {
    port, abort: new AbortController(), stage: 'observe',
    observationId: crypto.randomUUID(), taskId: crypto.randomUUID(),
    vault, availableKinds: [], sentControls: [], pageKind: 'unknown',
    timer: setTimeout(() => finishAutofill(run, 'timeout'), 30_000),
  };
  active = run;
  run.availableKinds = vault.availableKinds(r => REF_FOR_KIND_INVERSE(r as ValueRef)) as FieldKind[];
  try {
    if (!run.availableKinds.length) fail('nothing-to-fill');
    const tab = await activeWebTab(windowId);
    live(run);
    const tabId = tab?.id;
    const tabUrl = tab?.url;
    if (tabId === undefined || !tabUrl) fail('wrong-tab');
    run.tabId = tabId; run.href = tabUrl;
    const injected = await chrome.scripting
      .executeScript({ target: { tabId }, files: ['autofill-content.js'] })
      .catch(() => fail(tabUrl.startsWith('file://') ? 'file-access' : 'permission-needed'));
    live(run);
    run.documentId = injected[0]?.documentId;
    if (!run.documentId) fail('observation-failed');

    const observed = await afSend<{ ok: boolean; reason?: string; origin?: string; pageKind?: string; controls?: AutofillControl[] }>(
      run, { type: 'AF_OBSERVE', observationId: run.observationId });
    const controls = observed?.controls ?? [];
    if (!observed?.ok || !controls.length) fail(observed?.reason === 'no-fields' ? 'no-fields' : 'observation-failed');
    if (observed.origin !== new URL(tabUrl).origin) fail('observation-failed');

    // Send only controls we actually have a value for -- tighter than describing the whole form.
    const usable = controls.filter(c => run.availableKinds.includes(c.fieldKind));
    if (!usable.some(c => c.state === 'empty')) fail('nothing-to-fill');
    run.sentControls = usable;
    run.pageKind = (['checkout', 'signup', 'form', 'unknown'] as const).includes(observed.pageKind as never)
      ? observed.pageKind as 'checkout' | 'signup' | 'form' | 'unknown' : 'unknown';

    const screenshot = await chrome.tabs
      .captureVisibleTab(tab!.windowId, { format: 'png' })
      .catch(() => fail('capture-failed'));
    live(run);
    run.stage = 'vision';
    post(run, {
      type: 'AUTOFILL_CAPTURE', taskId: run.taskId, screenshot,
      controls: usable, pageKind: run.pageKind,
    });
  } catch (e) {
    finishAutofill(run, e instanceof RunError ? e.reason : 'observation-failed');
  }
}

export async function autofillVision(run: Run | undefined, msg: { taskId: string; ok: boolean; textPixels: number }) {
  if (!run || active !== run || run.stage !== 'vision' || msg.taskId !== run.taskId) return;
  try {
    if (!msg.ok) fail('vision-failed');
    run.stage = 'plan';
    const fresh = await afSend<{ ok: boolean; origin?: string }>(run, { type: 'AF_CHECK', observationId: run.observationId });
    if (!fresh?.ok) fail('stale');

    const payload = buildAutofillPayload({
      taskId: run.taskId, observationId: run.observationId, pageKind: run.pageKind,
      controls: run.sentControls, availableKinds: run.availableKinds, textPixels: msg.textPixels,
    });
    post(run, { type: 'AUTOFILL_PAYLOAD', payload });

    const response = await fetch(`${ORIGIN}/autofill`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      signal: run.abort.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    live(run);
    if (!response.ok) fail('planner-rejected');
    const text = await readCapped(response, PLAN_BODY_LIMIT).catch(() => fail('planner-rejected'));
    live(run);

    let actions: ReturnType<typeof parseAutofillPlan>;
    try {
      actions = parseAutofillPlan(JSON.parse(text), run.sentControls, run.availableKinds);
    } catch { return fail('planner-rejected'); }
    if (!actions.length) { finishAutofill(run, 'success', 0, 0); return; }

    const fresh2 = await afSend<{ ok: boolean }>(run, { type: 'AF_CHECK', observationId: run.observationId });
    if (!fresh2?.ok) fail('stale');

    const fills: Array<{ target: string; valueRef: string; value: string }> = [];
    for (const a of actions) {
      try { fills.push({ target: a.target, valueRef: a.valueRef, value: run.vault.resolve(a.valueRef) }); }
      catch { fail('planner-rejected'); }
    }
    // The content script runs the local validator over these before any DOM write and
    // reports back which it refused and why.
    const result = await afSend<{ ok: boolean; filled?: number; refusals?: Array<{ check: string; ref: string; reason: string; needsConfirmation?: boolean }> }>(run, {
      type: 'AF_FILL', observationId: run.observationId, scanId: run.observationId, fills,
    });
    if (!result?.ok) fail('stale');
    if (result.refusals?.length) post(run, { type: 'AUTOFILL_REFUSALS', refusals: result.refusals });
    finishAutofill(run, 'success', result.filled ?? 0, actions.length);
  } catch (e) {
    finishAutofill(run, e instanceof RunError ? e.reason : 'stale');
  }
}

export const getActiveAutofill = () => active;

/** Lightweight discovery only: inject the content script, read which personal-data fields the
 *  active tab's form has, and report them so the popup can show just those rows. No screenshot,
 *  no vault, no planner call, no run state. */
async function activeWebTab(windowId: number | undefined): Promise<chrome.tabs.Tab | undefined> {
  // file:// is allowed too (local fixtures) -- injection there still needs the extension's
  // "Allow access to file URLs" toggle, handled as a distinct error below.
  const usable = (t?: chrome.tabs.Tab) => !!t?.id && !!t.url && /^(https?|file):\/\//.test(t.url) && !RESTRICTED.test(t.url);
  const queries: chrome.tabs.QueryInfo[] = [];
  if (windowId !== undefined) queries.push({ active: true, windowId });
  queries.push({ active: true, lastFocusedWindow: true }, { active: true, currentWindow: true });
  for (const q of queries) {
    const [tab] = await chrome.tabs.query(q).catch(() => []);
    if (usable(tab)) return tab;
  }
  return undefined;
}

export async function discoverAutofillFields(port: chrome.runtime.Port, windowId: number | undefined) {
  const send = (m: unknown) => { try { port.postMessage(m); } catch { /* closed */ } };
  const tab = await activeWebTab(windowId);
  if (!tab?.id) {
    send({ type: 'AUTOFILL_FIELDS', error: 'wrong-tab' });
    return;
  }
  await showPageScanEffect(tab.id);
  let documentId: string | undefined;
  try {
    const injected = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['autofill-content.js'] });
    documentId = injected[0]?.documentId;
  } catch {
    send({ type: 'AUTOFILL_FIELDS', error: tab.url!.startsWith('file://') ? 'file-access' : 'permission-needed' });
    return;
  }
  try {
    const observed = await chrome.tabs.sendMessage(
      tab.id, { type: 'AF_OBSERVE', observationId: crypto.randomUUID() }, { documentId },
    ) as { ok: boolean; reason?: string; controls?: AutofillControl[] };
    if (!observed?.ok || !observed.controls?.length) {
      send({ type: 'AUTOFILL_FIELDS', error: observed?.reason === 'no-fields' ? 'no-fields' : 'observation-failed' });
      return;
    }
    send({ type: 'AUTOFILL_FIELDS', controls: observed.controls });
  } catch {
    send({ type: 'AUTOFILL_FIELDS', error: 'observation-failed' });
  }
}

// autofill-protocol exports REF_FOR_KIND (kind -> ref); the vault needs ref -> kind.
const _INVERSE = Object.fromEntries(Object.entries(REF_FOR_KIND).map(([k, v]) => [v, k])) as Record<ValueRef, FieldKind>;
function REF_FOR_KIND_INVERSE(ref: ValueRef): FieldKind { return _INVERSE[ref]; }

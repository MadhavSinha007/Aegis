// Background-side orchestrator for the protocol-3 multi-field autofill flow. Kept separate
// from background.ts's single shipping-address state machine; rides the same authenticated
// popup port. The only network call is the one POST to /autofill with buildAutofillPayload's
// ids/enums/opaque-refs body -- no page text, no screenshot, no value.
import { buildAutofillPayload, parseAutofillPlan, REF_FOR_KIND, type AutofillControl, type FieldKind, type ValueRef } from './autofill-protocol';
import { AutofillVault } from './autofill-vault';
import { readCapped } from './planner-io';
import { ORIGIN } from './config';
import { showPageScanEffect } from './page-scan-effect';
import { assertActionPlan, ContractViolation, type ActionPlan, type SanitizedContext } from './contract';
import { scanInstructionText } from './analyzer-io';

const PLAN_BODY_LIMIT = 16_384;
export const RESTRICTED = /^(chrome|edge|about|moz-extension|chrome-extension|devtools|view-source):/i;
type Reason = 'success' | 'no-fields' | 'nothing-to-fill' | 'wrong-tab' | 'permission-needed'
  | 'file-access' | 'observation-failed' | 'capture-failed' | 'vision-failed' | 'stale'
  | 'planner-rejected' | 'timeout' | 'cancelled' | 'navigated';
class RunError extends Error { constructor(public reason: Reason) { super(reason); } }
function fail(r: Reason): never { throw new RunError(r); }

/** Which tab a run is bound to, and HOW that tab came to be the target. Phase 1 only ever
 *  sets kind:'user-active' (the tab the user had focused when they sent the instruction).
 *  kind:'agent-opened' is reserved for Phase 2 (model-initiated navigation) -- carrying the
 *  field now means the scope-binding / reference-integrity checks never need re-touching to
 *  tell the two apart later. */
export type TabScope = { kind: 'user-active' | 'agent-opened'; openedByInstructionId?: string };

type Run = {
  port: chrome.runtime.Port; abort: AbortController; timer: ReturnType<typeof setTimeout>;
  stage: 'observe' | 'vision' | 'plan';
  tabId?: number; documentId?: string; href?: string;
  observationId: string; taskId: string;
  vault: AutofillVault; availableKinds: FieldKind[];
  sentControls: AutofillControl[];
  pageKind: 'checkout' | 'signup' | 'form' | 'unknown';
  /** Chat directive from the side panel, PII-scanned server-side before it reaches the model.
   *  undefined for the popup Autofill tab (no instruction). */
  instruction?: string;
  tabScope: TabScope;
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
                                    entries: Array<[ValueRef, string]>,
                                    opts: { instruction?: string; tabScope?: TabScope; targetTabId?: number } = {}) {
  if (active) finishAutofill(active, 'cancelled');
  const vault = new AutofillVault(entries);
  const run: Run = {
    port, abort: new AbortController(), stage: 'observe',
    observationId: crypto.randomUUID(), taskId: crypto.randomUUID(),
    vault, availableKinds: [], sentControls: [], pageKind: 'unknown',
    instruction: opts.instruction,
    tabScope: opts.tabScope ?? { kind: 'user-active' },
    timer: setTimeout(() => finishAutofill(run, 'timeout'), 30_000),
  };
  active = run;
  run.availableKinds = vault.availableKinds(r => REF_FOR_KIND_INVERSE(r as ValueRef)) as FieldKind[];
  try {
    if (!run.availableKinds.length) fail('nothing-to-fill');
    // Side panel: the caller captured the ACTIVE TAB at send-time and passes its id -- the
    // side panel's own page is a chrome-extension:// tab, so re-querying the active tab here
    // would target the panel, not the page. Popup Autofill tab: no targetTabId, falls back
    // to the active web tab in the window.
    let tab: chrome.tabs.Tab | undefined;
    if (opts.targetTabId !== undefined) {
      tab = await chrome.tabs.get(opts.targetTabId).catch(() => undefined);
      if (!tab?.id || !tab.url || RESTRICTED.test(tab.url)) fail('wrong-tab');
    } else {
      tab = await activeWebTab(windowId);
    }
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

    // Best-effort: a screenshot is useful for the popup's local OCR vision gate, but the
    // /plan-context path (vlm mode) sends NO image at all (Schema A is structure-only), and
    // its own vision gate falls back to a text-only analyzer probe. A capture failure must
    // not block the run -- only the deterministic /autofill path actually needs the frame,
    // and it degrades to skipping the local OCR pass, not failing closed.
    const screenshot = await chrome.tabs
      .captureVisibleTab(tab!.windowId, { format: 'png' })
      .catch(() => null);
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

/** Best-effort planner-mode probe (same contract as background.ts). 'vlm' => use the
 *  Schema A -> Qwen -> Schema B loop; anything else => the deterministic /autofill path. */
async function plannerModeOf(run: Run): Promise<'vlm' | 'deterministic' | 'other'> {
  try {
    const res = await fetch(`${ORIGIN}/health`, {
      signal: run.abort.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    });
    if (!res.ok) return 'other';
    const mode = (await res.json())?.plannerMode;
    return mode === 'vlm' ? 'vlm' : mode === 'deterministic' ? 'deterministic' : 'other';
  } catch {
    return 'other';
  }
}

/** The Schema A -> /plan-context -> Schema B -> local-validator loop. Returns the list of
 *  {target, valueRef} the model proposed; every one is a ref the current observation issued
 *  (the server cross-checks, and assertActionPlan checks the shape / no literal values). The
 *  content script's AF_FILL then runs all six validator checks against the live DOM.
 *
 *  No screenshot is sent: the Schema A context (per-field kind / sensitivity / has_local_value)
 *  is all the model needs to decide which fields to fill, and the autofill flow's captured
 *  frame is unredacted -- redacting it is out of scope for this contact-form loop. */
async function planViaContext(run: Run): Promise<Array<{ target: string; valueRef: string }>> {
  const built = await afSend<{ ok: boolean; context?: SanitizedContext; reasoning?: unknown }>(run, {
    type: 'AF_SCHEMA_A', observationId: run.observationId, availableKinds: run.availableKinds,
  });
  if (!built?.ok || !built.context) fail('observation-failed');

  // The chat instruction is scanned for PII / secret shapes by the SAME device-local analyzer
  // the pipeline uses, BEFORE it leaves the device. If it carries a value the user typed
  // ("my Aadhaar is ...") -- or the analyzer is unavailable -- it is dropped, and the plan
  // proceeds on the sanitized Schema A context alone. It never becomes a text path to Qwen.
  let instruction: string | undefined;
  if (run.instruction) {
    const verdict = await scanInstructionText(run.instruction, run.abort.signal).catch(() => 'unavailable' as const);
    live(run);
    instruction = verdict === 'clean' ? run.instruction : undefined;
    post(run, { type: 'AUTOFILL_INSTRUCTION_SCAN', verdict });
  }
  post(run, { type: 'AUTOFILL_SCHEMA_A', context: built.context, reasoning: built.reasoning, instruction });

  const body: Record<string, unknown> = { ...built.context };
  if (instruction) body.instruction = instruction;
  const response = await fetch(`${ORIGIN}/plan-context`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: run.abort.signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
  live(run);
  if (!response.ok) fail('planner-rejected');
  const text = await readCapped(response, PLAN_BODY_LIMIT).catch(() => fail('planner-rejected'));
  live(run);

  let plan: ActionPlan;
  try {
    const parsed = JSON.parse(text);
    assertActionPlan(parsed); // Schema B: shape + NO literal value in any value_ref
    plan = parsed as ActionPlan;
  } catch (e) {
    if (e instanceof ContractViolation || e instanceof SyntaxError) fail('planner-rejected');
    throw e;
  }
  // Surface the model's raw proposal for the side panel's transparency card (opaque refs +
  // handles only -- assertActionPlan already guaranteed no literal value is present).
  post(run, { type: 'AUTOFILL_PLAN_B', actions: plan.actions });

  const issued = new Set(run.sentControls.map(c => c.target));
  const contextRefs = new Set(built.context.fields.map(f => f.ref));
  // The model's `value_ref` is its stated INTENT (which kind's value it thinks belongs in
  // this field) -- the on-device validator's kind-match check compares that to the field's
  // real kind and refuses a mismatch. But the exact token the model emits varies with the
  // vocabulary it saw ("FIRST_NAME_1", "GIVEN_NAME_1", "FIRSTNAME"). Resolve any token to a
  // canonical FieldKind by keyword, then to the one ValueRef for that kind, so a correct
  // intent is never dropped on a spelling quirk while a genuine wrong-kind intent still maps
  // to the wrong handle and gets refused downstream.
  const kindFromToken = (vr: string): FieldKind | null => {
    const t = vr.replace(/[-_\s]|(_?1$)|1$/g, '').toUpperCase();
    if (/GIVEN|FIRSTNAME|FORENAME/.test(t)) return 'given-name';
    if (/FAMILY|LASTNAME|SURNAME/.test(t)) return 'family-name';
    if (/FULLNAME|^NAME$/.test(t)) return 'name';
    if (t === 'EMAIL' || t === 'EMAILADDRESS') return 'email';
    if (/TEL|PHONE|MOBILE/.test(t)) return 'tel';
    if (/STREET|ADDRESSLINE1|^ADDRESS1?$/.test(t)) return 'address-line1';
    if (/ADDRESSLINE2|APARTMENT|SUITE|UNIT/.test(t)) return 'address-line2';
    if (/CITY|TOWN|ADDRESSLEVEL2/.test(t)) return 'address-level2';
    if (/STATE|REGION|PROVINCE|ADDRESSLEVEL1/.test(t)) return 'address-level1';
    if (/POSTAL|POSTCODE|^ZIP|PIN(CODE)?$/.test(t)) return 'postal-code';
    if (/COUNTRY/.test(t)) return 'country-name';
    if (/ORG|COMPANY|EMPLOYER/.test(t)) return 'organization';
    return null;
  };
  const normRef = (vr: string): string => {
    if ((Object.values(REF_FOR_KIND) as string[]).includes(vr)) return vr;
    const k = kindFromToken(vr);
    return k ? REF_FOR_KIND[k] : vr;
  };
  const out: Array<{ target: string; valueRef: string }> = [];
  for (const a of plan.actions) {
    if (a.type !== 'fill' || !a.value_ref) continue;
    // The ref must be one THIS observation issued AND one that survived disclosure into the
    // context we sent. A ref outside either set is a hallucination -> drop it (the content
    // validator would refuse it anyway; dropping here keeps the fill list honest).
    if (!issued.has(a.ref) || !contextRefs.has(a.ref)) continue;
    out.push({ target: a.ref, valueRef: normRef(a.value_ref) });
  }
  return out;
}

export async function autofillVision(run: Run | undefined, msg: { taskId: string; ok: boolean; textPixels?: number }) {
  if (!run || active !== run || run.stage !== 'vision' || msg.taskId !== run.taskId) return;
  const textPixels = Number.isFinite(msg.textPixels) ? (msg.textPixels as number) : 0;
  try {
    if (!msg.ok) fail('vision-failed');
    run.stage = 'plan';
    const fresh = await afSend<{ ok: boolean; origin?: string }>(run, { type: 'AF_CHECK', observationId: run.observationId });
    if (!fresh?.ok) fail('stale');

    const mode = await plannerModeOf(run);
    live(run);

    let fills: Array<{ target: string; valueRef: string; value: string }>;
    let plannedCount: number;

    if (mode === 'vlm') {
      // Schema A -> Qwen -> Schema B -> (content) local validator.
      const proposed = await planViaContext(run);
      if (!proposed.length) { finishAutofill(run, 'success', 0, 0); return; }
      fills = [];
      const knownRefs = new Set<string>(Object.values(REF_FOR_KIND));
      for (const p of proposed) {
        if (!knownRefs.has(p.valueRef)) continue;             // model named a handle we don't issue
        try { fills.push({ target: p.target, valueRef: p.valueRef, value: run.vault.resolve(p.valueRef as ValueRef) }); }
        catch { /* a ref we hold no value for -- skip; not a hard failure */ }
      }
      plannedCount = proposed.length;
    } else {
      // Deterministic protocol-3 path (unchanged).
      const payload = buildAutofillPayload({
        taskId: run.taskId, observationId: run.observationId, pageKind: run.pageKind,
        controls: run.sentControls, availableKinds: run.availableKinds, textPixels,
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

      fills = [];
      for (const a of actions) {
        try { fills.push({ target: a.target, valueRef: a.valueRef, value: run.vault.resolve(a.valueRef) }); }
        catch { fail('planner-rejected'); }
      }
      plannedCount = actions.length;
    }

    if (!fills.length) { finishAutofill(run, 'success', 0, plannedCount); return; }

    const fresh2 = await afSend<{ ok: boolean }>(run, { type: 'AF_CHECK', observationId: run.observationId });
    if (!fresh2?.ok) fail('stale');

    // The content script runs the local validator (all 6 checks) over these before any DOM
    // write and reports back which it refused and why.
    const result = await afSend<{ ok: boolean; filled?: number; refusals?: Array<{ check: string; ref: string; reason: string; needsConfirmation?: boolean }> }>(run, {
      type: 'AF_FILL', observationId: run.observationId, scanId: run.observationId, fills,
    });
    if (!result?.ok) fail('stale');
    if (result.refusals?.length) post(run, { type: 'AUTOFILL_REFUSALS', refusals: result.refusals });
    finishAutofill(run, 'success', result.filled ?? 0, plannedCount);
  } catch (e) {
    finishAutofill(run, e instanceof RunError ? e.reason : 'stale');
  }
}

export const getActiveAutofill = () => active;

/** Lightweight discovery only: inject the content script, read which personal-data fields the
 *  active tab's form has, and report them so the popup can show just those rows. No screenshot,
 *  no vault, no planner call, no run state. */
export async function activeWebTab(windowId: number | undefined): Promise<chrome.tabs.Tab | undefined> {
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

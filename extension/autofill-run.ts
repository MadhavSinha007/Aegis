// Background-side orchestrator for the protocol-3 multi-field autofill flow. Kept separate
// from background.ts's single shipping-address state machine; rides the same authenticated
// popup port. The only network call is the one POST to /autofill with buildAutofillPayload's
// ids/enums/opaque-refs body -- no page text, no screenshot, no value.
import { buildAutofillPayload, parseAutofillPlan, REF_FOR_KIND, KIND_LABEL, type AutofillControl, type FieldKind, type ValueRef } from './autofill-protocol';
import { AutofillVault } from './autofill-vault';
import { readCapped } from './planner-io';
import { ORIGIN } from './config';
import { showPageScanEffect } from './page-scan-effect';
import { assertActionPlan, ContractViolation, type ActionPlan, type SanitizedContext } from './contract';
import { scanInstructionText } from './analyzer-io';
import { loadOrgPolicy, type OrgPolicy } from './org-policy';
import type { ChatIntent } from './chat-intent';

const PLAN_BODY_LIMIT = 16_384;
export const RESTRICTED = /^(chrome|edge|about|moz-extension|chrome-extension|devtools|view-source):/i;
type Reason = 'success' | 'no-fields' | 'nothing-to-fill' | 'wrong-tab' | 'permission-needed'
  | 'file-access' | 'observation-failed' | 'origin-changed' | 'capture-failed' | 'vision-failed' | 'stale'
  | 'planner-rejected' | 'timeout' | 'cancelled' | 'navigated' | 'inspected' | 'clickable-only';
class RunError extends Error { constructor(public reason: Reason, public detail?: string) { super(reason); } }
function fail(r: Reason, detail?: string): never { throw new RunError(r, detail); }

/** Human label for ANY kind string -- the closed FieldKind set (via autofill-protocol's
 *  KIND_LABEL) first, then a generic title-case fallback. The fallback is what makes this
 *  work for kinds the fillable taxonomy doesn't know at all (password, username -- from the
 *  broader field-signals.ts cascade) and for any future org-defined category: it never
 *  switches on a hardcoded name list, so an unrecognised string still reads as a real label
 *  instead of a raw enum-looking token. */
const labelForKind = (kind: string): string =>
  (KIND_LABEL as Record<string, string>)[kind] ?? kind.replace(/[-_]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());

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
  vault: AutofillVault; availableKinds: Array<FieldKind | 'password' | 'username'>;
  sentControls: AutofillControl[];
  pageKind: 'checkout' | 'signup' | 'form' | 'unknown';
  /** Human-readable note on kinds detected on the page with no saved value, set once at scan
   *  time -- surfaced alongside a partial-fill success so the user sees what was skipped and
   *  why, not just a bare "filled N field(s)". Empty string when nothing was skipped. */
  skippedNote: string;
  /** Chat directive from the side panel, PII-scanned server-side before it reaches the model.
   *  undefined for the popup Autofill tab (no instruction). */
  instruction?: string;
  intent: 'act' | 'inspect';
  orgPolicy: OrgPolicy;
  exclusions?: { embeddedImagesRemoved: number; categories: Array<{ category: string; policy: 'remove'; severity: string }> };
  tabScope: TabScope;
};
let active: Run | undefined;
/** Whether any autofill run (popup/chat/standalone) currently owns the content-script
 *  observation channel -- checked by extension/mcp-bridge.ts before starting an MCP-driven
 *  scan/fill, so an MCP-connected agent is refused the same "one operation at a time" way any
 *  other overlapping caller already is, never given priority over a human-driven run. */
export function isAutofillBusy(): boolean { return active !== undefined; }

const post = (run: Run, m: unknown) => { try { run.port.postMessage(m); } catch { /* closed */ } };
const live = (run: Run) => { if (active !== run || run.abort.signal.aborted) fail('cancelled'); };

// A caller (background.ts's compound "navigate + login, THEN <continuation>" flow) can watch
// for the NEXT run's outcome without racing a port.onMessage listener -- that only fires for
// messages FROM the other end of the port, never for finishAutofill's own outgoing post() to
// it. One-shot by design: sets itself back to undefined before invoking, so a callback can
// never fire twice or leak into an unrelated later run.
let onNextFinish: ((reason: Reason, filled: number, filledValueRefs: string[]) => void) | undefined;
export function watchNextAutofillFinish(cb: (reason: Reason, filled: number, filledValueRefs: string[]) => void): void {
  onNextFinish = cb;
}

export function finishAutofill(run: Run | undefined, reason: Reason, filled = 0, planned = 0,
                               detail?: string, filledValueRefs: string[] = []) {
  if (!run || active !== run) return;
  active = undefined;
  clearTimeout(run.timer);
  run.abort.abort();
  run.vault.clear();
  if (run.tabId !== undefined && run.documentId) {
    void chrome.tabs.sendMessage(run.tabId, { type: 'AF_CANCEL', observationId: run.observationId },
      { documentId: run.documentId }).catch(() => {});
  }
  const cb = onNextFinish; onNextFinish = undefined;
  // `detail` is diagnostic only (the real thrown error, when known) -- never a value, never
  // anything the validator/vault touched, safe to surface verbatim in the UI/console.
  post(run, { type: 'AUTOFILL_RESULT', reason, filled, planned, detail, filledValueRefs });
  cb?.(reason, filled, filledValueRefs);
}

async function afSend<T>(run: Run, message: unknown): Promise<T> {
  live(run);
  const r = await chrome.tabs.sendMessage(run.tabId!, message, { documentId: run.documentId });
  live(run);
  return r as T;
}

export async function startAutofill(port: chrome.runtime.Port, windowId: number | undefined,
                                    entries: Array<[ValueRef, string]>,
                                    opts: { instruction?: string; tabScope?: TabScope; targetTabId?: number; intent?: ChatIntent } = {}) {
  if (active) finishAutofill(active, 'cancelled');
  const vault = new AutofillVault(entries);
  const orgPolicy = await loadOrgPolicy();
  const run: Run = {
    port, abort: new AbortController(), stage: 'observe',
    observationId: crypto.randomUUID(), taskId: crypto.randomUUID(),
    vault, availableKinds: [], sentControls: [], pageKind: 'unknown', skippedNote: '',
    instruction: opts.instruction,
    intent: opts.intent === 'inspect' ? 'inspect' : 'act',
    orgPolicy,
    tabScope: opts.tabScope ?? { kind: 'user-active' },
    timer: setTimeout(() => finishAutofill(run, 'timeout'), 30_000),
  };
  active = run;
  run.availableKinds = vault.availableKinds(r => REF_FOR_KIND_INVERSE(r as ValueRef)) as Array<FieldKind | 'password' | 'username'>;
  try {
    // No early "you have no saved values at all" exit here: even with zero entries, the page
    // still gets scanned so a genuine fill request can report SPECIFICALLY which field kinds
    // it found and has no value for (see the 'nothing-to-fill' check below), rather than a
    // blanket refusal before ever looking at the page.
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
    // Captured HERE, immediately, rather than after the DOM scan / Schema A build below: those
    // steps take real time (several async round-trips), during which something else can become
    // the active tab in this window -- captureVisibleTab(windowId, ...) captures WHATEVER tab
    // is active in that window, not this one specifically, and silently returns nothing useful
    // (or refuses on a since-changed permission check) for the wrong tab. Capturing right after
    // resolving the tab, before anything else runs, minimizes that window to effectively zero.
    let screenshot: string | null = null;
    for (let attempt = 0; attempt < 4 && !screenshot; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 350 * attempt));
      screenshot = await chrome.tabs.captureVisibleTab(tab!.windowId, { format: 'png' }).catch(() => null);
    }
    const injected = await chrome.scripting
      .executeScript({ target: { tabId }, files: ['autofill-content.js'] })
      .catch((e: unknown) => fail(
        tabUrl.startsWith('file://') ? 'file-access' : 'permission-needed',
        e instanceof Error ? `chrome.scripting.executeScript: ${e.message}` : undefined,
      ));
    live(run);
    run.documentId = injected[0]?.documentId;
    if (!run.documentId) fail('observation-failed', 'executeScript resolved without a documentId');

    const observed = await afSend<{ ok: boolean; reason?: string; detail?: string; origin?: string; pageKind?: string; controls?: AutofillControl[]; unfillableEmptyKinds?: string[]; clickables?: Array<{ target: string; isSubmit: boolean; label: string }> }>(
      run, { type: 'AF_OBSERVE', observationId: run.observationId, orgPolicy: run.orgPolicy, intent: run.intent });
    if (!observed?.ok) {
      fail(observed?.reason === 'no-fields' ? 'no-fields' : 'observation-failed',
        observed?.reason ? `content script reported '${observed.reason}'${observed.detail ? `: ${observed.detail}` : ''}` : undefined);
    }
    const controls = observed.controls ?? [];
    run.exclusions = (observed as typeof observed & { exclusions?: Run['exclusions'] }).exclusions;
    // Kinds the broader cascade recognised (password/username/etc, or an org-defined
    // category) on an EMPTY control the fillable taxonomy itself rejects -- reporting only.
    const detectedOnly = observed.unfillableEmptyKinds ?? [];
    const clickableLabels = [...new Set(
      (observed.clickables ?? []).map(c => c.label.trim()).filter(Boolean),
    )].slice(0, 10);
    if (!controls.length && !detectedOnly.length &&
        !(run.intent === 'inspect' && (run.exclusions?.embeddedImagesRemoved ?? 0) > 0)) {
      // A page can have NO fillable form field and STILL have real, actionable targets -- a
      // nav-bar "Login"/"Sign up" link with no form on the page at all (ilovepdf.com's
      // homepage is exactly this shape). Reporting a blanket "no actionable fields" here was
      // wrong: discoverClickables() already found these, this was purely a reporting gap.
      // Naming them lets the user (or a follow-up "click login" instruction, which the
      // browser-agent chat path already executes) act on what is actually visible.
      if (clickableLabels.length) {
        fail('clickable-only', `No fillable form fields, but found: ${clickableLabels.join(', ')} — say which one to click (e.g. "click ${clickableLabels[0]}").`);
      }
      fail('no-fields');
    }
    // Distinct from a genuine injection/read failure: the tab navigated (e.g. an SSO redirect
    // landing on a different subdomain) between when the run started and when the content
    // script actually observed the DOM. Reported honestly rather than folded into the same
    // generic "page could not be read" text, which was misleading for exactly this case.
    if (observed.origin !== new URL(tabUrl).origin) fail('origin-changed');

    // Send only controls we actually have a value for -- tighter than describing the whole form.
    const usable = run.intent === 'inspect' ? controls : controls.filter(c => run.availableKinds.includes(c.fieldKind));
    const usableEmpty = usable.filter(c => c.state === 'empty');
    // Every kind detected on the page (fillable-taxonomy or cascade-only) that is EMPTY and
    // has no saved value -- named generically (autofill-protocol's KIND_LABEL, else a
    // title-cased fallback) so an org-defined category still reads as a real label. Reused
    // for BOTH the "nothing to fill" refusal and, on a partial fill, the "skipped" note.
    const missingFillable = [...new Set(
      controls.filter(c => c.state === 'empty' && !run.availableKinds.includes(c.fieldKind)).map(c => c.fieldKind),
    )];
    const missingLabels = [...new Set([...missingFillable.map(labelForKind), ...detectedOnly.map(labelForKind)])];
    if (run.intent !== 'inspect' && !usableEmpty.length) {
      fail('nothing-to-fill', missingLabels.length
        ? `No saved values match this page's fields: ${missingLabels.join(', ')}.`
        : undefined);
    }
    run.sentControls = usable;
    run.skippedNote = missingLabels.length ? `Skipped (no saved value): ${missingLabels.join(', ')}.` : '';
    run.pageKind = (['checkout', 'signup', 'form', 'unknown'] as const).includes(observed.pageKind as never)
      ? observed.pageKind as 'checkout' | 'signup' | 'form' | 'unknown' : 'unknown';

    live(run);
    run.stage = 'vision';
    post(run, {
      type: 'AUTOFILL_CAPTURE', taskId: run.taskId, screenshot,
      controls: usable, pageKind: run.pageKind,
      // Local-display-only, for the "Privacy proof" report header -- never sent to a planner
      // (Schema A deliberately excludes URL/title). tab.title/tab.url are already read locally
      // by this same start() call, just not previously forwarded anywhere.
      pageTitle: tab?.title ?? '', pageUrl: tab?.url ?? '',
    });
  } catch (e) {
    finishAutofill(run, e instanceof RunError ? e.reason : 'observation-failed', 0, 0,
      e instanceof RunError ? e.detail : (e instanceof Error ? e.message : undefined));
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
  const built = await afSend<{ ok: boolean; context?: SanitizedContext; reasoning?: unknown; fieldBoxes?: FieldBox[] }>(run, {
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
  post(run, { type: 'AUTOFILL_SCHEMA_A', context: built.context, reasoning: built.reasoning, instruction, fieldBoxes: built.fieldBoxes });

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
    if (/COORD|LATITUDE|LONGITUDE|LATLONG|GPS/.test(t)) return 'coordinate';
    if (/ORGDEFINED/.test(t)) return 'org-defined';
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

/** One-time recovery for a stale-observation failure. The content script's freshness check
 *  bumps its `version` counter on ANY DOM mutation anywhere on the page (a whole-document
 *  MutationObserver) -- deliberately broad, since it exists to catch a page swapping a field's
 *  meaning out from under the extension between "scan" and "fill". On a real, "living" page
 *  (session-timer JS, CSRF token refresh, telemetry) that same broad trigger fires on totally
 *  benign background chatter too, during the several-second gap the vision gate takes. A
 *  genuine attacker still cannot win two consecutive freshness windows in a row, so re-observing
 *  the CURRENT page state and retrying once keeps the anti-tampering guarantee while tolerating
 *  one round of incidental noise. Refs are freshly randomised every AF_OBSERVE call (never
 *  reused across scans), so this must recompute `sentControls`/`pageKind` from the NEW
 *  observation -- the caller's next attempt must not reuse anything issued before this call. */
async function reobserve(run: Run): Promise<boolean> {
  const observed = await afSend<{ ok: boolean; controls?: AutofillControl[]; pageKind?: string }>(
    run, { type: 'AF_OBSERVE', observationId: run.observationId, orgPolicy: run.orgPolicy, intent: run.intent },
  ).catch(() => null);
  if (!observed?.ok) return false;
  const controls = observed.controls ?? [];
  const usable = run.intent === 'inspect' ? controls : controls.filter(c => run.availableKinds.includes(c.fieldKind));
  if (run.intent !== 'inspect' && !usable.some(c => c.state === 'empty')) return false;
  run.sentControls = usable;
  run.pageKind = (['checkout', 'signup', 'form', 'unknown'] as const).includes(observed.pageKind as never)
    ? observed.pageKind as Run['pageKind'] : 'unknown';
  return true;
}

/** Local-display-only positions for the "Privacy proof" report overlay (never part of
 *  SanitizedContext) -- see autofill-content.ts's AF_SCHEMA_A handler. */
export type FieldBox = { ref: string; kind: string; sensitivity: string;
  box: { xPct: number; yPct: number; wPct: number; hPct: number } };

async function runPlanAndFill(run: Run, textPixels: number): Promise<void> {
  const fresh = await afSend<{ ok: boolean; origin?: string }>(run, { type: 'AF_CHECK', observationId: run.observationId });
  if (!fresh?.ok) fail('stale');

  if (run.intent === 'inspect') {
      const built = await afSend<{ ok: boolean; context?: SanitizedContext; reasoning?: unknown; exclusions?: Run['exclusions']; fieldBoxes?: FieldBox[] }>(run, {
        type: 'AF_SCHEMA_A', observationId: run.observationId, availableKinds: run.availableKinds,
      });
      if (!built?.ok || !built.context) fail('observation-failed');
      post(run, { type: 'AUTOFILL_SCHEMA_A', context: built.context, reasoning: built.reasoning, exclusions: built.exclusions, fieldBoxes: built.fieldBoxes });
      const kinds = [...new Set(built.context.fields.map(field => field.kind))];
      const removed = built.exclusions?.embeddedImagesRemoved ?? 0;
      finishAutofill(run, 'inspected', 0, 0,
        `Found ${built.context.fields.length} field(s)${kinds.length ? `: ${kinds.join(', ')}` : ''}. Removed ${removed} embedded image(s) from model context.`);
      return;
    }

    const mode = await plannerModeOf(run);
    live(run);

    let fills: Array<{ target: string; valueRef: string; value: string }>;
    let plannedCount: number;

    if (mode === 'vlm') {
      // Schema A -> Qwen -> Schema B -> (content) local validator.
      const proposed = await planViaContext(run);
      if (!proposed.length) { finishAutofill(run, 'success', 0, 0, run.skippedNote || undefined); return; }
      fills = [];
      // REF_FOR_KIND (the narrow personal-data taxonomy) plus the two login-credential
      // handles -- not in that map (keyed by the FieldKind enum, which deliberately excludes
      // password/username), but valid, resolvable refs the vault and the validator both
      // recognise (see EXTRA_REF_KIND in autofill-content.ts and REF_FOR_KIND_INVERSE above).
      const knownRefs = new Set<string>([...Object.values(REF_FOR_KIND), 'USERNAME_1', 'PASSWORD_1']);
      for (const p of proposed) {
        if (!knownRefs.has(p.valueRef)) continue;             // model named a handle we don't issue
        try { fills.push({ target: p.target, valueRef: p.valueRef, value: run.vault.resolve(p.valueRef as ValueRef) }); }
        catch { /* a ref we hold no value for -- skip; not a hard failure */ }
      }
      plannedCount = proposed.length;
    } else {
      // Deterministic protocol-3 path (unchanged) -- its own JSON schema/validator never
      // learned the two login-credential kinds (that protocol predates the login flow, and
      // reference-resolved login only ever runs through the vlm/Schema-A-B branch above), so
      // they are excluded here rather than widening a second, unrelated contract for a branch
      // this demo never actually takes (PLANNER_MODE=vlm).
      const deterministicKinds = run.availableKinds.filter(
        (k): k is FieldKind => k !== 'password' && k !== 'username',
      );
      const deterministicControls = run.sentControls.filter(
        c => c.fieldKind !== 'password' && c.fieldKind !== 'username',
      ) as Array<AutofillControl & { fieldKind: FieldKind }>;
      const payload = buildAutofillPayload({
        taskId: run.taskId, observationId: run.observationId, pageKind: run.pageKind,
        controls: deterministicControls, availableKinds: deterministicKinds, textPixels,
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
        actions = parseAutofillPlan(JSON.parse(text), deterministicControls, deterministicKinds);
      } catch { return fail('planner-rejected'); }
      if (!actions.length) { finishAutofill(run, 'success', 0, 0, run.skippedNote || undefined); return; }

      fills = [];
      for (const a of actions) {
        try { fills.push({ target: a.target, valueRef: a.valueRef, value: run.vault.resolve(a.valueRef) }); }
        catch { fail('planner-rejected'); }
      }
      plannedCount = actions.length;
    }

    if (!fills.length) { finishAutofill(run, 'success', 0, plannedCount, run.skippedNote || undefined); return; }

    const fresh2 = await afSend<{ ok: boolean }>(run, { type: 'AF_CHECK', observationId: run.observationId });
    if (!fresh2?.ok) fail('stale');

    // The content script runs the local validator (all 6 checks) over these before any DOM
    // write and reports back which it refused and why.
    const result = await afSend<{ ok: boolean; filled?: number; filledValueRefs?: string[]; refusals?: Array<{ check: string; ref: string; reason: string; needsConfirmation?: boolean }> }>(run, {
      type: 'AF_FILL', observationId: run.observationId, scanId: run.observationId, fills,
    });
    if (!result?.ok) fail('stale');
    if (result.refusals?.length) post(run, { type: 'AUTOFILL_REFUSALS', refusals: result.refusals });
    finishAutofill(run, 'success', result.filled ?? 0, plannedCount, run.skippedNote || undefined,
      result.filledValueRefs ?? []);
}

export async function autofillVision(run: Run | undefined, msg: { taskId: string; ok: boolean; textPixels?: number }) {
  if (!run || active !== run || run.stage !== 'vision' || msg.taskId !== run.taskId) return;
  const textPixels = Number.isFinite(msg.textPixels) ? (msg.textPixels as number) : 0;
  try {
    if (!msg.ok) fail('vision-failed');
    run.stage = 'plan';
    try {
      await runPlanAndFill(run, textPixels);
    } catch (e) {
      if (!(e instanceof RunError) || e.reason !== 'stale' || !(await reobserve(run).catch(() => false))) throw e;
      await runPlanAndFill(run, textPixels); // one retry against the freshly re-observed page
    }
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

// autofill-protocol exports REF_FOR_KIND (kind -> ref); the vault needs ref -> kind. Extended
// with the two login-credential refs -- these aren't in REF_FOR_KIND (keyed by the narrow
// FieldKind, which deliberately excludes password/username) but ARE valid ValueRefs a "Your
// details" entry can use, resolving to the same 'password'/'username' kind discover() now
// assigns those fields (see autofill-content.ts).
const _INVERSE: Record<string, FieldKind | 'password' | 'username'> = {
  ...Object.fromEntries(Object.entries(REF_FOR_KIND).map(([k, v]) => [v, k])),
  USERNAME_1: 'username', PASSWORD_1: 'password',
};
export function REF_FOR_KIND_INVERSE(ref: ValueRef): FieldKind | 'password' | 'username' { return _INVERSE[ref]; }

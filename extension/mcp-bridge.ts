// Bridge for an MCP-connected external agent (e.g. Claude), reached via web/mcp-relay.html --
// an ordinary localhost tab connecting the SAME way the standalone chat page already does
// (chrome.runtime.connect, externally_connectable; see background.ts's onConnectExternal
// listener). An MCP server is an OS process outside the browser and cannot call
// chrome.runtime.connect itself, so the relay page is the bridge: server/mcp_bridge.py queues
// one job at a time, the relay page long-polls for it, forwards it here over the port, and
// posts the result back to the server, which is what server/mcp_server.py's tools actually see.
//
// This file is a new CALLER of the existing pipeline, nothing else: scanning goes through the
// exact same AF_OBSERVE/AF_SCHEMA_A content-script messages startAutofill() already uses,
// validation goes through the exact same AF_VALIDATE (which calls validateActionPlan(),
// unchanged) that AF_FILL/AF_CLICK already use, and execution reuses AF_FILL directly plus
// agent-actions.ts's runAgentPlan() UNCHANGED for click/submit/navigate -- including its
// confirmation gates. An MCP caller gets zero special trust: it only ever sees Schema A
// (enum-only), proposes/executes via opaque refs and value_ref handles exactly like Qwen does,
// and a CRITICAL-tier or submit action still needs a human to click "Allow" -- here, the human
// at the relay page, via the same confirm-then-retry two-phase pattern agent-actions.ts already
// implements for chat.
import { RESTRICTED, REF_FOR_KIND_INVERSE, isAutofillBusy } from './autofill-run';
import { isBrowserChatBusy } from './browser-agent';
import { runAgentPlan, type AgentPlanStep, type AgentStepResult } from './agent-actions';
import { AutofillVault } from './autofill-vault';
import { extensionProfileEntries } from './profile-store';
import type { ValueRef } from './autofill-protocol';
import type { Refusal } from './local-validator';

type McpAction = { type: 'fill' | 'click' | 'submit' | 'navigate'; ref: string; value_ref: string | null; rationale: string; url?: string | null };

// One MCP session at a time, matching the single-operator-single-task discipline every other
// surface in this extension already follows (autofill-run.ts's `active`, browser-agent.ts's
// activeBrowserRun). `sessionId` is this session's TabScope.openedByInstructionId -- the "which
// agent, which run" tag requirement 3 asks for; it never changes which tab an action may target
// beyond the SAME tab this session's scan_page pinned, re-checked on every subsequent call.
type McpSession = {
  sessionId: string; tabId: number; documentId?: string;
  observationId: string; scanId: string;
  vault: AutofillVault;
};
let session: McpSession | undefined;

function usable(t?: chrome.tabs.Tab): boolean {
  return !!t?.id && !!t.url && /^(https?|file):\/\//.test(t.url) && !RESTRICTED.test(t.url);
}
async function resolveActiveTab(): Promise<chrome.tabs.Tab> {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (usable(tab)) return tab!;
  const [any] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (usable(any)) return any!;
  throw new Error('No usable active tab. Focus a real http(s) tab and try again.');
}
async function afSendToTab<T>(tabId: number, documentId: string | undefined, message: unknown): Promise<T> {
  return chrome.tabs.sendMessage(tabId, message, { documentId }) as Promise<T>;
}

function busyError(): string | null {
  if (isAutofillBusy()) return 'The extension is busy with another autofill run. Try again shortly.';
  if (isBrowserChatBusy()) return 'The extension is busy with a chat-driven browser task. Try again shortly.';
  return null;
}

async function doScan(): Promise<{ ok: boolean; error?: string; context?: unknown; reasoning?: unknown }> {
  const busy = busyError();
  if (busy) return { ok: false, error: busy };
  let tab: chrome.tabs.Tab;
  try { tab = await resolveActiveTab(); } catch (e) { return { ok: false, error: (e as Error).message }; }
  const tabId = tab.id!;
  let documentId: string | undefined;
  try {
    const injected = await chrome.scripting.executeScript({ target: { tabId }, files: ['autofill-content.js'] });
    documentId = injected[0]?.documentId;
  } catch {
    return { ok: false, error: tab.url!.startsWith('file://') ? 'file-access' : 'permission-needed' };
  }
  const observationId = crypto.randomUUID();
  const observed = await afSendToTab<{ ok: boolean }>(tabId, documentId, { type: 'AF_OBSERVE', observationId }).catch(() => ({ ok: false }));
  if (!observed?.ok) return { ok: false, error: 'observation-failed' };

  const entries = await extensionProfileEntries();
  const vault = new AutofillVault(entries as Array<[ValueRef, string]>, 120_000);
  const have = new Set<string>(vault.availableKinds(ref => REF_FOR_KIND_INVERSE(ref)));
  const schema = await afSendToTab<{ ok: boolean; context?: unknown; reasoning?: unknown }>(
    tabId, documentId, { type: 'AF_SCHEMA_A', observationId, availableKinds: [...have] },
  ).catch(() => ({ ok: false, context: undefined, reasoning: undefined }));
  if (!schema?.ok) return { ok: false, error: 'schema-build-failed' };

  session = { sessionId: crypto.randomUUID(), tabId, documentId, observationId, scanId: observationId, vault };
  return { ok: true, context: schema.context, reasoning: schema.reasoning };
}

async function doFillableKinds(): Promise<{ ok: boolean; error?: string; controls?: unknown; availableKinds?: string[] }> {
  if (!session) return { ok: false, error: 'Call scan_page first.' };
  const observed = await afSendToTab<{ ok: boolean; controls?: unknown; unfillableEmptyKinds?: string[] }>(
    session.tabId, session.documentId, { type: 'AF_OBSERVE', observationId: session.observationId },
  ).catch(() => ({ ok: false, controls: undefined, unfillableEmptyKinds: undefined }));
  // AF_OBSERVE is safe to call again here (read-only re-discovery, same observationId scope) --
  // it does not consume anything AF_VALIDATE/AF_FILL rely on.
  if (!observed?.ok) return { ok: false, error: 'The scanned page changed or is no longer reachable. Call scan_page again.' };
  const have = session.vault.availableKinds(ref => REF_FOR_KIND_INVERSE(ref));
  return { ok: true, controls: observed.controls, availableKinds: have };
}

async function doPropose(actions: McpAction[]): Promise<{ ok: boolean; error?: string; allow?: string[]; refuse?: Array<{ ref: string; refusals: Refusal[] }> }> {
  if (!session) return { ok: false, error: 'Call scan_page first.' };
  const nonNavigate = actions.filter(a => a.type !== 'navigate') as Array<{ type: 'fill' | 'click' | 'submit'; ref: string; value_ref: string | null; rationale: string }>;
  const result = await afSendToTab<{ ok: boolean; allow: string[]; refuse: Array<{ ref: string; refusals: Refusal[] }> }>(
    session.tabId, session.documentId,
    { type: 'AF_VALIDATE', observationId: session.observationId, scanId: session.scanId, actions: nonNavigate },
  ).catch(() => ({ ok: false, allow: [], refuse: [] }));
  if (!result?.ok) return { ok: false, error: 'The scanned page changed or is no longer reachable. Call scan_page again.' };
  // Navigate actions carry no DOM ref; runAgentPlan applies the same destination-bound-
  // navigation check at execute_approved time (there is nothing to pre-validate without
  // actually navigating). Surface them here as informational allow entries only.
  const navAllow = actions.filter(a => a.type === 'navigate').map(a => a.ref);
  return { ok: true, allow: [...result.allow, ...navAllow], refuse: result.refuse };
}

/** Relays one confirmation request to the human at the relay page and waits for their answer,
 *  over the SAME port -- the identical shape BROWSER_CONFIRM_REQUEST/RESPONSE already uses for
 *  chat, just addressed to whichever agent connected via MCP this time. A CRITICAL-tier field,
 *  a cross-origin HIGH field, or a submit/navigate step needs this every time, in every mode,
 *  exactly as it already does for Qwen (local-validator.ts's checks are what actually enforce
 *  that -- this only decides who is ASKED, never whether asking can be skipped).
 *
 *  IMPORTANT: the MCP caller (the agent itself) is NEVER treated as the human who confirms --
 *  unlike the popup's own fill flow (where "typed the value + clicked Fill" IS the human
 *  confirmation) or chat (where the side panel's own dialog is answered by whoever is sitting
 *  at the browser), an MCP tool call carries no such gesture. A caller-supplied "already
 *  confirmed" claim is deliberately never accepted anywhere in this file -- every confirm-gated
 *  step, without exception, is routed through a REAL dialog on the open relay tab. */
function askHumanStep(port: chrome.runtime.Port, requestId: string, step: AgentPlanStep, reasons: string[]): Promise<boolean> {
  return new Promise(resolve => {
    const confirmId = crypto.randomUUID();
    const onMessage = (m: any) => {
      if (m?.type === 'MCP_CONFIRM_RESPONSE' && m.confirmId === confirmId) {
        port.onMessage.removeListener(onMessage);
        resolve(m.approved === true);
      }
    };
    port.onMessage.addListener(onMessage);
    try {
      port.postMessage({ type: 'MCP_CONFIRM_REQUEST', requestId, confirmId, step, reasons });
    } catch { port.onMessage.removeListener(onMessage); resolve(false); }
  });
}
const askHuman = (port: chrome.runtime.Port, requestId: string, description: string, reasons: string[]) =>
  askHumanStep(port, requestId, { type: 'click', ref: description, url: null, valueRef: null, rationale: description }, reasons);
const makeConfirmStep = (port: chrome.runtime.Port, requestId: string) =>
  (step: AgentPlanStep, reasons: Refusal[]): Promise<boolean> => askHumanStep(port, requestId, step, reasons.map(r => r.reason));

async function doExecuteFills(port: chrome.runtime.Port, requestId: string, fillActions: McpAction[]):
  Promise<Array<{ ref: string; type: string; executed: boolean; refusals: Refusal[] }>> {
  const results: Array<{ ref: string; type: string; executed: boolean; refusals: Refusal[] }> = [];
  const s = session!;
  const fills: Array<{ target: string; valueRef: string; value: string }> = [];
  for (const a of fillActions) {
    if (!a.value_ref) continue;
    try { fills.push({ target: a.ref, valueRef: a.value_ref, value: s.vault.resolve(a.value_ref as ValueRef) }); }
    catch { results.push({ ref: a.ref, type: 'fill', executed: false, refusals: [{ check: 'reference-integrity', ref: a.ref, reason: 'no stored value for this handle' }] }); }
  }
  if (!fills.length) return results;

  // Probe first (AF_VALIDATE, read-only) so a CRITICAL field or a cross-origin HIGH field is
  // never sent to AF_FILL until a real human has approved it HERE -- see askHuman()'s doc
  // comment. A field the validator refuses outright (visibility, kind-mismatch, etc.) is
  // dropped before AF_FILL ever sees it too, same as it would be refused there anyway.
  const probeActions = fills.map(f => ({ type: 'fill' as const, ref: f.target, value_ref: f.valueRef, rationale: '' }));
  const probe = await afSendToTab<{ ok: boolean; allow: string[]; refuse: Array<{ ref: string; refusals: Refusal[] }> }>(
    s.tabId, s.documentId, { type: 'AF_VALIDATE', observationId: s.observationId, scanId: s.scanId, actions: probeActions },
  ).catch(() => ({ ok: false, allow: [], refuse: [] }));
  if (!probe?.ok) {
    for (const f of fills) results.push({ ref: f.target, type: 'fill', executed: false, refusals: [{ check: 'reference-integrity', ref: f.target, reason: 'stale observation' }] });
    return results;
  }
  const allowSet = new Set(probe.allow);
  const approved = new Set<string>();
  for (const r of probe.refuse) {
    const confirmable = r.refusals.length > 0 && r.refusals.every(x => x.needsConfirmation);
    if (!confirmable) { results.push({ ref: r.ref, type: 'fill', executed: false, refusals: r.refusals }); continue; }
    const ok = await askHuman(port, requestId, `Fill field ${r.ref}?`, r.refusals.map(x => x.reason));
    if (ok) approved.add(r.ref); else results.push({ ref: r.ref, type: 'fill', executed: false, refusals: r.refusals });
  }
  const toSend = fills.filter(f => allowSet.has(f.target) || approved.has(f.target));
  if (toSend.length) {
    const filled = await afSendToTab<{ ok: boolean; filled?: number; filledValueRefs?: string[]; refusals?: Refusal[] }>(
      s.tabId, s.documentId, { type: 'AF_FILL', observationId: s.observationId, scanId: s.scanId, fills: toSend },
    ).catch(() => ({ ok: false, filled: undefined, filledValueRefs: undefined, refusals: undefined }));
    const filledRefs = new Set(filled?.filledValueRefs ?? []);
    for (const f of toSend) {
      const refusals = (filled?.refusals ?? []).filter((r: Refusal) => r.ref === f.target);
      results.push({ ref: f.target, type: 'fill', executed: filledRefs.has(f.valueRef), refusals });
    }
  }
  return results;
}

async function doExecute(port: chrome.runtime.Port, requestId: string, actions: McpAction[]):
  Promise<{ ok: boolean; error?: string; results?: Array<{ ref: string; type: string; executed: boolean; refusals: Refusal[] }> }> {
  if (!session) return { ok: false, error: 'Call scan_page first.' };
  const results: Array<{ ref: string; type: string; executed: boolean; refusals: Refusal[] }> = [];

  const fillActions = actions.filter(a => a.type === 'fill');
  if (fillActions.length) results.push(...await doExecuteFills(port, requestId, fillActions));

  // Click/submit/navigate reuse agent-actions.ts's runAgentPlan() UNCHANGED -- the same
  // orchestrator chat's "confirm submit" step already runs through, including its two-phase
  // probe-then-confirmed-retry dispatch and its NEVER_BYPASSED_CHECKS (agent-mode.ts).
  // confirmedHighOrigins is always an EMPTY set here -- never seeded from the caller -- so any
  // confirmable gate this vocabulary can hit is routed through makeConfirmStep's real dialog,
  // never silently satisfied by an MCP-supplied claim.
  const steps: AgentPlanStep[] = actions.filter(a => a.type !== 'fill').map(a => ({
    type: a.type as 'click' | 'submit' | 'navigate', ref: a.ref, url: a.url ?? null,
    valueRef: a.value_ref, rationale: a.rationale,
  }));
  if (steps.length) {
    let stepResults: AgentStepResult[];
    try {
      stepResults = await runAgentPlan(undefined, session.scanId, session.observationId, steps,
        makeConfirmStep(port, requestId), { targetTabId: session.tabId });
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    for (const r of stepResults) results.push({ ref: r.step.ref, type: r.step.type, executed: r.executed, refusals: r.refusals });
  }

  return { ok: true, results };
}

export function handleMcpRelayPort(port: chrome.runtime.Port): void {
  port.onMessage.addListener(message => {
    const requestId = message?.requestId;
    const respond = (extra: object) => { try { port.postMessage({ requestId, ...extra }); } catch { /* closed */ } };
    if (message?.type === 'MCP_RELAY_HANDSHAKE') {
      respond({ type: 'MCP_RELAY_HANDSHAKE_RESULT', ok: true });
    } else if (message?.type === 'MCP_SCAN') {
      void doScan().then(r => respond({ type: 'MCP_SCAN_RESULT', ...r }));
    } else if (message?.type === 'MCP_FILLABLE') {
      void doFillableKinds().then(r => respond({ type: 'MCP_FILLABLE_RESULT', ...r }));
    } else if (message?.type === 'MCP_PROPOSE') {
      void doPropose(message.actions ?? []).then(r => respond({ type: 'MCP_PROPOSE_RESULT', ...r }));
    } else if (message?.type === 'MCP_EXECUTE') {
      // confirmedSubmitRefs/confirmedHighOrigins are deliberately never read from the message --
      // see doExecute's and askHumanStep's doc comments: an MCP caller cannot self-certify
      // confirmation, only a real answer from the human at the relay page counts.
      void doExecute(port, requestId, message.actions ?? [])
        .then(r => respond({ type: 'MCP_EXECUTE_RESULT', ...r }));
    }
  });
  port.onDisconnect.addListener(() => { session = undefined; });
}

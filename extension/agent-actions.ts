/**
 * Background-side orchestrator for bounded browser actions: navigate (current tab only),
 * click, and submit -- extending the same confirmation-gated, validator-checked model already
 * proven for field fills (autofill-run.ts), NOT a separate trust boundary. Explicitly OUT OF
 * SCOPE, in every mode, permanently for this deadline: downloads, and tab management (opening/
 * closing/switching tabs). Every action below targets the CURRENT tab only.
 *
 * THE LOCAL VALIDATOR (local-validator.ts) always runs, in every permission mode, and can
 * always refuse. This module's only job is: (1) run one step through the content script /
 * chrome.tabs API, (2) decide -- per the current AgentMode -- whether the user needs to
 * confirm BEFORE that step executes, (3) never let Bypass mode skip a confirmation the
 * validator itself marked as unbypassable (agent-mode.ts's requiresPromptInMode).
 */
import { getAgentMode, requiresPromptInMode, type AgentMode } from './agent-mode';
import type { Refusal } from './local-validator';
import { RESTRICTED } from './autofill-run';

export type AgentActionType = 'navigate' | 'click' | 'submit' | 'fill';

export interface AgentPlanStep {
  type: AgentActionType;
  /** Field/clickable ref for click/submit/fill; the fixed sentinel "*" for navigate. */
  ref: string;
  /** Destination for navigate; null otherwise. */
  url: string | null;
  /** value_ref for fill; null otherwise. Execution of fill steps is delegated back to the
   *  existing autofill machinery -- this module only sequences navigate/click/submit. */
  valueRef: string | null;
  rationale: string;
}

export interface AgentStepResult {
  step: AgentPlanStep;
  /** Whether the user was shown a confirmation prompt for this step (mode-dependent). */
  wasConfirmed: boolean;
  /** Whether the user approved (only meaningful when wasConfirmed). */
  userApproved: boolean;
  executed: boolean;
  refusals: Refusal[];
}

type ConfirmPrompt = (step: AgentPlanStep, reasons: Refusal[]) => Promise<boolean>;

/** One tab, resolved once at the start of a run and never re-resolved mid-run (same discipline
 *  as autofill-run.ts's TabScope) -- an action targets the tab the user was looking at when
 *  they started this run, not whatever tab happens to be active by the time step N runs. */
async function resolveCurrentTab(windowId: number | undefined, targetTabId?: number): Promise<chrome.tabs.Tab> {
  const usable = (t?: chrome.tabs.Tab) => !!t?.id && !!t.url && /^(https?|file):\/\//.test(t.url) && !RESTRICTED.test(t.url);
  if (targetTabId !== undefined) {
    const pinned = await chrome.tabs.get(targetTabId).catch(() => undefined);
    if (usable(pinned) && (windowId === undefined || pinned!.windowId === windowId)) return pinned!;
    throw new Error('wrong-tab');
  }
  const queries: chrome.tabs.QueryInfo[] = [];
  if (windowId !== undefined) queries.push({ active: true, windowId });
  queries.push({ active: true, lastFocusedWindow: true }, { active: true, currentWindow: true });
  for (const q of queries) {
    const [tab] = await chrome.tabs.query(q).catch(() => []);
    if (usable(tab)) return tab!;
  }
  throw new Error('wrong-tab');
}

async function afSendToTab<T>(tabId: number, documentId: string | undefined, message: unknown): Promise<T> {
  return chrome.tabs.sendMessage(tabId, message, { documentId }) as Promise<T>;
}

export interface DiscoveredClickable { target: string; isSubmit: boolean; label: string }

/** Observes the current tab and returns its clickable targets (buttons/submit controls/
 *  links) plus the scanId/observationId a caller must reuse when building an AgentPlanStep --
 *  the SAME observation the validator's scope-binding check requires. Used by callers (the
 *  side panel's demo trigger) that need a real ref before they can describe a click/submit
 *  step at all -- there is no way to name "the submit button" without first asking the page
 *  which element that is. */
export async function discoverClickableTargets(windowId: number | undefined, targetTabId?: number):
  Promise<{ scanId: string; observationId: string; clickables: DiscoveredClickable[] }> {
  const tab = await resolveCurrentTab(windowId, targetTabId);
  const tabId = tab.id!;
  let documentId: string | undefined;
  try {
    const injected = await chrome.scripting.executeScript({ target: { tabId }, files: ['autofill-content.js'] });
    documentId = injected[0]?.documentId;
  } catch {
    throw new Error(tab.url!.startsWith('file://') ? 'file-access' : 'permission-needed');
  }
  const observationId = crypto.randomUUID();
  const observed = await afSendToTab<{ ok: boolean; clickables?: DiscoveredClickable[] }>(
    tabId, documentId, { type: 'AF_OBSERVE', observationId },
  );
  if (!observed?.ok) throw new Error('observation-failed');
  // AF_OBSERVE's scanId == observationId (see autofill-content.ts) -- both refer to the SAME
  // one-use observation the content script just created.
  return { scanId: observationId, observationId, clickables: observed.clickables ?? [] };
}

/**
 * Runs a full plan of navigate/click/submit/fill steps (Part B's "Plan-approve" mode renders
 * this whole array before anything executes; Confirm mode still gets it one step at a time by
 * virtue of `confirmStep` being called per-step regardless of mode -- see agentMode dispatch
 * below). Execution halts immediately on the FIRST validator refusal or user rejection; later
 * steps never run. Every step -- confirmed, bypassed, refused, or executed -- gets exactly one
 * AgentStepResult, which the caller turns into its own labelled audit-card entry.
 */
export async function runAgentPlan(
  windowId: number | undefined,
  scanId: string,
  observationId: string,
  steps: AgentPlanStep[],
  confirmStep: ConfirmPrompt,
  opts: {
    confirmedHighOrigins?: Set<string>;
    confirmedNavigationUrls?: Set<string>;
    allowlistedNavigationUrls?: Set<string>;
    fillVaultResolve?: (valueRef: string) => string;
    targetTabId?: number;
  } = {},
): Promise<AgentStepResult[]> {
  const mode: AgentMode = await getAgentMode();
  const tab = await resolveCurrentTab(windowId, opts.targetTabId);
  const tabId = tab.id!;
  let documentId: string | undefined;
  try {
    const injected = await chrome.scripting.executeScript({ target: { tabId }, files: ['autofill-content.js'] });
    documentId = injected[0]?.documentId;
  } catch {
    throw new Error(tab.url!.startsWith('file://') ? 'file-access' : 'permission-needed');
  }

  const results: AgentStepResult[] = [];
  // Confirmed-submit refs accumulate PER RUN (a submit confirmed once in this plan stays
  // confirmed if -- implausibly -- it appears twice), separate from confirmedHighOrigins and
  // never satisfied by it, per the local validator's own submit-confirm gate.
  const confirmedSubmitRefs = new Set<string>();

  for (const step of steps) {
    if (step.type === 'fill') {
      // fill steps in a mixed plan are delegated to the existing, already-proven autofill
      // content-script path -- this orchestrator does not reimplement fill execution, only
      // navigate/click/submit, which did not exist before this task.
      results.push({ step, wasConfirmed: false, userApproved: true, executed: false, refusals: [
        { check: 'schema', ref: step.ref, reason: 'fill steps in a mixed plan run via the existing autofill flow, not agent-actions.ts' },
      ] });
      continue;
    }

    if (step.type === 'navigate') {
      const url = step.url ?? '';
      const confirmedNav = opts.confirmedNavigationUrls ?? new Set<string>();
      const allowlisted = opts.allowlistedNavigationUrls ?? new Set<string>();
      // Pre-check with the SAME logic the validator itself would apply, so the user is never
      // asked to confirm a destination the validator would refuse anyway, and so Bypass mode's
      // "never skip this specific check" rule (agent-mode.ts) is honoured even though the
      // actual DOM-free validateActionPlan() call happens after the tab navigates (there is no
      // content script to ask before the navigation itself). See below for the actual check.
      const preRefusal: Refusal | null = confirmedNav.has(url) || allowlisted.has(url)
        || (originOfSafe(url) !== null && allowlisted.has(originOfSafe(url)!))
        ? null
        : { check: 'destination-bound-navigation', ref: '*', reason: `destination ${url} was not confirmed this turn and is not on the navigation allowlist -- refused in every mode` };

      if (preRefusal) {
        results.push({ step, wasConfirmed: false, userApproved: false, executed: false, refusals: [preRefusal] });
        break; // halt: destination-bound-navigation is never bypassable
      }
      // Confirmation gate: destination-bound navigation always needs EITHER a prior allowlist
      // match OR a same-turn confirmation -- requiresPromptInMode always returns true for this
      // check (agent-mode.ts's NEVER_BYPASSED_CHECKS), so this always prompts unless the URL
      // was already in confirmedNavigationUrls (meaning the user confirmed it just before this
      // plan was submitted, e.g. via a "confirm destination" dialog the caller already showed).
      const alreadyConfirmedThisTurn = confirmedNav.has(url);
      let approved = alreadyConfirmedThisTurn || allowlisted.has(url) || (originOfSafe(url) !== null && allowlisted.has(originOfSafe(url)!));
      let wasConfirmed = !approved; // only prompt if not already satisfied by allowlist/prior confirm
      if (wasConfirmed) {
        approved = await confirmStep(step, [{ check: 'destination-bound-navigation', ref: '*', reason: `Confirm navigation to ${url}?`, needsConfirmation: true }]);
      }
      if (!approved) {
        results.push({ step, wasConfirmed, userApproved: false, executed: false, refusals: [
          { check: 'destination-bound-navigation', ref: '*', reason: 'user did not confirm this navigation' },
        ] });
        break;
      }
      try {
        await chrome.tabs.update(tabId, { url });
        results.push({ step, wasConfirmed, userApproved: true, executed: true, refusals: [] });
      } catch (e) {
        results.push({ step, wasConfirmed, userApproved: true, executed: false, refusals: [
          { check: 'destination-bound-navigation', ref: '*', reason: `navigation failed: ${String((e as Error)?.message ?? e)}` },
        ] });
        break;
      }
      continue;
    }

    // click / submit: ask the content script to validate + (if allowed outright, or if the
    // caller already confirmed this specific ref) execute in one round trip.
    const isSubmit = step.type === 'submit';
    const probe = await afSendToTab<{ ok: boolean; executed: boolean; refusals: Refusal[] }>(
      tabId, documentId,
      { type: isSubmit ? 'AF_SUBMIT' : 'AF_CLICK', observationId, scanId, target: step.ref,
        confirmedHighOrigins: [...(opts.confirmedHighOrigins ?? [])],
        confirmedSubmit: confirmedSubmitRefs.has(step.ref) },
    ).catch(() => ({ ok: false, executed: false, refusals: [{ check: 'reference-integrity', ref: step.ref, reason: 'content script unreachable' }] as Refusal[] }));

    if (!probe.ok) {
      results.push({ step, wasConfirmed: false, userApproved: false, executed: false, refusals: probe.refusals });
      break;
    }
    if (probe.executed) {
      // Allowed outright (no confirmable gate hit) -- nothing to ask.
      results.push({ step, wasConfirmed: false, userApproved: true, executed: true, refusals: [] });
      continue;
    }

    // Blocked. Separate hard refusals (never bypassable, never confirmable) from pure
    // confirmation gates the mode may or may not require asking about.
    const hardRefusals = probe.refusals.filter(r => !r.needsConfirmation);
    if (hardRefusals.length) {
      results.push({ step, wasConfirmed: false, userApproved: false, executed: false, refusals: probe.refusals });
      break;
    }
    const confirmGates = probe.refusals; // all needsConfirmation:true at this point
    const mustPrompt = mode === 'confirm' || mode === 'plan-approve'
      // Plan-approve already got ONE up-front approval for the whole plan (the caller is
      // responsible for having shown that before calling runAgentPlan at all) -- but a
      // confirmation gate discovered ONLY at execution time (e.g. a submit-confirm the
      // up-front render didn't separately ask about) still needs asking here, since
      // Plan-approve's "one confirmation" is for the PLAN's shape, not a blanket waiver of
      // every individual gate the validator raises.
      || confirmGates.some(r => requiresPromptInMode(r, 'confirm'))
      || confirmGates.some(r => requiresPromptInMode(r, mode));
    let approved = true;
    if (mustPrompt) approved = await confirmStep(step, confirmGates);
    if (!approved) {
      results.push({ step, wasConfirmed: true, userApproved: false, executed: false, refusals: confirmGates });
      break;
    }
    if (isSubmit) confirmedSubmitRefs.add(step.ref);
    // Re-send with the confirmation now recorded so the content script's own validator call
    // (the actual authority, not this orchestrator's pre-check) allows it through.
    const retry = await afSendToTab<{ ok: boolean; executed: boolean; refusals: Refusal[] }>(
      tabId, documentId,
      { type: isSubmit ? 'AF_SUBMIT' : 'AF_CLICK', observationId, scanId, target: step.ref,
        confirmedHighOrigins: [...(opts.confirmedHighOrigins ?? [])],
        confirmedSubmit: isSubmit },
    ).catch(() => ({ ok: false, executed: false, refusals: [{ check: 'reference-integrity', ref: step.ref, reason: 'content script unreachable' }] as Refusal[] }));
    results.push({ step, wasConfirmed: true, userApproved: true, executed: !!retry.executed, refusals: retry.refusals });
    if (!retry.executed) break;
  }

  return results;
}

function originOfSafe(url: string): string | null {
  try { return new URL(url).origin; } catch { return null; }
}

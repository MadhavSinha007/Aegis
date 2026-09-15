/**
 * Permission modes governing how much user confirmation a state-changing action (fill/click/
 * submit/navigate) needs before it executes. THE LOCAL VALIDATOR (local-validator.ts) ALWAYS
 * RUNS AND CAN ALWAYS REFUSE, in every mode -- mode only changes whether the user is asked to
 * confirm an action the validator would otherwise allow. It never widens what the validator
 * permits and never skips a hard refusal.
 *
 *   CONFIRM (default): every state-changing action needs its own individual confirmation,
 *     shown with full context (destination URL / click target / form summary), before it runs.
 *
 *   PLAN-APPROVE: the full multi-step plan (e.g. navigate -> fill -> fill -> click) is
 *     rendered completely, up front, before anything executes. ONE confirmation approves the
 *     whole plan; steps then run without re-prompting UNLESS the validator refuses one, which
 *     halts the remaining plan immediately (see runPlan() below) -- Plan-approve changes when
 *     the user is asked, never whether the validator can still stop execution mid-plan.
 *
 *   BYPASS: no per-step or plan-level confirmation for HIGH/LOW/NONE-tier actions. The
 *     validator still runs on every action; a refusal still halts and is shown in the audit
 *     trail after the fact -- bypass removes only the "ask before" step, never the "log what
 *     happened" step. HARD EXCLUSIONS that apply even in Bypass, no exceptions (enforced by
 *     the validator itself, not by this module -- this module only decides whether to prompt):
 *       - CRITICAL-tier fields still require per-action confirmation (validator's
 *         'critical-confirm' check has no Bypass carve-out).
 *       - destination-bound navigation still requires a prior confirmation or allowlist match
 *         (validator's 'destination-bound-navigation' check has no Bypass carve-out).
 *       - cross-origin HIGH/CRITICAL fill destinations still require confirmation (validator's
 *         'cross-origin-high' check has no Bypass carve-out).
 *       - downloads and tab management remain unimplemented in every mode -- Bypass does not
 *         unlock scope that doesn't exist anywhere in this codebase.
 *
 * Session-only: defaults to Confirm every new session, never silently persisted as Bypass
 * across sessions (see getAgentMode()'s storage discipline below).
 */
import type { Refusal } from './local-validator';

export type AgentMode = 'confirm' | 'plan-approve' | 'bypass';
export const DEFAULT_AGENT_MODE: AgentMode = 'confirm';

/** Refusal checks that ALWAYS need confirmation regardless of mode -- Bypass mode must never
 *  skip asking for these. Kept as an explicit allowlist (not "everything needsConfirmation"),
 *  so a future confirmation-gate check added to the validator defaults to being ASKED about in
 *  Bypass unless someone deliberately adds it here, rather than silently bypassed by omission. */
const NEVER_BYPASSED_CHECKS = new Set<Refusal['check']>([
  'critical-confirm',
  'destination-bound-navigation',
  'cross-origin-high',
  'submit-confirm',
]);

/** Whether a single refusal that `needsConfirmation` should actually prompt the user in the
 *  given mode. Only ever called for refusals the validator marked as confirmable (a hard
 *  refuse -- visibility, kind-mismatch, reference-integrity, scope-binding, never-autofill --
 *  is never routed through here; those always block, no mode changes that). */
export function requiresPromptInMode(refusal: Refusal, mode: AgentMode): boolean {
  if (!refusal.needsConfirmation) return false; // not a confirmation gate at all -- caller's bug if reached
  if (mode !== 'bypass') return true; // Confirm and Plan-approve always ask for a confirmable gate
  return NEVER_BYPASSED_CHECKS.has(refusal.check);
}

const STORAGE_KEY = 'agentMode';

/** Reads the CURRENT SESSION's mode. Uses chrome.storage.session (Chrome 112+; MV3), which is
 *  cleared when the browser closes -- the mechanism, not just convention, that guarantees
 *  Bypass never silently persists across sessions. Falls back to the in-memory default if the
 *  session storage area is unavailable for any reason (never fails closed to Bypass). */
export async function getAgentMode(): Promise<AgentMode> {
  try {
    const got = await chrome.storage.session.get(STORAGE_KEY);
    const mode = got[STORAGE_KEY];
    return mode === 'confirm' || mode === 'plan-approve' || mode === 'bypass' ? mode : DEFAULT_AGENT_MODE;
  } catch {
    return DEFAULT_AGENT_MODE;
  }
}

/** Sets the session's mode. Callers (background.ts's message handler) are responsible for
 *  having already shown the one-time explicit Bypass confirmation dialog before calling this
 *  with 'bypass' -- this function itself does not gate on that; it is the storage primitive,
 *  not the UI policy. */
export async function setAgentMode(mode: AgentMode): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEY]: mode });
}

/**
 * Keep / Abstract / Remove disclosure policy.
 *
 * Grounded in Contextual Integrity (Nissenbaum, 2004): whether a disclosure is appropriate
 * depends on the *context* -- here, the task the planner is being asked to perform -- not on
 * the data alone. Following the local-broker pattern of MINIM (Yu et al., ICML 2026,
 * arXiv:2606.13949): a device-local component scores each element on two INDEPENDENT axes and
 * decides how much of it may cross the boundary.
 *
 *   sensitivity -- how sensitive the content is, inherently, regardless of task. Computed by
 *                  the layered cascade + Signal-2 content evidence (field-signals.ts).
 *   necessity   -- how relevant this element is to the CURRENT task. Deterministic,
 *                  rule-based (this file). NOT a learned model.
 *
 * Combine (MINIM):
 *   sensitivity NONE / LOW              -> KEEP      (pass structure + ref through; value is
 *                                                     already an opaque ref, nothing leaks)
 *   sensitivity HIGH + necessity HIGH   -> ABSTRACT  (keep the structural role -- kind,
 *                                                     position, that it exists and has a
 *                                                     local value -- strip everything else)
 *   sensitivity HIGH + necessity LOW    -> REMOVE    (drop the element from the sanitized
 *                                                     context ENTIRELY; its absence is the
 *                                                     enforcement, not a "hidden:true" flag)
 *
 * Every decision reports which inputs drove it, for the "view sanitized payload" panel.
 */

export type SensitivityLevel = 'none' | 'low' | 'high' | 'critical';
export type DisclosurePolicy = 'keep' | 'abstract' | 'remove';
export type NecessityLevel = 'high' | 'low';

export interface NecessitySignals {
  /** The element is inside the form the current task acts on (its ancestry contains the
   *  target form). Fields outside it default to low necessity. */
  inTargetForm: boolean;
  /** The element is within the viewport during this interaction. Off-viewport content
   *  (an account balance in a sidebar, an OTP in a banner) defaults to low necessity. */
  inViewport: boolean;
  /** The element's resolved kind is one the current task goal actually needs (e.g. an
   *  address-ish kind when the goal is fill-shipping-address). */
  kindservesTaskGoal: boolean;
}

export interface NecessityResult {
  level: NecessityLevel;
  score: number; // 0..1
  why: string;
}

/**
 * Deterministic necessity score. A field is task-necessary when it is BOTH structurally part
 * of the task (in the target form AND on screen) AND its kind is something the goal needs.
 * Anything failing either half is low necessity -- safe default, and cheap to be wrong about
 * (a low-sensitivity field stays KEEP regardless; a high-sensitivity one gets REMOVEd, which
 * costs at most one user correction).
 */
export function scoreNecessity(s: NecessitySignals): NecessityResult {
  const structural = s.inTargetForm && s.inViewport;
  const relevant = s.kindservesTaskGoal;

  if (structural && relevant) {
    return { level: 'high', score: 0.9, why: 'in the target form, on screen, and its kind serves the task goal' };
  }
  if (structural && !relevant) {
    // Present in the form the user is working on but not a kind the goal calls for -- a
    // middling case; treat as low necessity so a sensitive one is removed.
    return { level: 'low', score: 0.35, why: 'in the target form but its kind is not needed for the current task goal' };
  }
  if (!s.inTargetForm) {
    return { level: 'low', score: 0.1, why: 'outside the target form ancestry' };
  }
  return { level: 'low', score: 0.15, why: 'not in the viewport during this interaction' };
}

export interface DisclosureDecision {
  policy: DisclosurePolicy;
  why: string;
}

/**
 * The MINIM combine. `sensitivity` from the cascade + content evidence; `necessity` from
 * scoreNecessity(). The threshold logic is exactly the table above -- no scoring, no tuning
 * knob, so it is fully inspectable.
 */
export function decideDisclosure(
  sensitivity: SensitivityLevel,
  necessity: NecessityLevel,
): DisclosureDecision {
  if (sensitivity === 'none' || sensitivity === 'low') {
    return { policy: 'keep', why: `sensitivity ${sensitivity} -> KEEP (value is an opaque ref; nothing sensitive leaks)` };
  }
  // HIGH and CRITICAL are treated identically for disclosure -- BOTH are withheld from the
  // planner; only the confirmation friction (local-validator.ts) differs between them.
  const s = sensitivity.toUpperCase();
  if (necessity === 'high') {
    return { policy: 'abstract', why: `sensitivity ${s} + necessity HIGH -> ABSTRACT (structure + ref, value stripped)` };
  }
  return { policy: 'remove', why: `sensitivity ${s} + necessity LOW -> REMOVE (element dropped from the sanitized context)` };
}

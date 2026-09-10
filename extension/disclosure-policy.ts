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
  /** AUTOFILL ONLY: the extension holds a locally stored value for this field's resolved
   *  kind (has_local_value). A field we could actually fill is more likely task-necessary
   *  than one we have nothing for. Undefined for non-autofill goals -- then it is ignored. */
  hasLocalValueForKind?: boolean;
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
  // Task-relevant means the GOAL calls for this kind. `hasLocalValueForKind` (autofill only)
  // is a REFINEMENT, never an escape hatch: a kind the goal does not need is never made
  // necessary just because we hold a value for it (an Aadhaar in a shipping form is still
  // irrelevant to filling a shipping address). When it IS a goal kind, a stored value we can
  // actually fill keeps it necessary; a goal kind we have nothing for is a weaker case.
  const goalKind = s.kindservesTaskGoal;
  const autofill = s.hasLocalValueForKind !== undefined;

  if (structural && goalKind && (!autofill || s.hasLocalValueForKind === true)) {
    const via = autofill
      ? 'its kind serves the task goal and the extension holds a value to fill it'
      : 'its kind serves the task goal';
    return { level: 'high', score: 0.9, why: `in the target form, on screen, and ${via}` };
  }
  if (structural && goalKind && autofill && s.hasLocalValueForKind === false) {
    // The goal wants this kind but we have nothing stored -- present and relevant in
    // principle, but there is no value to disclose. Middling: keep it out of ABSTRACT.
    return { level: 'low', score: 0.4, why: 'a task-relevant kind but the extension holds no value to fill it' };
  }
  if (structural && !goalKind) {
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
  /** True when the field reached this branch via the `unscored` fail-safe (kind unresolved,
   *  no evidence), NOT via an evidence-backed HIGH/CRITICAL. Carried through to the payload
   *  so the planner (and the audit panel) can tell a floored guess from a real verdict. */
  unscored: boolean;
  why: string;
}

/**
 * The MINIM combine. `sensitivity` from the cascade + content evidence; `necessity` from
 * scoreNecessity(); `unscored` from the classifier (HIGH only because the floor fired, no
 * signal behind it). The threshold logic is exactly the table above -- no scoring, no tuning
 * knob, so it is fully inspectable.
 *
 *   NONE / LOW                      -> KEEP
 *   HIGH / CRITICAL + necessary     -> ABSTRACT
 *   HIGH / CRITICAL + not necessary -> REMOVE
 *   unscored                        -> same branch as HIGH (abstract if necessary, else
 *                                      remove), but `unscored: true` rides through so it is
 *                                      never indistinguishable from an evidence-backed HIGH.
 */
export function decideDisclosure(
  sensitivity: SensitivityLevel,
  necessity: NecessityLevel,
  unscored = false,
): DisclosureDecision {
  if (!unscored && (sensitivity === 'none' || sensitivity === 'low')) {
    return { policy: 'keep', unscored: false, why: `sensitivity ${sensitivity} -> KEEP (value is an opaque ref; nothing sensitive leaks)` };
  }
  // HIGH, CRITICAL, and unscored all follow the same branch here -- all are withheld from
  // the planner; HIGH vs CRITICAL differ only in confirmation friction (local-validator.ts),
  // and `unscored` differs only in the flag it carries onward.
  const s = unscored ? 'UNSCORED' : sensitivity.toUpperCase();
  if (necessity === 'high') {
    return { policy: 'abstract', unscored, why: `${s} + necessity HIGH -> ABSTRACT (structure + ref, value stripped)` };
  }
  return { policy: 'remove', unscored, why: `${s} + necessity LOW -> REMOVE (element dropped from the sanitized context)` };
}

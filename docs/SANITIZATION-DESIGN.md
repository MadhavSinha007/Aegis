# Sanitization design

**Sanitization follows a Keep/Abstract/Remove disclosure policy driven by independent
sensitivity and necessity scores per element, grounded in Contextual Integrity theory and
following the local-broker pattern established in Minim (ICML 2026).**

## Grounding

- **Contextual Integrity** (Nissenbaum, 2004). Whether disclosing a piece of information is
  appropriate is not a property of the data alone — it depends on the *context* and the
  norms that govern information flow in it. Here the context is the *task the planner is
  being asked to perform*. A street address is appropriate to disclose (structurally) when
  the task is filling a shipping form; an OTP visible in a page banner is not, regardless of
  how the page is laid out.
  > Nissenbaum, H. (2004). *Privacy as Contextual Integrity.* Washington Law Review 79(1), 119–158.

- **MINIM** (Yu et al., ICML 2026, arXiv:2606.13949). A device-local broker sits between the
  user's data/context and an untrusted model, scores each element on two independent axes
  (inherent sensitivity, task necessity), and decides how much of it may cross the boundary.
  Evaluation is framed as two separate quantities — task-critical context preservation vs.
  task-irrelevant sensitive leakage — so the tradeoff is explicit.
  > Yu, et al. (2026). *MINIM: Minimal Information Disclosure for LLM Agents via a Local Broker.* ICML 2026. arXiv:2606.13949.

## The policy

Per element, two independent scores:

| axis | what it measures | computed by |
|---|---|---|
| **sensitivity** | how sensitive the content is, inherently, task-independent — a **4-tier severity** scale | the layered kind cascade + Signal-2 content evidence (`field-signals.ts`) |
| **necessity** | how relevant the element is to the *current* task | deterministic rule (`disclosure-policy.ts`) — HIGH only when the element is in the target form **and** in the viewport **and** its kind is one the task goal needs; LOW otherwise |

### Sensitivity tiers (severity, not a flat sensitive/not)

| tier | kinds | confirmation friction (local validator) |
|---|---|---|
| **CRITICAL** | Aadhaar, PAN, passport, voter ID, bank account, IFSC, card number, CVV, OTP, password | confirm **every** fill — **no** "remember this site" exception |
| **HIGH** | full/given/family name, email, mobile (+ country code), DOB, address parts, PIN code, nationality | confirm **first use per origin**; may be remembered per-origin after explicit approval |
| **LOW** | country, organisation, gender, occupation | — |
| **NONE** | search, comment, opt-in toggle, captcha, promo code, order/reference number, quantity | — |

**CRITICAL and HIGH are both fully withheld from the planner** — only opaque refs cross the
boundary in either case. The tiers differ only in the local confirmation the validator
demands before a fill. CRITICAL by construction: a checksum-passing Aadhaar / PAN / passport
format hit / credit-card / bank number from Signal-2 content evidence — that beats any label.

Combined (`decideDisclosure`):

| sensitivity | necessity | policy | effect |
|---|---|---|---|
| NONE / LOW | any | **KEEP** | pass structure + opaque ref through; nothing sensitive leaks because the value is already a ref |
| HIGH / CRITICAL | HIGH | **ABSTRACT** | keep the structural role (kind, position, that it exists and has a local value); strip everything else |
| HIGH / CRITICAL | LOW | **REMOVE** | the element does **not** appear in the sanitized context at all — its absence is the enforcement, never a `hidden:true` flag |

The combine never averages a HIGH/CRITICAL field down to KEEP. It has no tuning knob, so it
is fully inspectable. Every decision records both scores and a `why`, shown in the "view
planner input" panel for every field including the REMOVEd ones.

### Split / confirm fields

Split components are each classified independently at their own tier — `first name` and
`last name` are HIGH `name`, `country code` is HIGH `tel-country-code`, a `PIN code` next to
an Aadhaar field is HIGH `postal-code` (it does **not** inherit CRITICAL from the block). A
"confirm email" / "re-enter mobile" / "verify name" field classifies identically to its
primary counterpart. Regional-language labels (Hindi, Bengali, Tamil, Telugu, Kannada,
Gujarati, Punjabi) are covered for the core types — Aadhaar, PAN, mobile, email, name.

## Where it runs

`extension/planner-gate.ts` `toPlannerInput()` — the single chokepoint every planner input
passes through. It runs the two-axis decision per field, filters REMOVE fields out of
`SanitizedContext.fields` (Schema A, v1.2.1), and stamps `necessity`, `necessity_score`,
`disclosure_policy` (`keep` | `abstract`), and `unscored` on the rest. It **fails closed
before any network call** if the classification handed to it is incomplete
(`classification-incomplete`) — a field with no ref, a missing classification output, or an
unknown-kind field that did not floor to HIGH — rather than shipping a partial context.

### The necessity inputs

Deterministic, rule-based (no learned model — deliberate):

- **in the target form's DOM ancestry** — a field outside it defaults to low necessity.
- **in the viewport during this interaction** — an off-screen balance / banner OTP defaults low.
- **the resolved kind is one the task goal calls for** — `KINDS_FOR_GOAL[taskGoal]`.
- **autofill only:** `has_local_value` for this kind — a *refinement* of the goal-kind check,
  never an escape hatch. A kind the goal does not need is never made necessary just because a
  value is stored for it (an Aadhaar in a shipping form stays irrelevant). A goal kind we
  hold no value for is a weaker case (low necessity — nothing to disclose).

### `unscored` through the assembler

An `unscored` field (HIGH only because the fail-safe floor fired — kind unresolved, no
evidence) follows the **same branch as HIGH** in `decideDisclosure`, but the `unscored: true`
flag rides through to the payload / audit so it is never indistinguishable from an
evidence-backed HIGH. In practice an unscored field is unknown-kind, so the necessity rule
REMOVEs it — the flag then shows in the audit's "removed — not sent" list, tagged `UNSCORED`.

## Evaluation

`npm run eval:disclosure` reports MINIM's two metrics **separately, per case** — never merged
into one accuracy number:

- **task-critical context preservation** — of the fields the task needs, how many are still
  present (KEEP or ABSTRACT)? A hide-everything system scores 0 here.
- **task-irrelevant sensitive leakage** — of the sensitive-but-unnecessary fields, how many
  still reached the context? Target 0.

A third line, **necessity axis active**, checks that among the *sensitive* fields some are
ABSTRACTed (necessary) and some REMOVEd (not) — proving the axis does work rather than
everything collapsing to "sensitive → remove".

Current (`fixtures/disclosure/`): the `shipping-with-distractors` case (off-form OTP +
account-balance distractor, in-form KYC/card fields) and the `necessity-axis` case (every
field HIGH/CRITICAL, split only by necessity — email/phone ABSTRACT, Aadhaar/OTP/passport
REMOVE): **preservation 100%, leakage 0%, necessity axis active on both.** Small hand-built
sample — directional, not a headline accuracy number (same caveat as the name eval).

Kept separate from the frozen 44-sample PII text eval (`fixtures/phase2/`) and the
field-resolution eval (`fixtures/field-resolution/`).

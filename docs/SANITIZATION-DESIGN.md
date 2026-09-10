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
`SanitizedContext.fields` (Schema A, v1.1.0), and stamps `necessity`, `necessity_score`, and
`disclosure_policy` (`keep` | `abstract`) on the rest.

## Evaluation

`npm run eval:disclosure` reports MINIM's two metrics **separately, per case** — never merged
into one accuracy number:

- **task-critical context preservation** — of the fields the task needs, how many are still
  present (KEEP or ABSTRACT)? A hide-everything system scores 0 here.
- **task-irrelevant sensitive leakage** — of the sensitive-but-unnecessary fields, how many
  still reached the context? Target 0.

Current (`fixtures/disclosure/`, shipping-address task with an off-form OTP + account-balance
distractor and in-form KYC/card fields): **preservation 100%, leakage 0%.**

Kept separate from the frozen 44-sample PII text eval (`fixtures/phase2/`) and the
field-resolution eval (`fixtures/field-resolution/`).

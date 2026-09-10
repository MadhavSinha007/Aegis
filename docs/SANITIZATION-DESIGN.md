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
| **sensitivity** | how sensitive the content is, inherently, task-independent | the layered kind cascade + Signal-2 content evidence (`field-signals.ts`) — NONE / LOW / HIGH |
| **necessity** | how relevant the element is to the *current* task | deterministic rule (`disclosure-policy.ts`) — HIGH only when the element is in the target form **and** in the viewport **and** its kind is one the task goal needs; LOW otherwise |

Combined (`decideDisclosure`):

| sensitivity | necessity | policy | effect |
|---|---|---|---|
| NONE / LOW | any | **KEEP** | pass structure + opaque ref through; nothing sensitive leaks because the value is already a ref |
| HIGH | HIGH | **ABSTRACT** | keep the structural role (kind, position, that it exists and has a local value); strip everything else |
| HIGH | LOW | **REMOVE** | the element does **not** appear in the sanitized context at all — its absence is the enforcement, never a `hidden:true` flag |

The combine never averages a HIGH field down to KEEP. It has no tuning knob, so it is fully
inspectable. Every decision records both scores and a `why`, shown in the "view planner
input" panel for every field including the REMOVEd ones.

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

# Aegis: current state, remaining work, and completion prompt

Prepared 10 September 2026 for `C:\Users\Jai Negi\Desktop\171`.

## 1. What we are building

Aegis is an on-device browser perception and privacy-preserving action prototype for SIH PS 26171, identified in this repository as an ISRO problem statement. The extension inspects a page locally, derives restricted context, asks a planner what authorized action to take, and executes the validated action locally.

The immediate agreed result is concrete: **open a supported real website, enter a street address in the extension, click Run private fill, have local Qwen receive sanitized context and select an authorized address reference, then fill exactly the intended field without submitting the form.**

The broader project adds stronger local sensitive-content detection, visual understanding, dynamic-page handling, and reproducible evaluation. Those capabilities must be demonstrated separately; a working single-field demo does not establish general browser automation or universal PII protection.

## 2. How to interpret this status

This document is based on current source files, existing plans, stored evaluation artifacts, and the preceding task history. No application tests or live model calls were rerun while preparing it. “Implemented” means code exists, not that the current build has freshly passed every release check.

The working tree was clean before this document was added. Recent history includes the real-site Qwen contract and the merged page-perception UI. Existing planning checkboxes and READMEs are partly stale: some still say protocol 1, fixture-only, or that Qwen is not integrated. Current code uses protocol 2 for the planner; the separate scan endpoint retains its own protocol 1.

## 3. Work already present

| Area | What exists | Evidence and qualification |
|---|---|---|
| Extension shell | Manifest V3, popup, background orchestration, content scripts, build scripts | `extension/`; original plain-JS reference remains in `src/` |
| Page perception | Interactive-element inventory, Set-of-Marks overlay, text-run boxes, opaque-region accounting, popup diagnostics | `pagescan.ts`, `pagescan-core.ts`, `scan.ts`; merged into the primary extension |
| Scan backend | Counts-only `/scan` request and validated verdict | `server/models.py`, `server/test_scan.py`; no page text or image in this channel |
| Local vision | Packaged ONNX text-region inference through ONNX Runtime Web | `extension/vision.ts`, `models/`; this detects text presence, not all sensitive content |
| Local preview | OCR, bounded pattern classification, local masking, fail-closed withholding, cancellation and width/region limits | `recognize.ts`, `preview*.ts`, `classify.ts`; best-effort local display only |
| Private capability | Task-bound address reference, local value resolution, expiry and replay protection | `extension/task.ts` and related tests |
| Real-site discovery | Conservative HTTP(S) shipping-address input/textarea discovery; rejects unsupported or ambiguous fields | `extension/content.ts`; supported semantics are intentionally narrow |
| Local address entry | Popup accepts a one-line address, background requires one on real sites | `popup.ts`, `background.ts`; synthetic fallback restricted to the local fixture |
| Sanitized planning | Required protocol-2 scene, bounded enums, opaque references, no raw page strings | `extension/protocol.ts`, `shared/protocol.schema.json` |
| Qwen backend connection | FastAPI planner with deterministic and local VLM modes, validated scene in model prompt | `server/vlm_planner.py`, `server/models.py`, `server/test_scene.py` |
| Local action execution | Rechecks document, node, page state, geometry, and authorization before fill | `content.ts`, `task.ts`; never submits the form |
| User-facing explanation | Planner mode, outbound payload display, local preview status, cancellation | `popup.ts`, `popup.html` |
| Automated coverage | Vitest, pytest, Playwright, real second-origin tests, live-Qwen test tag | `tests/`, `server/test_*.py`; existence is not a fresh passing result |
| Evaluation groundwork | Labeled Phase 2 fixtures, leakage report, synthetic VLM benchmark | `fixtures/phase2/`, `scripts/vlm-eval/`; results have limited scope |
| Local development | Backend launcher/status/stop commands | `scripts/dev.mjs`; model server is a separate prerequisite |

## 4. Actual data flow and privacy boundary

1. User opens the extension on the active tab and supplies a local address.
2. Content code identifies a single eligible field and creates an observation bound to that document and element.
3. Screenshot processing and real text-detector inference occur locally.
4. Background code constructs an allowlisted protocol-2 scene: fixed page/goal enums, one empty control, one available `ADDRESS_1` capability, actual text-presence facts, and the allowed `fill` action.
5. FastAPI validates the complete request and gives its sanitized scene to local Qwen when VLM mode is selected.
6. The returned action must satisfy the schema and match the authorized task, observation, target, and value reference.
7. The extension checks freshness again, resolves the private address locally, and fills the target.
8. Optional OCR preview runs separately and may finish later or be withheld.

The planner receives **no screenshot, preview image, OCR transcription, raw DOM text, labels, URL, cookies, or actual address** in the current production contract. The Qwen model is vision-capable, but this integrated flow supplies structured context, not page images. The separate synthetic image benchmark must not be presented as the extension sending sanitized screenshots to Qwen.

Once an address is filled, the destination website can read it. The privacy claim concerns the extension's planner channel, not the website receiving the user's chosen form input.

## 5. Current limits and issues to resolve

- Only one supported shipping street-address control is handled. This is not a complete checkout filler, arbitrary-site agent, or multi-step action system.
- Cross-origin frames, shadow-root controls, ambiguous controls, hidden/disabled/readonly/nonempty fields, and unsupported layouts must remain explicit abstentions until separately supported and tested.
- The current classifier contains bounded email, phone, and address regexes. A general NER/checksum/face/visual-sensitive-content cascade is not complete.
- Local preview is conservative and can withhold pages containing unsupported structures. It is not proof that every private pixel has been detected.
- Existing Phase 2 evaluation notes report three exposed regions on two of 44 samples. Investigate the actual stored report and pipeline before claiming a zero-leakage detector. This historical preview-evaluation issue is distinct from the reference-only planner channel.
- OCR cancellation is cooperative: an already-running synchronous inference is not forcibly interrupted. Width and region bounds are not a hard elapsed-time guarantee.
- Profiling notes report about 1.17 seconds for two preview regions and 2.84 seconds for eight on one machine. These are historical observations, not current universal performance guarantees.
- Audit address cleanup. The inspected popup start handler reads and forwards the address but does not clear its input at that point, despite the plan requiring clearing after task capture. Verify the full lifetime and fix any mismatch in UI disclosure, task memory, and cleanup.
- Check whether the displayed planner mode accurately describes the request actually executed, including service failures or configuration changes.
- The main extension targets Chrome/Chromium. The original Firefox shell is not evidence of equivalent full-feature Firefox support.

## 6. Remaining work in execution order

### Milestone A — Finish and prove the real-site Qwen slice

1. Read current source and reconcile the real-site plan with already implemented code. Preserve existing behavior and avoid rebuilding completed features.
2. Run the current type, unit, backend, and browser checks. Record exact results and fix failures at their responsible layer.
3. Verify local address lifetime and cleanup on success, cancellation, superseding runs, popup close, navigation, and expiry. Never use the fixture address on real sites.
4. Verify field semantics and negative cases using the existing second-origin browser tests. The synthetic `shop.example.test` origin is reproducible coverage, not proof of compatibility with every public shopping site.
5. Test actual Qwen end to end: extension request → FastAPI → model call → validated response → intended field value. A mocked or deterministic response cannot satisfy this gate.
6. Capture both extension-to-backend and backend-to-Qwen requests. Check for private fixture values, raw page context, image payloads, and unexpected keys. Include malformed-input and model-failure paths.
7. Confirm stale, replayed, wrong-target, unknown-reference, filled-field, navigation, and mutation cases do not execute. Ensure required local-vision failure blocks planning; optional preview failure may withhold the preview without blocking the safe reference-only flow.
8. Perform a user-invoked manual smoke test on a supported real form without submitting it. Document the actual supported markup and limitations.
9. Rebuild the primary `dist/`, use the owned backend launcher, and reload the unpacked extension. Confirm the tested code and loaded build match.

**Exit:** a reproducible real-site address-fill demonstration using actual Qwen, passing relevant checks, inspected outbound data, accurate UI disclosures, and no automatic submission.

### Milestone B — Make local detection and redaction credible

1. Review the Phase 2 manifest, frozen split, labels, and historical exposed regions. Reproduce failures before changing detection.
2. Improve the supported category pipeline using local structured detection and OCR where needed. Define categories explicitly; add checksum/NER or visual models only when they address an evidenced requirement.
3. Preserve tuning/evaluation separation. Add difficult positives and benign negatives without silently tuning on held-out data.
4. Report per-category precision/recall, masking coverage, exposed regions, over-redaction, and withholding rate. Report withheld samples separately from successfully processed samples.
5. Keep all preview images local under the current contract. Sending sanitized images later is a separate design change requiring its own evidence and contract review.

**Exit:** reproducible measured coverage for the declared categories, understood failures, and a scoped privacy claim supported by results.

### Milestone C — Complete the broader perception/runtime work

1. Compare implemented capabilities against the original problem statement and record remaining requirement gaps.
2. Evaluate an offscreen/worker inference host so popup lifetime does not define the inference lifetime. Preserve cancellation and memory cleanup.
3. Benchmark WebGPU against the current WASM implementation before choosing a default and fallback.
4. Evaluate opaque-region-only processing against full-page work, measuring both speed and missed coverage.
5. Add face or visual-region classification only for explicit unmet requirements, with packaged model provenance, licensing, and accuracy evidence.
6. Broaden dynamic-page handling incrementally: re-observation, layout shifts, scroll, field replacement, SPA navigation, and post-fill verification. Keep ambiguous cases fail closed.

**Exit:** the declared perception pipeline runs reliably within measured resource budgets on supported hardware and pages.

### Milestone D — Evaluation and final delivery

1. Run a frozen evaluation set covering supported and unsupported layouts, benign pages, sensitive categories, adversarial strings, and stale-action cases.
2. Compare DOM-only, OCR-only, and combined approaches where applicable. Separate action accuracy from detection accuracy and privacy results.
3. Report cold/warm end-to-end and stage latency, p50/p95, sample count, CPU/RAM/GPU observations, model versions, hardware, and run configuration.
4. Produce a small results dashboard or report from measured data; do not hardcode success claims.
5. Update setup instructions, architecture, protocol documentation, supported-site rules, limitations, and model attribution. Mark historical docs as historical where appropriate.
6. Package the extension and backend setup instructions. Document how to start the separately installed Qwen runtime; do not assume personal model paths exist on another machine.
7. Prepare a 90-second demonstration: scan → local address entry → sanitized payload → actual Qwen → successful fill → one blocked unsafe/stale case → measured results.

**Exit:** another developer can reproduce the supported demo and evaluation from documented prerequisites, and every claimed capability has identifiable evidence.

## 7. Verification commands for the next implementation session

Run from the project directory. These are existing project commands, not results from this documentation session. Check dependencies and model availability first.

```powershell
npm.cmd run check
npm.cmd run typecheck
npm.cmd test
.venv/Scripts/python.exe -m pytest server -q
npm.cmd run build:e2e-isolated
npm.cmd run test:e2e:isolated
# Requires the actual local Qwen runtime, normally on port 8973:
npm.cmd run test:e2e:vlm
npm.cmd run build
npm.cmd run demo:status
```

Use the isolated test backend on port 8172 rather than disturbing the demonstration backend on 8171. Inspect the VLM test configuration before running; a skipped live-model test is not a pass. `demo:up` manages the backend and checks the separate model server; it does not install or start Qwen itself.

## 8. Final deliverables checklist

- [ ] Primary Chrome extension with working scan and supported real-site fill flows.
- [ ] FastAPI plus actual local Qwen integration, strict protocol-2 validation, and local-only value resolution.
- [ ] Clear success, abstention, cancellation, unavailable-model, and stale-page behavior.
- [ ] Fresh unit/backend/browser results and live-Qwen end-to-end evidence.
- [ ] Planner-channel leakage evidence for both transport hops and failure paths.
- [ ] Scoped detection/redaction evaluation, including exposures and withholding.
- [ ] Reproducible performance/resource report with model and hardware details.
- [ ] Current setup guide, architecture/data-flow documentation, supported-site limits, and model licenses.
- [ ] Reproducible packaged demo and short demonstration script.
- [ ] Explicit gap list for any broader problem-statement requirements not delivered.

## 9. Copy-paste continuation prompt

```text
Continue the Aegis project in C:\Users\Jai Negi\Desktop\171.

First read docs/PROJECT-HANDOFF-AND-COMPLETION.md, the repository instructions,
docs/superpowers/specs/2026-09-09-sanitized-qwen-scene-design.md,
docs/superpowers/plans/2026-09-09-real-site-qwen.md, and the current source.
Treat old checklist status and README claims as potentially stale. Inspect git
status and preserve existing edits. Do not rebuild already implemented features.

The immediate goal is a proven Chrome extension flow on supported real HTTP(S)
pages: user enters a street address locally, starts private fill, local inference
runs, the extension sends a strict protocol-2 sanitized scene to FastAPI and actual
local Qwen, the model returns an authorized reference action, and the extension
revalidates freshness and fills exactly one shipping-address field without submission.

Source already includes real-site discovery, local popup address input, sanitized
scene construction, Qwen transport, local action binding, page perception, optional
OCR preview, and second-origin/live-model tests. Verify what works now and finish
remaining integration and lifecycle gaps. Audit popup address clearing against the
approved ephemeral-memory requirement. Run the existing checks, fix material failures,
and prove the actual Qwen path rather than substituting a deterministic planner.

Keep actual addresses, screenshots, preview images, OCR, raw page text/labels, URLs,
cookies, and DOM dumps out of both planner transport hops. The current Qwen flow is
structured-context-only even though Qwen is vision-capable. Keep OCR preview optional,
local-only, and independent of fast planning. Never claim preview completion from
text-detector success. Required vision failure must prevent planning. Never relax
schema, expiry, freshness, one-use, target-binding, or ambiguity checks to pass tests.

After Milestone A is proven, work through the remaining milestones in the handoff:
reproduce and address measured detection/redaction gaps; complete explicitly needed
perception/runtime and dynamic-page work; produce frozen evaluation, resource and
latency evidence, accurate documentation, packaging, and a reproducible demo.
Do not assume arbitrary browsing, automatic submission, cloud image uploads, persistent
private storage, or full Firefox parity are part of the current approved slice.

Use current code and measured evidence as the source of truth. Existing preview
evaluation has recorded exposures, so do not claim universal PII protection or a
zero-leakage detector. Distinguish planner-channel privacy from destination-site access
after filling. Separate historical benchmark results from newly executed tests.

Work in bounded milestones. For each milestone report what changed, exact verification
results, remaining limitations, and the next completion gate. Finish with working
artifacts and evidence, not just a proposal. If blocked by an unavailable model or an
external prerequisite, identify the concrete blocker and continue independent work.
```

---

## 7. Progress log

### 2026-09-10 — Milestone A proven + multi-field autofill (protocol 3)

**Milestone A verification (all freshly run):** typecheck PASS · vitest 102/102 ·
`test:launcher` 7/7 · `pytest server/` 106/106 · build (both extensions) · `check` 6/6 ·
e2e non-VLM 29/29 · **e2e @vlm 1/1** (real browser → FastAPI → local Qwen on :8973 →
schema/binding-validated fill, planner mode shown, no raw secret or image on the wire).
Confirms current reality is protocol 2 + Qwen integrated + real-site discovery — the
protocol-1 / "Qwen not integrated" / fixture-only text in older checklists is stale.

**Address-lifetime fix (§5):** `popup.ts` now clears `#local-address` on the `CAPTURE`
message (value already held in the background one-use `Task` by then); disclosure copy
corrected to "Held in this popup only until the task is captured, then cleared".

**Planner-mode honesty (§5):** no change needed — label comes from a fresh `/health`
probe at capture time, `PLANNER_MODE` is process-start-only, and the success line is
gated on a validated `success`. Covered by `privacy.spec.ts:311` and `:419`.

**Multi-field private autofill — additive protocol 3 (`/autofill`), toward "works on
normal sites":** the single tested shipping-address path (protocol 2, `/plan`) is
untouched.
- Contract: 12 HTML-`autocomplete` field kinds, one opaque `valueRef` per kind, an
  `autofillScene` (1..40 controls, 1..12 capabilities), an `autofillPlan` of 0..40
  closed fill actions (`shared/protocol.schema.json`, generated validators).
- Server: `POST /autofill` deterministically pairs each empty control with the
  same-kind available capability; Pydantic `extra='forbid'` + strict, `valueRef`↔kind
  cross-checked, no body logging, 422 with no echo on anything malformed.
- Extension: `autofill-discover.ts` (pure field classifier), `autofill-content.ts`
  (discover / freshness / fill, never overwrites a non-empty field), `autofill-vault.ts`
  (one-use, TTL, wiped on finish/cancel/disconnect/navigation), `autofill-run.ts`
  (orchestrator: observe → capture → popup local vision → build payload → `/autofill`
  → `parseAutofillPlan` trust boundary → resolve refs → fill). New popup **Autofill**
  tab with a 12-field form; values go popup→background only, cleared on capture.
- Boundary held: the server sees enums + opaque refs + a text-presence count. No page
  text, label, URL, value, or pixels. Screenshot is measured for the vision gate and
  dropped.
- Tests: `server/test_autofill.py` (13), `tests/autofill-protocol.test.ts` (21),
  `tests/autofill-discover.test.ts` (17), `tests/autofill-vault.test.ts` (6), e2e (3:
  real multi-field form fills 4/4 with a password field correctly ignored and the wire
  carrying only opaque refs; no-matching-fields path; needs-a-value path).
  Full suite after: typecheck PASS · vitest 127/127 · pytest 119/119 · build PASS.

**Not done / next:** a Qwen-backed `/autofill` path (currently deterministic-only, which
is honest — no silent model claim); folding **Private fill** into **Autofill** once the
multi-field path is battle-tested and migrating its 25 e2e; `<select>` (country) support;
Milestone B detection/redaction reproduction; frozen multi-field evaluation evidence.

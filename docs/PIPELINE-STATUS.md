# Local privacy pipeline — what's built

Target pipeline: **perceive locally → detect sensitive content locally → redact →
send only sanitized/opaque context to the remote planner → validate the returned
action → execute locally**. Status of each stage, honest, as of the current tree.

| Stage | Built? | Where | What actually works | Gap to "perfect" |
|---|---|---|---|---|
| **DOM understanding** | ✅ solid | `extension/pagescan.ts`, `pagescan-core.ts`, `field-signals.ts`, `dom-accessible-name.ts`, `autofill-discover.ts` | Shadow-aware inventory, occlusion sampling, Set-of-Marks numbering, opaque-region accounting, line-box text runs. **Field sensitivity is now a layered, evidence-ranked cascade** (`field-signals.ts`): Signal 1 = 5-tier kind resolution (autocomplete → attrs → shadow/iframe accessible name → OCR proximity → unknown), each tier reporting `{kind, confidence, tier, source}`; Signal 2 = content evidence from Presidio + India recognisers on an actual value; combined `max()`, HIGH floor on unknown/low-confidence, per-signal `contributors`. Eval: `npm run eval:fields` — 58 labelled fields incl. Hindi labels + shadow/iframe payment frames, **kind 98.3%, sensitivity 100%, false-negative rate 0.0%** (separate from the frozen PII text eval). | Cross-origin iframes and closed shadow roots still unreachable by construction; OCR-proximity Tier 4 is stubbed (no visual label wired yet). |
| **Action validation** | ✅ **local validator + freshness** | `extension/local-validator.ts`, `field-fingerprint.ts`, `extension/task.ts`, `content.ts` / `autofill-content.ts`, `server/models.py`, `server/vlm_adapter.py` | On top of one-use + expiry + binding re-check: **the local validator** (`validateActionPlan`) gates every proposed action on device, planner-agnostic, each check defaulting to REFUSE — (1) scope binding, (2) reference integrity (scan-time fingerprint vs fill-time recompute — closes DOM-swap), (3) visibility (ancestor-aware; hidden-harvest), (4) cross-origin form action + HIGH ⇒ confirm, (5) kind match (identity handle never enters an incompatible field), (6) sensitivity ceiling (HIGH ⇒ confirm per origin; password/otp never). Structured `{check, ref, reason}` refusals rendered in the popup. 30 unit tests + `npm run eval:redteam` (**9 attack fixtures — every one of the six checks has a fixture targeting it specifically, incl. `centerCovered` occlusion, cross-origin HIGH-vs-CRITICAL with a same-origin negative control, and the ceiling tier split; 0 bypasses**). | `/autofill` planner is still deterministic-only; the validator runs for it but the Qwen multi-candidate path isn't built. Single-field `/plan` path doesn't yet route through `validateActionPlan` (its inline freshness checks overlap checks 1–3). |
| **OCR** | ✅ **real + wired** | `server/analyzer.py` `POST /analyze/ocr`, `server/ocr.py` (RapidOCR / PP-OCRv4), `extension/analyzer-io.ts`, `scan.ts` | Full detect + angle-cls + recognise on a device-local loopback service (`.venv-analyzer`, CPython 3.12). The **Page perception** scan calls `/analyze/scene` best-effort and shows the result; `extension/vision.ts` still provides the fast in-popup text-presence gate. | In-browser recogniser remains slow — the server path is the real one. Not yet wired into the *fill* flows. |
| **PII detection** | ✅ **real (server)** | `server/analyzer.py` `POST /analyze/pii` + `/analyze/scene`, `server/pii.py` (Presidio + spaCy `en_core_web_lg`), `server/pii_india.py`, `server/span_reconstruct.py`, `server/eval_pii.py` | spaCy NER + Presidio regex/checksum + custom recognisers: permissive EMAIL (reserved-TLD safe), STREET_ADDRESS, and India IN_AADHAAR (Verhoeff) / IN_PAN / IN_GST / IN_IFSC / IN_MOBILE / IN_VOTER / IN_PASSPORT. `redactable_only` drops DATE_TIME/URL/NRP from the mask decision. **Token reconstruction** (`span_reconstruct.py`): `/analyze/scene` now scans each OCR run AND (a) a whitespace-collapsed variant of it and (b) candidate spans built from spatially adjacent / line-wrapped runs, shortest-span-wins so a value span never drags in an adjacent label; findings are the union. **Frozen phase2 image-level recall (all through `/analyze/scene`): email 12/12, phone 14/14, address 12/12, name-in-address 5/5 — required-secret regions 43/43 covered, 0 exposed; benign FP 0.00, ambiguous FP 2/8 (number-shaped `Order #…` strings, unchanged).** `find_secrets` is NOT run on the collapsed/merged text (a squashed benign sentence trips the entropy heuristic). Regressions guarded by `test_pii_eval.py` + `test_analyze_scene.py` + `test_span_reconstruct.py`. | Reconstruction is geometry-only (line overlap + gap ratios), tuned on layout not fixture text. Not yet wired into an extension *fill* flow (A3). |
| **Secret detection** | 🟡 **minimal (server) + DOM-signal** | `server/secrets.py`, `server/analyzer.py` `/analyze/scene`, `pagescan-core.ts` `sensitivityOf` | Offline high-signal token shapes (AWS / GitHub PAT / Slack / Stripe / Google API key / JWT / private-key block / key=value) + Shannon-entropy fallback. No network, no live verification. Plus the existing DOM-signal field flagging (password/payment/credential fields). | Deliberately small — lower value for form-fill (user's call). Swap in `detect-secrets` if it grows. |
| **Sanitization (redact + disclose)** | ✅ **mandatory on the planner path** | `server/analyzer.py` `/analyze/scene`, `extension/redact-canvas.ts`, `extension/disclosure-policy.ts`, `extension/planner-gate.ts` | `toPlannerInput()` is the single chokepoint. It burns every redaction rect into the screenshot AND applies a **Keep/Abstract/Remove disclosure policy** (Contextual Integrity; Minim local-broker pattern — see `docs/SANITIZATION-DESIGN.md`): two independent scores per element (sensitivity from the cascade + content evidence; necessity from a deterministic rule) → NONE/LOW ⇒ KEEP, HIGH+necessary ⇒ ABSTRACT, HIGH+unnecessary ⇒ **REMOVE (absent from the payload, not flagged)**. Schema A v1.2.1 carries `necessity`, `necessity_score`, `disclosure_policy`, and per-field `unscored` (HIGH-by-floor vs evidence-backed HIGH). **Fails CLOSED** on any analyzer problem (4 e2e leak tests). `npm run eval:disclosure` — MINIM's two metrics separately: preservation 100%, leakage 0%. | No structural (canvas/SVG/iframe) redaction. Necessity rule is viewport+form+kind only (no learned model — deliberate). Deterministic `/plan` payload is still protocol-2 enums. |
| **Face detection** | ❌ not started | — | Nothing. No model, no code. | Needs an on-device face detector (e.g. a small ONNX/BlazeFace) run on the opaque-region work list from DOM understanding, feeding the redaction stage. |

## The pipeline as wired end to end today

```
PERCEIVE            SANITIZE                     PLAN                 VALIDATE            EXECUTE
DOM inventory   →   planner-gate chokepoint  →  local Qwen over  →  schema + binding →  local fill,
+ coarse OCR       analyzer → redact rects →    enums + opaque       + one-use +         no submit
text-presence      SanitizedContext (Schema     refs (protocol       freshness re-check
gate               A). Fail CLOSED on any        2 and 3)
                   analyzer failure.
```

The contract: two versioned JSON Schemas in [`contract/`](../contract/) —
`SanitizedContext` (A, local→planner) and `ActionPlan` (B, planner→local), with
`assert*` validators on both sides that reject rather than coerce, and a CI
negative-assertion scan. Planner-agnostic (Qwen now, MCP agents later).

- **Stages that are production-grade in this slice:** DOM understanding, Action validation, the sanitized transport (`/plan`, `/autofill`, `/scan` — all counts/enums/opaque-refs only), and the local Qwen client (bounded, fail-closed).
- **Stages that exist but only in the local-preview side-branch (nothing they produce leaves the device or affects the fill decision):** OCR recognition, PII regex classification, selective redaction.
- **Stages that are DOM-signal shortcuts, not real detectors:** secret detection.
- **Missing entirely:** face detection; a real PII cascade (checksum + NER); content-based secret scanning; structural redaction.

## Order of work to make it a real pipeline

1. **Turn the local-preview branch into a real detect→redact stage** and measure it on the frozen `fixtures/phase2` split (reproduce the 1 exposed email first). Per-category precision/recall, coverage, over-redaction, withhold rate.
2. **PII cascade**: add checksum + a small local NER for names/IDs; keep tuning/holdout separate.
3. **Face detection**: small ONNX detector over the `opaqueRegions` work list → feed redaction.
4. **Secret scanning**: entropy + known-token-shape patterns over visible text and DOM attributes.
5. **Decide the outbound contract**: today it's full-withhold. Sending a *sanitized image* is a separate design + review, gated on the eval numbers from step 1.
6. **Qwen-backed `/autofill`** so multi-field planning isn't deterministic-only.

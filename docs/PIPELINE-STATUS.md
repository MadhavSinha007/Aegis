# Local privacy pipeline — what's built

Target pipeline: **perceive locally → detect sensitive content locally → redact →
send only sanitized/opaque context to the remote planner → validate the returned
action → execute locally**. Status of each stage, honest, as of the current tree.

| Stage | Built? | Where | What actually works | Gap to "perfect" |
|---|---|---|---|---|
| **DOM understanding** | ✅ solid | `extension/pagescan.ts`, `pagescan-core.ts`, `autofill-discover.ts` | Shadow-aware interactive-element inventory, computed accessible names, occlusion sampling, nested-interactive collapse, Set-of-Marks numbering, opaque-region accounting, line-box text runs. Field classifier: 12 autocomplete kinds + label/placeholder/sibling-label heuristics + `<select>`, with negative guards (login, OTP, card, other-people's names). | Viewport-only (by design for the pixel budget); no semantic "this is the checkout step" understanding; cross-origin iframes and closed shadow roots are unreachable by construction. |
| **Action validation** | ✅ solid | `extension/task.ts`, `autofill-vault.ts`, `autofill-protocol.ts` `parseAutofillPlan`, `protocol.ts` + generated validators, `content.ts` freshness checks, `server/models.py` (Pydantic `extra='forbid'` strict), `server/vlm_adapter.py` `resolve_action` | One-use + expiry + full binding re-check (node / version / rect / href / origin / documentId) immediately before every write. Planner reply must be schema-valid AND name an offered control + an available opaque ref. No form submission. No silent deterministic fallback while claiming AI mode. | Single-field (`/plan`) and multi-field (`/autofill`) paths both validated; `/autofill` planner is deterministic-only so far (Qwen multi-candidate path not built). |
| **OCR** | ✅ **real + wired** | `server/analyzer.py` `POST /analyze/ocr`, `server/ocr.py` (RapidOCR / PP-OCRv4), `extension/analyzer-io.ts`, `scan.ts` | Full detect + angle-cls + recognise on a device-local loopback service (`.venv-analyzer`, CPython 3.12). The **Page perception** scan calls `/analyze/scene` best-effort and shows the result; `extension/vision.ts` still provides the fast in-popup text-presence gate. | In-browser recogniser remains slow — the server path is the real one. Not yet wired into the *fill* flows. |
| **PII detection** | ✅ **real (server)** | `server/analyzer.py` `POST /analyze/pii`, `server/pii.py` (Presidio + spaCy `en_core_web_lg`), `server/pii_india.py`, `server/eval_pii.py` | spaCy NER + Presidio regex/checksum + custom recognisers: permissive EMAIL (reserved-TLD safe), STREET_ADDRESS, and India IN_AADHAAR (Verhoeff) / IN_PAN / IN_GST / IN_IFSC / IN_MOBILE / IN_VOTER / IN_PASSPORT. `redactable_only` drops DATE_TIME/URL/NRP from the mask decision. **Frozen phase2 eval: address 12/12, well-formed email ≥ 0.8, historical `email-tuning-04` leak closed, benign false-positive rate 0.00** (regressions guarded by `test_pii_eval.py`). Scores are heuristic weights, not probabilities. | Split-token emails (`karan.mehta3@` + `testcorp-3.test`) and bare 5-digit phone fragments still missed (~9 hard regions). Not yet wired into an extension flow (A3). |
| **Secret detection** | 🟡 **minimal (server) + DOM-signal** | `server/secrets.py`, `server/analyzer.py` `/analyze/scene`, `pagescan-core.ts` `sensitivityOf` | Offline high-signal token shapes (AWS / GitHub PAT / Slack / Stripe / Google API key / JWT / private-key block / key=value) + Shannon-entropy fallback. No network, no live verification. Plus the existing DOM-signal field flagging (password/payment/credential fields). | Deliberately small — lower value for form-fill (user's call). Swap in `detect-secrets` if it grows. |
| **Redaction** | ✅ **mandatory on the planner path** | `server/analyzer.py` `/analyze/scene`, `extension/redact-canvas.ts`, `extension/planner-gate.ts`, `extension/preview-analyzer.ts` | `toPlannerInput()` is the single chokepoint every planner input passes through: `/analyze/scene` → burn every redaction rect into the screenshot → emit a contract-valid `SanitizedContext`. **Fails CLOSED** — analyzer down / slow / empty / malformed ⇒ `PlannerBlocked`, planner not invoked, UI says so (4 e2e leak tests). Unredacted input needs `BUILD_DEV=1 BUILD_ALLOW_UNREDACTED_PLANNER=1`, off in every normal/e2e/release build, loud when on. "View planner input" panel shows the literal payload + redacted image. | No structural (canvas/SVG/iframe) redaction. Deterministic `/plan` payload is still protocol-2 enums; migrating it to Schema A on the wire is follow-up. |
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

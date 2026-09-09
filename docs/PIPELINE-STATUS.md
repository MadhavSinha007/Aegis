# Local privacy pipeline — what's built

Target pipeline: **perceive locally → detect sensitive content locally → redact →
send only sanitized/opaque context to the remote planner → validate the returned
action → execute locally**. Status of each stage, honest, as of the current tree.

| Stage | Built? | Where | What actually works | Gap to "perfect" |
|---|---|---|---|---|
| **DOM understanding** | ✅ solid | `extension/pagescan.ts`, `pagescan-core.ts`, `autofill-discover.ts` | Shadow-aware interactive-element inventory, computed accessible names, occlusion sampling, nested-interactive collapse, Set-of-Marks numbering, opaque-region accounting, line-box text runs. Field classifier: 12 autocomplete kinds + label/placeholder/sibling-label heuristics + `<select>`, with negative guards (login, OTP, card, other-people's names). | Viewport-only (by design for the pixel budget); no semantic "this is the checkout step" understanding; cross-origin iframes and closed shadow roots are unreachable by construction. |
| **Action validation** | ✅ solid | `extension/task.ts`, `autofill-vault.ts`, `autofill-protocol.ts` `parseAutofillPlan`, `protocol.ts` + generated validators, `content.ts` freshness checks, `server/models.py` (Pydantic `extra='forbid'` strict), `server/vlm_adapter.py` `resolve_action` | One-use + expiry + full binding re-check (node / version / rect / href / origin / documentId) immediately before every write. Planner reply must be schema-valid AND name an offered control + an available opaque ref. No form submission. No silent deterministic fallback while claiming AI mode. | Single-field (`/plan`) and multi-field (`/autofill`) paths both validated; `/autofill` planner is deterministic-only so far (Qwen multi-candidate path not built). |
| **OCR** | 🟡 partial | `extension/vision.ts` (detector), `extension/recognize.ts` (recognizer), `preview.ts` | PP-OCRv4 **detector** ONNX runs locally (WASM) as a coarse *text-presence gate* — counts map pixels > 0.3, needs ≥ 8. PP-OCRv4 **recognizer** ONNX + CTC greedy decode produces real strings. | Recognizer is slow in-browser (60s+ on the real fixture, capped at 8 regions, unthreaded WASM) and is used **only** in the local preview side-branch — never on any outbound path. No layout/reading-order model. |
| **PII detection** | 🟡 prototype | `extension/classify.ts`, `scripts/phase2/`, `fixtures/phase2/` | 3 bounded regexes (email, phone, India-style address) over recognised text, in the local-preview path. A frozen 44-sample labelled eval set with a leakage report. | Regex only — no checksum (Luhn/Verhoeff), no NER, no name/DOB/ID-number detection. Measured: **1 required-secret email exposed**, 25% of ambiguous strings over-masked. Not wired to any outbound decision. |
| **Secret detection** | 🟡 DOM-signal only | `pagescan-core.ts` `sensitivityOf`, `content.ts` | Flags `input[type=password]`, `autocomplete` payment tokens, and credential-ish `name`/`id` attributes as HIGH sensitivity at **zero inference cost**. `autofill-discover.ts` refuses to fill password/OTP/CVV/IFSC/IBAN/PAN/Aadhaar fields. | No *content* scanning for API keys / tokens / private keys / secrets in visible text or the DOM. Field-level only. |
| **Redaction** | 🟡 local-preview prototype | `extension/preview.ts` `buildLocalPreview`, `preview-regions.ts` | Masks classified regions with black rectangles on a local canvas; fail-closed (any uncertain region → whole preview withheld); bounded + cancellable. **Never sent anywhere.** | The *actual* outbound boundary today is **full withholding** — no image is ever transmitted. Selective redaction exists only as a local visual demo. No inpainting, no structural (canvas/SVG/iframe) redaction. |
| **Face detection** | ❌ not started | — | Nothing. No model, no code. | Needs an on-device face detector (e.g. a small ONNX/BlazeFace) run on the opaque-region work list from DOM understanding, feeding the redaction stage. |

## The pipeline as wired end to end today

```
PERCEIVE            SANITIZE                 PLAN                 VALIDATE            EXECUTE
DOM inventory   →   full withholding     →   local Qwen over  →  schema + binding →  local fill,
+ coarse OCR       (no pixels/text out)     enums + opaque       + one-use +         no submit
text-presence      [selective redaction     refs (protocol       freshness re-check
gate               is local-preview only]   2 and 3)
```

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

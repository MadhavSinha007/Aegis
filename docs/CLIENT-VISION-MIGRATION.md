# Client-side vision migration — calling contracts (Task 1: documentation only)

Scope: PS 26171 requires the vision model to run **in-browser** (WebGPU / ONNX Runtime Web /
Transformers.js), inside the extension process. Today, OCR + face detection + PII/content
classification run in a **separate device-local Python process** (`.venv-analyzer`, port
`:8271`), reached over loopback HTTP from the extension. This document is Task 1 of the
migration: the exact input/output shape and error-handling contract of each capability,
**before any code changes**, so the in-browser replacement can be verified against it
call-for-call rather than "roughly similar."

No code in this repo changes as part of this document. Steps 2+ (feature-flagged scaffold,
model load, fixture parity, wiring) are separate, later tasks, each reported on individually.

---

## 0. What already runs in-browser today (must not be confused with the analyzer)

Before documenting the analyzer contract, one fact changes the shape of this migration:
**the extension already ships and runs, in-browser, via `onnxruntime-web` (WASM execution
provider), the exact same PP-OCRv4 recognizer ONNX model the Python analyzer uses** —
`extension/recognize.ts`'s `RecognizerSession`, loading `models/text-recognizer.onnx`
(SHA256-pinned, identical bytes to `.venv-analyzer/Lib/site-packages/rapidocr_onnxruntime/
models/ch_PP-OCRv4_rec_infer.onnx`). This runs today, unconditionally, inside
`extension/preview.ts`'s **local-only sanitized preview** feature — the "Not sent. N
region(s) masked locally" panel in the popup. It:

- takes DOM-measured text-region boxes from the content script (never runs the ONNX
  **detector** model — it has no need to *find* text, only to *read* text at boxes the DOM
  already told it about),
- recognizes each region with the client-side ONNX recognizer + a hand-written CTC decode
  (`extension/recognize.ts`'s `ctcGreedyDecode`, a TS port of `scripts/phase2/ctc.mjs`),
- classifies recognized text with a small regex classifier (`extension/preview-regions.ts` /
  `scripts/phase2/classify.mjs`'s pattern), **not** Presidio/spaCy,
- masks and shows the result **only in the popup's own preview image**, additive, never the
  path that gates what reaches the planner.

There is also a second, independent in-browser ONNX harness: `scripts/phase2/detect.mjs` +
`image-ops.mjs` + `geometry.mjs`, which runs **both** the PP-OCRv4 **detector** and
**recognizer** ONNX models via `onnxruntime-web/wasm` inside a real Chromium page
(Playwright-driven), including connected-components decoding of the detector's probability
map and CTC decode of the recognizer output. This is the frozen `fixtures/phase2` eval
harness (57 ground-truth regions) — it does not ship in the extension, but it is a working,
already-debugged, in-browser (WASM) OCR **detect+recognize** pipeline against the identical
model files this migration is meant to move into the shipped extension.

**Consequence for scope:** OCR (detection + recognition) migration is *not* starting from
zero. The recognizer is already running client-side in production; the detector is already
running client-side in a test harness. The real remaining OCR work is (a) wiring the
**detector** into the shipped extension pipeline behind a flag (today only the recognizer
ships, fed by DOM boxes) and (b) proving the combined detect+recognize output matches the
Python/RapidOCR path closely enough to gate redaction, not just preview.

---

## 1. OCR — `server/ocr.py` `run_ocr()`

**Call site:** `server/analyzer.py`, two places:
- `POST /analyze/ocr` (`OcrRequest{imageBase64, devicePixelRatio}` → `OcrResult{engine, lines[]}`,
  exercised directly, not currently called by the extension's real flows)
- `POST /analyze/scene`'s handler, when `body.imageBase64` is present (the real path — feeds
  `SceneResult.lines`, `.redactions`, and the OCR-text half of the PII scan)

**Signature:**
```python
def run_ocr(png_bytes: bytes, device_pixel_ratio: float = 1.0) \
    -> list[tuple[str, tuple[float, float, float, float], float]]
```

**Input:**
- `png_bytes`: raw PNG bytes (already decoded from the request's base64 by the caller;
  `run_ocr` itself decodes PNG→RGB via Pillow, not from base64).
- `device_pixel_ratio`: accepted but **not used to scale anything inside `run_ocr`** — boxes
  are returned in the PNG's own native pixel space; the DPR is documented as "for the
  caller's bookkeeping" only. (Not dead code to remove — a contract detail to preserve.)

**Internal steps** (what a replacement must reproduce, not just "OCR the image"):
1. Decode PNG → PIL RGB image. Decode failure → `OcrUnavailable`.
2. Downscale so the longer side is ≤ `_MAX_SIDE = 2048` (aspect-preserving `Image.resize`).
   Boxes are returned in **original** (pre-downscale) pixel space — the inverse scale factor
   is applied per-box before returning.
3. Run RapidOCR's full pipeline (this one call does detect → angle-classify → recognize; all
   three ONNX models under the hood: `ch_PP-OCRv4_det_infer.onnx`,
   `ch_ppocr_mobile_v2.0_cls_infer.onnx`, `ch_PP-OCRv4_rec_infer.onnx`).
4. Per detected line: take the 4-point polygon RapidOCR returns, compute its **axis-aligned
   bounding box** (`min/max` of the 4 x's and y's) — the polygon's rotation/skew is discarded,
   only the AABB survives into the contract. Undo the downscale on that AABB.
5. Score is clamped to `[0, 1]` (`max(0.0, min(1.0, float(score)))`).

**Output:** `[(text: str, (x, y, w, h): tuple[float,float,float,float], score: float), ...]`
— one entry per detected+recognized text line, in RapidOCR's own return order (not
re-sorted by position). `text` is the recognizer's decoded string (used only for the PII
scan inside `/analyze/scene`; `/analyze/ocr`'s own `OcrResult` never returns `text` in the
line objects the extension consumes elsewhere — see `analyzer.py`'s `OcrLine` model, which
drops `text` from the wire response for `/analyze/scene`'s `SceneLine` but keeps it internal
to the scan-and-classify step).

**Error contract:** `OcrUnavailable(RuntimeError)` on:
- `rapidocr_onnxruntime` import/init failure (native deps missing) — first call only; the
  engine is a lazy singleton (`_get_engine()`, thread-locked), so a working engine survives
  across calls even if a later transient error occurs elsewhere.
- `numpy`/`PIL` import failure.
- Undecodable PNG.

Every caller maps `OcrUnavailable` → HTTP 503 (`{'error': 'ocr engine unavailable'}` for
`/analyze/ocr`; the same 503 short-circuits the whole `/analyze/scene` call too — a broken
OCR engine currently fails the ENTIRE scene, not just the OCR-derived redactions). **This is
a fail-closed contract an in-browser replacement must preserve**: an OCR failure must not
silently degrade to "0 lines found."

**Downstream consumers of the output shape** (what would break if the shape changed):
- `server/analyzer.py`'s `/analyze/scene` handler: iterates `(text, box, _score)`, runs
  `scan(text)` (Presidio + secrets) per line, appends `box` to `redactions` when the line is
  sensitive. `_score` is read but discarded (`_` prefix) — RapidOCR's own confidence is not
  currently forwarded to any output field.
- `server/span_reconstruct.py`'s `Run`/`reconstruct_spans`: consumes the SAME `(x, y, w, h)`
  boxes (not the raw RapidOCR polygons) to merge spatially-adjacent lines into candidate
  spans for split-value PII recovery (e.g. `karan.mehta3@` + `testcorp-3.test`). **A
  replacement detector must produce compatible axis-aligned boxes in the same coordinate
  space**, or `span_reconstruct.py`'s adjacency heuristics (line-overlap ratio, gap-vs-height
  ratio) silently stop firing.

---

## 2. Face detection — `server/faces.py` `detect_faces()`

**Call sites (updated after Task 5's OCR wiring):** `server/analyzer.py`'s `/analyze/scene`
handler (unconditionally after the OCR loop, on the SAME already-decoded PNG bytes), AND the new
`/analyze/faces-only` handler (added in Task 5 so `CLIENT_OCR_ENABLED` could move OCR client-side
without dropping face redaction — see the Task 5 section below) — same function, same
partial-failure semantics, called from two places now instead of one.

**Signature:**
```python
def detect_faces(png_bytes: bytes, device_pixel_ratio: float = 1.0) \
    -> list[tuple[float, float, float, float, float]]
```

**Model:** YuNet (`face_detection_yunet_2023mar.onnx`, OpenCV Zoo, MIT, ~228 KB), loaded via
**OpenCV's own dedicated wrapper** `cv2.FaceDetectorYN_create(model_path, '', (0,0),
score_threshold=0.7, nms_threshold=0.3, top_k=200)`. This is the load-bearing detail for a
browser port: OpenCV's C++ implementation does YuNet's anchor decoding and non-max
suppression internally — `server/faces.py` never sees raw model output, only the already
NMS'd, already-decoded `(x, y, w, h, [5×2 landmarks], score)` rows `cv2`'s `.detect()`
returns. **A raw ONNX Runtime (no OpenCV) port must reimplement YuNet's anchor decode + NMS
in JS from scratch** — this is not present anywhere in this repo today and is not a small
step; flag it explicitly when reached in the per-capability sequence.

**Internal steps:**
1. `cv2.imdecode` PNG bytes → BGR (YuNet's expected channel order — **not** RGB).
2. Downscale so the longer side is ≤ `_MAX_SIDE = 2048` (same guard as OCR, separate
   constant, currently duplicated rather than shared).
3. `det.setInputSize((w, h))` — YuNet needs an explicit per-call input size (no fixed input
   shape); `det.detect(img)`.
4. Per detected row: take **only** `row[0..3]` (box) and `row[-1]` (score). The 10 landmark
   values (5 keypoints × 2 coords) are read from the row but never stored, logged, or
   returned — this is a deliberate, documented scope boundary (detection only, never
   recognition/identification), not an oversight to "restore."
5. Filter: `score < 0.7` (redundant with `score_threshold` but re-checked explicitly) OR
   `bw <= 1` OR `bh <= 1` → dropped.
6. Clamp `x, y >= 0`, undo the downscale.

**Output:** `[(x, y, w, h, score), ...]` in the PNG's own native pixel space (same convention
as OCR boxes). Order is whatever `cv2`'s `.detect()` returns (not sorted).

**Error contract:** `FacesUnavailable(RuntimeError)` on:
- `cv2` import failure, model file missing (`_MODEL_PATH.exists()` check), or any
  `FaceDetectorYN_create`/`setInputSize`/`.detect()` exception.
- Undecodable PNG (`cv2.imdecode` returning `None`).

**This is the ONE capability whose failure is explicitly, deliberately partial** (unlike OCR):
`/analyze/scene` catches `FacesUnavailable` and sets `faceDetection: 'unavailable'`,
`faces: []`, `faceEngine: None` — **but still returns the OCR/PII results**, HTTP 200, not a
503. A replacement must preserve this exact asymmetry: OCR/PII failing closes the whole
scene; face detection failing withholds only the face category.

**Downstream consumers:**
- `server/analyzer.py`: appends each face box straight into the SAME `redactions` list OCR
  lines feed (`SceneFace(box=..., score=...)` in the response, plus the raw tuple into
  `redactions`) — one shared masking list, one shared fail-closed enforcement, by design.
- `extension/analyzer-io.ts`'s `SceneAnalysis.faces`/`faceDetection`/`faceEngine` — consumed
  by `planner-gate.ts`'s audit (`faceRegionCount`, shown as its own labelled line, never
  merged into the PII-text count) and the popup/side-panel "view sanitized payload" panels.

---

## 3. PII / content classification — `server/pii.py` `analyze_pii()` (+ `server/secrets.py`, `server/pii_india.py`)

**Call site:** `server/analyzer.py`'s `scan(text)` closure inside `/analyze/scene` (called
per OCR line, per reconstructed span, per DOM `texts[]` entry); also directly via
`POST /analyze/pii` and `POST /analyze/field-value`.

**Signature:**
```python
def analyze_pii(text: str, min_score: float = 0.35, redactable_only: bool = False) \
    -> list[tuple[str, int, int, float]]  # (entity_type, start, end, score)
```

**This is NOT an ONNX model.** The engine is `presidio_analyzer.AnalyzerEngine` wired to a
**spaCy pipeline** (`en_core_web_lg`, a ~587 MB pip package — dependency parser + NER +
tagger + vectors, spaCy's own `.pth`/binary weight format, not ONNX) plus a **registry of
regex/checksum pattern recognizers** layered on top:

- `DEFAULT_ENTITIES` (13 types: `PERSON, EMAIL_ADDRESS, PHONE_NUMBER, CREDIT_CARD, IBAN_CODE,
  IP_ADDRESS, LOCATION, DATE_TIME, US_SSN, CRYPTO, URL, MEDICAL_LICENSE, NRP,
  STREET_ADDRESS`) — the first several (`PERSON`, `LOCATION`, `NRP`, `DATE_TIME`) come from
  spaCy's **statistical NER model**, not a pattern; the rest are Presidio's built-in regex
  recognizers.
- `INDIA_ENTITIES` (7 types: `IN_AADHAAR, IN_PAN, IN_GST, IN_IFSC, IN_MOBILE, IN_VOTER,
  IN_PASSPORT`) — **pure regex + checksum** (`server/pii_india.py`; Aadhaar's Verhoeff
  checksum is hand-implemented arithmetic, ~20 lines, trivially portable to JS as-is), plus
  two generic gap-filler patterns (a permissive EMAIL regex, a STREET_ADDRESS regex) that
  exist specifically because Presidio's own defaults under-matched on this project's fixture
  set (the historical `email-tuning-04` leak).
- `REDACTABLE_TYPES` (a `redactable_only=True` filter): drops `DATE_TIME`, `URL`, `NRP` from
  the *masking* decision (still recognised/returned by the plain `/analyze/pii` call) —
  over-masking benign copy was the reason for this filter.

**`server/secrets.py`** (57 lines, separate from `analyze_pii`, always run alongside it in
`scan()`): regex-shaped secret detectors (`github_pat`, `aws_access_key_id`, `jwt`, etc.) plus
a Shannon-entropy heuristic for high-entropy strings — **also pure regex + arithmetic, zero
ML dependency.**

**Output:** spans sorted by `(start, -score)`, scores are **heuristic weights, not
probabilities** (explicitly documented — a regex hit scores 0.6–1.0 by checksum-pass/fail, an
NER hit is spaCy's own confidence number) — this matters for parity comparison: a
"reasonably close" score on a client-side NER replacement is not comparable index-for-index
against Presidio's number, only the **entity_type + span** boundaries are a meaningful parity
target, and even those only for the regex-backed entity types where behavior is
deterministic.

**Error contract:** `PiiUnavailable(RuntimeError)` on spaCy/Presidio import or model-load
failure (lazy singleton, same pattern as OCR/faces). `/analyze/scene` treats this the same
as OCR — a 503 that fails the WHOLE scene, not a partial category withhold.

**This is the capability where "reuse the existing model, don't retrain" does not apply as
stated** — there is no ONNX file to reuse; **spaCy's `en_core_web_lg` has no supported
ONNX/WebGPU-runnable export path** that reproduces this NER behavior. The regex/checksum
half (India entities, secrets, the two generic gap-fillers) is a straightforward, low-risk JS
port with **no runtime dependency at all**, let alone ONNX Runtime Web. The NER half
(`PERSON`, `LOCATION`, `NRP`, `DATE_TIME` detection from spaCy) is the one sub-capability
that will need either (a) a genuinely different browser-runnable model (a small
transformer-based token-classification ONNX export, e.g. a distilled NER model converted via
`optimum`/`transformers.js`'s own conversion path — NOT the existing spaCy weights), or (b) a
narrower, rule-based fallback for name/location detection that accepts lower recall than
spaCy's statistical model. **This will be reported explicitly, per your instruction, when
this capability's step 3 (load an existing model) is reached** — the honest answer is likely
"no existing model to load; a different model must be selected," which is exactly the
stop-and-report case you specified.

**Downstream consumers of the output shape:**
- `server/analyzer.py`'s `scan()`: takes only `entity_type` (as a `set[str]`, sorted) from
  each span for the wire response — **span offsets and per-entity scores never leave this
  server**; the extension only ever sees which entity-type strings were found, per OCR
  line/span/text index. This significantly lowers the parity bar for span *positions* (they
  never reach the extension) but raises it for entity-type *recall* (a missed span there is
  invisible upstream, since the type set is all that's forwarded).
- `extension/field-signals.ts`'s `contentEvidenceToSensitivity` — maps entity-type strings
  (via `/analyze/field-value`) to the `CRITICAL_ENTITIES`/`HIGH_ENTITIES`/`LOW_ENTITIES`
  tables that feed Signal 2 of the sensitivity cascade. A parity check for this capability
  must be entity-type-set equality per test text, not per-span or per-score.

---

## Summary table

| Capability | Model format | Already client-side today? | Reuse path |
|---|---|---|---|
| OCR detect+recognize | ONNX (PP-OCRv4 det/rec + cls) | Recognizer: **yes** (preview only). Detector: yes, in a Node/Playwright eval harness, not shipped. | Direct reuse of vendored `.onnx` files; wire detector into the shipped pipeline. |
| Face detection | ONNX (YuNet) | No | Model reusable; **OpenCV's YuNet decode/NMS has no existing JS port in this repo** — must be written. |
| PII — regex/checksum (India entities, secrets, email/address gap-fillers) | None (pure code) | No | Direct line-for-line port to TypeScript, zero new runtime. |
| PII — NER (`PERSON`, `LOCATION`, `NRP`, `DATE_TIME`) | spaCy binary (`en_core_web_lg`) | No | **No existing ONNX model to reuse** — a different, browser-runnable NER model must be selected and evaluated fresh; report this explicitly per instruction. |

This document changes no behavior. Task 2 (feature-flagged client-side scaffold, defaulted
OFF) is the next, separate step, scoped to OCR only per the requested one-capability-at-a-time
sequence.

---

## OCR migration progress (Tasks 2-4)

**Task 2 — scaffold, flag OFF by default:** `extension/client-ocr.ts` (new file) +
`CLIENT_OCR_ENABLED` (`extension/global.d.ts`) + `BUILD_CLIENT_OCR=1` (`scripts/
build-privacy-agent.mjs`). Imported by nothing in the real pipeline; builds its own isolated
`client-ocr.js` entry point only when the flag is on. Verified: `npm run typecheck` clean;
flag-OFF build byte-identical to pre-Task-2 `dist/` (no new files, every existing output
unchanged); flag-ON build adds only `client-ocr.js` + 2 vendor files, every other output file
still byte-identical to flag-OFF. Full suite green with flag OFF (default): 282/282 vitest,
169/169 pytest, 59/61 e2e non-vlm (1 pre-existing flaky timing test unrelated to any file this
task touched, 1 skipped) — zero regression from baseline.

**Task 3 — one dummy inference, isolated:** `scripts/client-ocr-smoke.mjs` loads the flag-ON
build as a real unpacked extension (Playwright, headless Chromium), calls
`createClientOcrSessions()`, and runs one dummy zero-tensor forward pass through each model.
First run succeeded: detector session created on `webgpu`, ran in 1667ms, output shape
`[1,1,32,32]` (correct probability-map shape); recognizer fell back to `wasm`, ran in 138.5ms,
output shape `[1,40,6625]` (correct CTC-logits shape). Both match the real contracts in
`extension/vision.ts`/`recognize.ts` exactly.

**Initial environment finding (superseded by Task 4.5 below):** repeated runs of the smoke test
and the Task 4 parity harness initially hung headless Chromium indefinitely during
`onnxruntime-web`'s WebGPU session-create call. At the time this was written up as unexplained
sandbox/adapter flakiness and worked around by forcing `wasm`. Task 4.5 (below) found and fixed
the actual root cause; the wasm-forcing workaround is no longer needed and Task 4's real numbers
(with genuine WebGPU) are reported in the Task 4.5 section.

**Task 4 — fixture parity vs. the frozen baseline:** `scripts/client-ocr-parity.mjs` re-runs
`scripts/phase2/detect.mjs`'s exact algorithm (identical preprocessing, connected-components,
CTC decode, classify/merge/annex passes — copied verbatim, not reimplemented) across all 44
frozen fixtures (`fixtures/phase2/manifest.json`), with the ONE substitution being session
creation: `client-ocr.ts`'s runtime instead of a directly-created Node-side `wasm`-only session.

Result, per-fixture, no averaging: **44/44 fixtures matched the frozen baseline
(`fixtures/phase2/results/pipeline-output.json`) exactly** — identical recognized text sets and
identical `maskedRegionCount` on every single fixture, zero mismatches, confirmed stable across
3 independent full runs (see Task 4.5). Full output: `fixtures/phase2/results/client-ocr-parity.json`.

---

## Task 4.5 — characterizing and fixing the WebGPU hang before Task 5

Task 4's parity run initially hit a hang and worked around it by forcing WASM. Per instruction,
this was investigated properly before proceeding to wiring anything into the real pipeline,
rather than carrying an unexplained intermittent failure into a user-facing path behind a flag.

**Reproduce and isolate.** Five purpose-built repro scripts, 40+ controlled trials total,
narrowed the trigger precisely:
- Sequential `createSession` calls (detector, then recognizer, each awaited before the next
  starts): **12/12 clean**, ~800-1050ms create + ~440-570ms cold / ~10-20ms warm `run()`.
- Concurrent `Promise.all` of two bare (unwrapped) `InferenceSession.create(..., {executionProviders:['webgpu']})`
  calls, awaited directly: **8/8 clean** — the loser rejects fast (~1-1.3s) with a clear, specific
  error: `"another WebGPU EP inference session is being created"` (thrown from
  `ort-wasm-simd-threaded.asyncify.mjs`'s `webgpuRegisterDevice`).
- Concurrent `Promise.all` of two bare **wasm**-forced creates (control, no WebGPU involved):
  **8/8 clean** — rules out concurrency itself as the problem.
- The *individual*-await version of the detector/recognizer pair (no `Promise.race` timeout
  wrapper, each `await`ed and its rejection handled in place): **6/6 clean**, same fast clean
  rejection + wasm fallback, ~1-1.2s total.
- The **exact** shape `createClientOcrSessions()` used before this fix — `Promise.all` of two
  `Promise.race([create, timeout])`-wrapped calls: **6/6 hung**, every time, indefinitely.

Trigger isolated precisely: not WebGPU itself, not concurrency itself, not any specific input
shape or a warm-up/leak effect (hangs occurred on the very first call, trial 0, every time) —
specifically the combination of *concurrent* WebGPU session creation *wrapped in* an added
`Promise.race`/`setTimeout` layer per call.

**Root cause category: (b), a resource-cleanup/synchronization bug in `client-ocr.ts` itself —
not (a) an ONNX Runtime Web/WebGPU architecture limitation, and not (c) a browser/hardware driver
issue.** Evidence against (a)/(c): the bare ONNX Runtime Web API handles two concurrent WebGPU
`createSession` calls correctly and quickly on this exact machine/browser/model pair (8/8 and
6/6 clean across two different unwrapped-concurrent variants) — it has a real single-flight
guard (`webgpuRegisterDevice`) and reports a specific, documented error when violated, which is
normal, intentional backend behavior, not a bug in ONNX Runtime Web. The hang appeared **only**
when this code added its own `Promise.race([create, timeout])` wrapper around each concurrent
call — extra promise layers changed the microtask scheduling around the two device-registration
attempts such that the loser's internal lock-wait never resolved (neither settling nor timing
out), instead of the clean rejection the bare API produces. That is a bug in how this file called
the API, fully reproducible on demand (100% hang rate on the exact shape, 100% clean on every
other shape tried), with no hardware/driver dependency implicated.

**Mitigation: fixed the actual bug, per the decision tree for category (b).** `client-ocr.ts`'s
`createClientOcrSessions()` now creates the detector and recognizer sessions **sequentially**
instead of concurrently (`extension/client-ocr.ts`, `createSession`/`createClientOcrSessions`) —
eliminating the race that only existed to save at most ~1 second of session-creation time, which
is not worth reintroducing a real hang risk for. The bare rejection path (a second concurrent
webgpu create failing with "another session is being created") was already proven fast and
clean without a timeout wrapper, so removing the wrapper is not a loss of robustness — the
`Promise.race`/timeout it added was the source of the bug, not a needed safety net. No
timeout-based fallback-masking was added, since the task's own guidance is explicit that a
category-(b) finding should be fixed, not papered over.

**Regression test:** `tests/e2e/client-ocr.spec.ts` (new, tagged `@client-ocr`, self-skips
cleanly if no `BUILD_CLIENT_OCR=1` build is present at `E2E_CLIENT_OCR_EXT_DIR`/
`dist-client-ocr-e2e` — not part of the default suite, same discipline as the existing `@vlm`
tests). Two tests: one calling `createClientOcrSessions()` once and asserting it completes well
inside a bound (would have hung indefinitely pre-fix — 6/6 reproduced), one calling it 5x in a
row in the same page to catch a reintroduced leak/slowdown. Both pass against the fixed code:
2/2 passed, ~3.2s and ~4.3s respectively, both sessions landing on `webgpu`.

**Re-ran Task 4's parity eval with the fix in place, using REAL WebGPU (not the wasm-forced
workaround)** — `scripts/client-ocr-parity.mjs`'s `FORCE_WASM_ONLY` flag reverted to `false`,
the `--disable-webgpu` Chromium arg removed. Ran **three independent full 44-fixture passes**
to confirm stability, not just one lucky run:

| Run | Fixtures matched | Detector EP | Recognizer EP | Fallback rate | Avg detect ms | Avg recognize ms |
|---|---|---|---|---|---|---|
| 1 | 44/44 | webgpu | webgpu | 0% | 84.4 | 92.4 |
| 2 | 44/44 | webgpu | webgpu | 0% | 76.0 | 93.9 |
| 3 (committed) | 44/44 | webgpu | webgpu | 0% | 70.7 | 95.6 |

**44/44 parity held on every run, with both models genuinely executing on WebGPU, zero
fallback-to-wasm events across all three runs.** Latency is now faster than the earlier
wasm-forced numbers (detect ~199ms → ~70-84ms, recognize ~135ms → ~92-96ms), consistent with
WebGPU being genuinely faster than WASM for this workload once the concurrency bug stopped
silently forcing wasm-only operation. `fixtures/phase2/results/client-ocr-parity.json` holds
run 3's output.

This resource-utilization/latency signal matters for the later gate: **the fallback rate is
0%, not high** — so nothing downstream (Step 7's resource-utilization report, Step 8's
end-to-end latency re-measurement) needs to account for a wasm-dominant real-world path; the
webgpu path is what actually runs, consistently, once used correctly.

**Gate check (per the migration's own rule — do not proceed past OCR until flag-ON numbers
don't regress):** parity is 44/44 exact match on every run, zero leakage-relevant discrepancy,
latency at or better than the frozen baseline, WebGPU used with 0% fallback and zero hangs
across the fix-validation runs. OCR clears the gate.

---

## Task 5 — wiring client-ocr.ts into the real extension pipeline

**Architecture decision.** `/analyze/scene` (the ONE real call site, `analyzer-io.ts`'s
`analyzeScene()`, called from both `planner-gate.ts` and `scan.ts`) does OCR + PII/secrets scan
+ face detection in one server call, and by design never returns raw OCR text to the client
(`SceneLine`: "NO recognised text is returned"). Moving OCR client-side means recognised text
now exists in the extension process and needs somewhere to go for PII/secrets scanning (not
migrated yet), AND face detection is not migrated either — a naive swap would silently drop
face redaction behind the flag. Decided: keep both server-side capabilities working exactly as
today, called ALONGSIDE the new client-side OCR path, not replaced by it:
- **New endpoint `/analyze/scene-text-only`** (`server/analyzer.py`): takes client-recognised
  `(text, box)` lines (+ plain `texts`, same as `/scene`), runs the EXACT SAME PII/secrets scan
  + span-reconstruction pass as `/scene` (refactored into a shared `_scan_ocr_lines()` helper so
  the two endpoints cannot drift), returns the same `SceneResult` shape with
  `ocrEngine: 'client-ocr-onnxruntime-web'`. Never receives an image. Never does face detection
  (`faces: []`, `faceDetection: 'ok'` meaning "not attempted", `faceEngine: null`).
- **New endpoint `/analyze/faces-only`** (`server/analyzer.py`): image in, face boxes out,
  nothing else — the exact same YuNet call and partial-failure semantics `/scene` already had.
  Called ALONGSIDE `/analyze/scene-text-only` when the flag is on, so turning on client-side OCR
  does not touch the face-redaction guarantee at all.
- `server/test_analyze_scene.py`: 14 new tests for both endpoints (redaction-boxing, split-value
  span reconstruction, texts-only scanning, parity with `/scene` on identical text, partial
  face-detector failure, bad-body rejection, loopback-only) — 32/32 pass, plus all 18
  pre-existing `/scene` tests still pass unchanged (the refactor is behavior-preserving).

**Client-side pipeline (`extension/client-ocr.ts`).** Added `runClientOcr(screenshotDataUrl,
sessions) -> [{text, box}]`: the real detect→recognize pipeline against a FULL screenshot, pure
vision (no DOM assistance, unlike `scripts/phase2/detect.mjs`'s eval-harness technique) —
mirrors `server/ocr.py`'s `run_ocr()` shape exactly (whole-image detector → connected components
→ per-component recognizer crop → CTC decode). `connectedComponents`/`expandBox` ported
verbatim from `scripts/phase2/geometry.mjs` (pure, dependency-free); CTC decode reuses the
existing, already-in-production algorithm.

**Extraction: `extension/ctc-decode.ts` (new file).** `ctcGreedyDecode`/`loadDictionary` were
defined inside `recognize.ts`, which unconditionally imports `onnxruntime-web/wasm` at module
top level with import-time side effects (`ort.env.wasm.*` assignments). Importing anything from
`recognize.ts` into `client-ocr.ts` would have dragged that unconditional import into every
entry point that reaches `analyzeScene()` (`background.ts` via `scan.ts`, `sidepanel.ts`),
breaking the flag-OFF byte-identical guarantee even with `CLIENT_OCR_ENABLED` false. Extracted
the pure decode logic into its own dependency-free module; `recognize.ts` now re-exports from it
for full backward compatibility (nothing else changes).

**Wiring (`extension/analyzer-io.ts`).** `analyzeScene()` is now a thin dispatcher:
`CLIENT_OCR_ENABLED` false (every normal/e2e/release build) → `analyzeSceneServer()`, the
ORIGINAL, byte-for-byte-unchanged `/analyze/scene` call. `CLIENT_OCR_ENABLED` true →
`analyzeSceneClientOcr()`: runs `client-ocr.ts`'s detect+recognize, POSTs the recognised lines
to `/analyze/scene-text-only`, calls `/analyze/faces-only` with the image IN PARALLEL
(`Promise.all`), merges both into the same `SceneAnalysis` shape every downstream consumer
(`planner-gate.ts`, `scan.ts`, the popup's audit panel) already expects — zero changes needed
anywhere downstream of `analyzeScene()`. Fails soft to `null` at every step (client OCR throws,
either fetch fails, bad shape), same fail-soft contract the server path already had; the ORIGINAL
`analyzeScene`/`analyzeSceneClientOcr` function is exported specifically so `client-ocr.ts`'s
session is always released via `finally`, even on a downstream failure.

**Verification, flag OFF (default) — must stay byte-for-byte identical:**
- `npm run typecheck`: clean.
- `npx vitest run`: **287/287** (282 baseline + 5 new: `tests/analyzer-io-client-ocr.test.ts`,
  unit-testing `analyzeSceneClientOcr()`'s orchestration directly — mocking `client-ocr.ts` and
  `fetch` since vitest has no esbuild `define`/WebGPU/chrome.runtime environment to run the real
  thing in. Covers: recognised text (not the image) goes to scene-text-only while the image goes
  to faces-only; both merge into one result; the OCR session is released even when the text-scan
  call fails; client-OCR-throws resolves to null WITHOUT ever calling the network; a face-only
  failure doesn't block the text/PII result; a text-only call never touches client OCR or faces-only.
- `.venv/Scripts/python.exe -m pytest server/`: **169/169** (unchanged).
- `.venv-analyzer/Scripts/python.exe -m pytest server/`: **236/236** (unchanged, includes the
  32 new/updated `/analyze/scene-text-only` + `/analyze/faces-only` tests).
- Full e2e sweep (`--grep-invert @vlm`): **59/61 passed**, 1 pre-existing flaky timing test
  (unrelated to any file this task touched), 1 skipped — matches the established baseline
  exactly, zero new regressions.
- Bundle sizes confirmed unchanged flag-OFF (`background.js` 156163 bytes, `popup.js` 91565,
  `sidepanel.js` 12829 — identical to every prior flag-OFF measurement this migration has taken).

**Verification, flag ON:**
- Build succeeds; every entry point that reaches `analyzeScene()` now bundles the real
  `onnxruntime-web/webgpu` runtime (expected, since flag-ON genuinely needs it there):
  `background.js` 156kb→338kb, `popup.js` 92kb→272kb, `sidepanel.js` 13kb→194kb,
  plus the existing isolated `client-ocr.js` (177kb).
- `tests/e2e/client-ocr.spec.ts` (tagged `@client-ocr`, self-skips without a flag-ON build): 3
  tests, all passing against a fresh flag-ON build —
  (1) `createClientOcrSessions()` completes without hanging (regression guard for Task 4.5's
  fix), (2) stable across 5 repeated calls in one page (no leak-driven slowdown), (3) **new**:
  `runClientOcr()` — the actual Task 5 pipeline function, not just session creation — recognises
  real, non-empty text from a real frozen fixture screenshot (`address-tuning-00.png`) inside a
  real extension page, closing the gap between "sessions load" and "the OCR pipeline itself
  works" that Task 4's Node-side parity script alone didn't cover for `client-ocr.ts`'s own
  exported function.

**What flag-ON changes, precisely:** OCR + PII/secrets scanning move to the browser
(`runClientOcr()` + `/analyze/scene-text-only`); face detection stays exactly where it was
(`/analyze/faces-only`, same YuNet call, same partial-failure semantics) — the redaction
guarantee for faces is unchanged either way. `analyzeScene()`'s return shape, and everything
built on top of it, is unchanged in both modes.

---

## Task 5.5 — end-to-end redaction-leakage parity (a real regression found and fixed)

Task 5 confirmed correct text recognition and byte-identical flag-OFF behavior, but had NOT
confirmed the full downstream pipeline's actual leakage number end-to-end. This was checked
before Task 6, per instruction, with a new harness (`scripts/client-ocr-leakage-eval.mjs`) that
drives the REAL merged pipeline against all 57 ground-truth regions across the 44 frozen
fixtures — a real running analyzer service (`node scripts/analyzer.mjs up`), the real
`/analyze/scene` call for flag-OFF, and the real `analyzeSceneClientOcr()` path (actual
`client-ocr.ts` `runClientOcr()` inference, actual `/analyze/scene-text-only` +
`/analyze/faces-only` calls) for flag-ON — then re-checks ground-truth pixel coverage against
the FINAL redacted image using `extension/redact-canvas.ts`'s own exact draw logic
(`MASK_MARGIN_PX=10` grown on top of the analyzer's `redactions`), independent of either path's
self-reported claims, the same rigor `scripts/phase2/evaluate.mjs` uses.

**First run found a real, reproducible regression, not a fluke:**

| | Exposed / 43 required regions |
|---|---|
| Flag OFF (real `/analyze/scene`) | 0/43 |
| Flag ON, run 1 | 2/43 — `email-tuning-04`, `email-holdout-06` |
| Flag ON, run 2 | 2/43 — same two, identical |
| Flag ON, run 3 | 2/43 — same two, identical |

Consistent across all 3 runs (not a lucky/unlucky pass) — a genuine, deterministic gap.

**Root cause, isolated the same way as Task 4.5's WebGPU hang** (compare exact inputs/outputs
between the working and failing path, don't guess): for both leaking fixtures, the client-side
detector fragmented or entirely dropped the email line (`email-tuning-04`: split into
`"divya.n"` + `"mail-4.test"` with the whole middle missing; `email-holdout-06`: only the word
`"test"` detected, nothing else) while the SAME `.onnx` detector weights, called server-side via
RapidOCR, found the FULL email as one clean box (`[21,25,151,17]`) and redacted it correctly.
Same model, different preprocessing/postprocessing code around it — traced to
`.venv-analyzer/Lib/site-packages/rapidocr_onnxruntime`'s actual shipped `config.yaml`
(read directly, not assumed) versus what `client-ocr.ts`'s `runClientOcr()` was doing:

| Parameter | `client-ocr.ts` before the fix | RapidOCR's REAL config | Effect of the mismatch |
|---|---|---|---|
| Detector mean/std | `[0.485,0.456,0.406]` / `[0.229,0.224,0.225]` (ImageNet) | `[0.5,0.5,0.5]` / `[0.5,0.5,0.5]` | Wrong pixel normalization degrades the probability map, especially for smaller/tighter text |
| Resize policy | max side 640, downscale-only | `limit_side_len: 736`, `limit_type: min` (upscale small images so the SHORTER side is >= 736) | Small screenshots ran at a much lower effective resolution than the server path |
| Box-level score filter | none | `box_thresh: 0.5` (mean probability inside the box) | No equivalent — this alone wasn't the leak cause but was a missing safeguard |
| Box expansion | flat `+10px` margin (`expandBox`) | `unclip_ratio: 1.6`, a perimeter/area-proportional geometric offset (DB's `unclip()`) | A flat margin under-expands a long, thin line (an email address) relative to the real algorithm — the concrete mechanism that let the server-side box stay ONE contiguous region while the client-side one fragmented |

**This is category (b): an integration/reimplementation gap, not a genuine model-accuracy
limitation.** The evidence: identical model weights (SHA256-confirmed since Task 1), and the
server-side path — using those same weights with RapidOCR's real config — detects the exact
same text correctly. `models/README.md`'s documented detector preprocessing (ImageNet mean/std,
max-640) was written for `vision.ts`'s original Phase-1 coarse "is there text at all" presence
gate and was never validated against RapidOCR's actual running config before this migration
reused it for real box-extraction — that assumption, carried over silently, is the actual bug.

**Fix (`extension/client-ocr.ts`):** corrected `DETECT_MEAN`/`DETECT_STD` to `[0.5,0.5,0.5]`,
corrected the resize policy to `limit_side_len=736`/`limit_type=min` (upscale-to-shortest-side),
added `boxMeanScore()` + `BOX_SCORE_THRESHOLD=0.5` (RapidOCR's `box_score_fast`, applied before
unclip, matching `DBPostProcess`'s own order), and replaced the flat-margin `expandBox` with
`unclipBox()` — `offset = area * 1.6 / perimeter` applied to all 4 sides, the same formula
`DBPostProcess.unclip()` uses (axis-aligned approximation, no rotated-polygon `pyclipper` port,
matching the same simplification `scripts/phase2/geometry.mjs`'s own header already documents
for this fixture set, which has no rotated text).

**Re-ran the SAME end-to-end harness with the fix in place, 3 runs, per the established
repeatability standard:**

| | Exposed / 43 |
|---|---|
| Flag OFF | 0/43 |
| Flag ON, run 1 | **0/43** |
| Flag ON, run 2 | **0/43** |
| Flag ON, run 3 | **0/43** |

Zero new leaks, zero regressions, matching flag-OFF exactly, stable across all 3 runs. Full
output: `fixtures/phase2/results/client-ocr-leakage-eval.json`.

**Correction to Task 4's own parity claim, found while investigating this:** Task 4's
`scripts/client-ocr-parity.mjs` does NOT call `client-ocr.ts`'s real `runClientOcr()` — it
independently reimplements its own detect+recognize logic (still using the OLD, now-known-wrong
preprocessing constants) inline, and additionally uses DOM structural text boxes as its primary
region source (mirroring `scripts/phase2/detect.mjs`'s eval-harness technique), not pure
vision-based detection. Its "44/44 exact match" was real but was validating a *different,
parallel* code path, not the actual shipped `runClientOcr()` function — it never exercised the
pure-vision detection surface that this task's regression lived in. `client-ocr-parity.mjs` is
left as-is (not deleted; still a valid recognizer/CTC-decode check against DOM-known boxes) but
should not be read as end-to-end validation of `runClientOcr()`'s detection accuracy — Task 5.5's
`scripts/client-ocr-leakage-eval.mjs`, which exercises the real function against the real merged
pipeline, is the authoritative check for that going forward.

**Gate check:** flag-ON now reproduces flag-OFF's leakage numbers exactly (0/43, 3/3 stable
runs) through the complete real pipeline (client OCR → PII/secrets scan + span reconstruction →
face detection, merged). OCR clears the Task 5.5 gate.

---

## Task 6 — OCR capability gate: CLOSED

Per the migration's own rule ("do not proceed to the next capability until the current one's
flag-ON numbers are reported and don't regress meaningfully from baseline"): OCR's flag-ON
numbers are reported (Task 5.5, immediately above) and show **zero regression** — 0/43 exposed
required regions, identical to flag-OFF, confirmed stable across 3 independent runs, through the
real merged pipeline end to end. The one regression that DID appear during verification (2/43)
was root-caused, fixed, and re-verified back to 0/43 before this gate was considered closed —
nothing was averaged away or waved through.

**OCR is done as a capability**, in the sense this migration defined it: client-side detect +
recognize genuinely running in-browser (`extension/client-ocr.ts`), wired into the real pipeline
behind `CLIENT_OCR_ENABLED` (`extension/analyzer-io.ts`), flag-OFF byte-identical to the original
behavior, flag-ON reproducing the established redaction-leakage baseline exactly, with automatic
WebGPU-then-WASM fallback (Task 4.5) and a real end-to-end leakage check (Task 5.5) covering it.

**Proceeding to face detection's own Task 1** (documentation only, no code changes) next.

---

Not yet done for OCR: Step 7 (resource utilization — memory/CPU/GPU/bundle size, now measurable
given flag-ON's real bundle deltas above), Step 8 (end-to-end latency re-measurement with the
flag on), Step 9 (architecture description update) — these are listed as migration-wide steps
that come after ALL THREE capabilities are migrated, per the original task ordering, not
per-capability gates; they follow face detection and PII/content classification's own Task 1-6
sequences below.

---

## Face detection — Task 1 (documentation only, no code changes)

Section 2 above (written at the very start of this migration) already covers `detect_faces()`'s
Python-side calling contract in full: signature, internal steps, error contract, the
`FacesUnavailable` partial-failure asymmetry, and downstream consumers (updated just above for
Task 5's new `/analyze/faces-only` call site). This section adds what's needed to actually scope
the browser-side work: the raw ONNX model's real input/output contract, inspected directly
(not assumed), since `cv2.FaceDetectorYN` hides all of this inside OpenCV's C++ implementation.

**Raw model I/O** (`models/face_detection_yunet_2023mar.onnx`, loaded directly via
`onnxruntime` in `.venv-analyzer` and inspected with a dummy zero-input inference — the same
"confirmed by actually loading the model" discipline `models/README.md` already uses for the
OCR models):

```
INPUT  input   [1, 3, 640, 640]  float32
OUTPUT cls_8   [1, 6400, 1]   OUTPUT obj_8   [1, 6400, 1]   OUTPUT bbox_8   [1, 6400, 4]   OUTPUT kps_8   [1, 6400, 10]
OUTPUT cls_16  [1, 1600, 1]   OUTPUT obj_16  [1, 1600, 1]   OUTPUT bbox_16  [1, 1600, 4]   OUTPUT kps_16  [1, 1600, 10]
OUTPUT cls_32  [1, 400, 1]    OUTPUT obj_32  [1, 400, 1]    OUTPUT bbox_32  [1, 400, 4]    OUTPUT kps_32  [1, 400, 10]
```

Three feature-pyramid levels (stride 8/16/32 — hence the 6400/1600/400 anchor counts, each
`(640/stride)²`), each producing four separate tensors: classification score, objectness,
box regression, and 10 keypoint-regression values. Confirmed on a dummy zero-input run:
`cls_*`/`obj_*` are already bounded to [0,1] (sigmoid-activated internally, matching YuNet's
known anchor-free center-based architecture), while `bbox_*`/`kps_*` are raw, unbounded
regression deltas relative to each anchor point — these need a real anchor-grid decode
(center coordinates + stride-scaled offsets → actual box x/y/w/h), score fusion (`cls × obj`,
matching OpenCV's own YuNet post-processing), and non-max suppression across all 8400 anchors
before landing on the same handful of final face boxes `cv2.FaceDetectorYN.detect()` returns in
one call.

**This confirms and sharpens the finding already flagged in Section 2, per the user's explicit
"stop and report" instruction**: OpenCV's C++ `FaceDetectorYN` wrapper does this ENTIRE
anchor-decode + NMS pipeline internally and opaquely — `server/faces.py` never touches raw model
output. Reusing the pinned `.onnx` file (as instructed — no retraining/reconversion) for an
in-browser port means writing this decode + NMS pipeline from scratch in TypeScript, against
three pyramid levels and 8400 total anchors, with no existing reference implementation anywhere
in this repo (unlike OCR, which had `scripts/phase2/detect.mjs`'s connected-components approach
as executable prior art, however imperfect that turned out to be per Task 5.5's findings). This
is real, non-trivial new engineering work — not a port, a fresh implementation against YuNet's
published anchor-generation scheme (OpenCV Zoo's own `yunet.py` demo script, or the original
paper, would be the reference to build against) — being reported explicitly now, before any
code is written, per the user's own sequencing rule.

**Not yet done:** Task 2 (feature-flagged scaffold for face detection specifically, defaulted
off — likely reusing the SAME `CLIENT_OCR_ENABLED`-style build-time flag pattern, a new
`CLIENT_FACES_ENABLED` constant) through Task 6 (parity + gate) have not been started. Given the
scope difference just identified (a real anchor-decode+NMS implementation vs. OCR's
largely-reusable connected-components approach), this capability's Task 3 (one dummy inference)
and Task 4 (fixture parity) will need a genuinely new decode/NMS module before they can even be
attempted — that module is the next piece of actual code-writing work for this capability, not
yet started as of this write-up.

**Decision locked for the 18th deadline:** face detection stays server-side (via the existing,
already-proven `/analyze/faces-only`). The anchor-decode + NMS port is real, from-scratch
engineering with no reference implementation to build from, and is explicitly scoped as
post-18th, pre-December-finale work — not attempted under this deadline. PII/content
classification (Presidio + spaCy) also remains server-side, per the NLP-portability caveat
flagged in Section 3 above (no ONNX-exportable equivalent for the spaCy NER model exists).
Client-side OCR is the one vision capability shipping fully client-side for the 18th.

---

# Phase close-out — client-side vision migration (18th deadline)

*(Written to be pulled near-verbatim into the PPT's honest-gaps slide.)*

## What is client-side now

**OCR — detect + recognize — runs fully in the browser.** `extension/client-ocr.ts` loads the
same pinned PP-OCRv4 ONNX models the server-side path uses (byte-identical, SHA256-confirmed),
via ONNX Runtime Web, **WebGPU-preferring with automatic WASM fallback**. Wired into the real
extension pipeline behind a build-time flag (`CLIENT_OCR_ENABLED`); flag-off behavior is
untouched and byte-identical to before this migration.

- **Fallback rate observed in testing: 0%.** Across every parity, leakage, resource, and
  latency run in this migration (dozens of runs, both models, every one of 44 fixtures), the
  detector and recognizer landed on WebGPU every single time once a real concurrency bug
  (Task 4.5) was fixed. The WASM fallback path exists, was verified to work correctly and
  produce byte-identical redaction output when forced (used deliberately as the "worst case"
  measurement point below), but was never triggered by the real WebGPU-preferring code path in
  this environment's testing.

## What remains server-side, and why

- **Face detection (YuNet)** — stays server-side, via the analyzer's existing
  `/analyze/faces-only` endpoint. Root cause: `cv2.FaceDetectorYN` (OpenCV's C++ wrapper)
  performs YuNet's full anchor-decode (3 feature-pyramid levels, 8400 total anchors, sigmoid
  score fusion, box regression) and non-max suppression internally — none of that exists as a
  reference implementation anywhere in this repo, unlike OCR's detector, which had an existing
  (if imperfect) connected-components approach to start from. This is genuine from-scratch
  engineering, not a port, and is correctly scoped as **post-18th, pre-December-finale work**.
- **PII / content classification (Presidio + spaCy NER)** — stays server-side. The regex/
  checksum half (India-entity patterns, secrets detection) is pure code and trivially portable;
  the spaCy NER model (PERSON/LOCATION/NRP/DATE_TIME entities) has **no ONNX-exportable
  equivalent** available off the shelf. Evaluating a browser-runnable NER alternative is
  **December-finale roadmap work**, not attempted this cycle.

## Redaction-leakage parity (the number that actually matters for the rubric)

**0/43 required-secret regions exposed, flag-ON, matching flag-OFF exactly — confirmed stable
across 3 independent end-to-end runs** through the complete real pipeline (client-side OCR →
`/analyze/scene-text-only` for PII/secrets scanning + span reconstruction → `/analyze/
faces-only` for face detection → merged). This was not a clean first pass: an initial run found
a real 2/43 regression (fragmented/dropped detection on two email fixtures), root-caused to
wrong detector preprocessing constants inherited from an unrelated earlier feature (ImageNet
normalization and a downscale-only resize policy instead of RapidOCR's actual config), fixed,
and re-verified back to 0/43 across 3 runs before being called done.

## Resource utilization (previously zero coverage)

Measured on the same 44-fixture set, 3 runs each, both the real WebGPU path and the WASM
fallback path (forced, as the deliberate worst-case scenario):

| | JS heap (peak) | JS heap (steady-state) | Renderer working set (peak) | Renderer working set (steady-state) | Avg per-scan time (warm) |
|---|---|---|---|---|---|
| **WebGPU** (the real, observed path) | 4.4 MB | 4.4 MB | ~400-470 MB | ~360 MB | ~250-320 ms/fixture |
| **WASM fallback** (forced, worst case) | 3.8 MB | 3.6 MB | ~683-686 MB | ~623-626 MB | ~660-680 ms/fixture |

- **JS heap usage is small either way** (under 5 MB) — the OCR runtime does not pressure V8's
  managed heap. The real memory cost lives in the WASM/WebGPU runtime's own linear
  memory/buffers, which V8's heap metric does not see — reported instead via the renderer
  process's total OS-level working set, the number that actually determines whether this fits
  on a resource-constrained demo machine.
- **GPU memory during WebGPU inference is NOT directly measurable** — no web-exposed API (JS or
  Chrome DevTools Protocol) reports WebGPU device/buffer allocation sizes in a scriptable way.
  Reported as an explicit limitation, not guessed at.
- **Model bundle size actually shipped:** the two ONNX models (detector 4.6 MB + recognizer
  10.6 MB + a 25.6 KB dictionary ≈ **15.3 MB**) are already shipped in every build regardless of
  this flag, for the existing local-preview feature — not new weight this migration adds. The
  flag-gated WebGPU-capable ONNX Runtime Web bundle itself (`client-ocr.js` + the WebGPU runtime
  + its WASM fallback binary) adds **~25.4 MB** on top, only when `CLIENT_OCR_ENABLED` is built
  in — a normal/release build never includes it.
- The WASM-forced path uses roughly **1.7-1.9x the working set** of the real WebGPU path and is
  **~2-2.6x slower** per scan — consistent with WebGPU being both faster and lighter for this
  workload, and consistent with the 0% observed fallback rate above: the worse-case path exists
  as a safety net, not as what real usage actually experiences.

## Full end-to-end latency (the number to show/claim in the demo and PPT)

**~1.1-1.3 seconds warm average per scan, up to ~1.4-1.9 seconds worst case, across 3 runs of
all 44 fixtures** — measured by calling the REAL, shipped `analyzeSceneClientOcr()` function
(`extension/analyzer-io.ts`) exactly as `planner-gate.ts`'s real scan path reaches it: client-side
session creation + OCR, then `/analyze/scene-text-only` and `/analyze/faces-only` in parallel,
merged into the final `SceneAnalysis`. Cold start (first scan after the extension loads) is
~3.8-4.2 seconds, reported separately rather than folded into the "typical" number.

**This replaces two narrower numbers that should not stand in for it:**
- Task 4/4.5's "~70-95ms" detect/recognize figures came from `scripts/client-ocr-parity.mjs`,
  which uses DOM-supplied text-region boxes as a shortcut (mirroring the eval harness's own
  technique) — a lighter workload than the real pipeline's pure-vision, self-locating detection
  pass. Real per-fixture OCR alone (full-page detection + recognition, no DOM assistance) costs
  ~250-320ms warm, not ~70-95ms.
- The `~5.9s` figure that appeared in earlier fixture-eval output (`fixtures/phase2/results/
  leakage-report.json`'s `latencyMs.total.mean`) is `scripts/phase2/detect.mjs`'s own Node/
  Playwright harness timing — a different, non-shipped, Node-orchestrated code path with many
  small IPC round-trips for canvas preprocessing. It was never a measurement of the real
  extension pipeline and is **not a valid before/after comparison point** for this number.

## Roadmap — explicit line for the December finale

1. **Client-side face detection**: implement YuNet's anchor-decode (3 pyramid levels, 8400
   anchors, score fusion, box regression) + non-max suppression in TypeScript, from scratch —
   no existing reference implementation in this repo to port from. Reference material: OpenCV
   Zoo's own `yunet.py` demo script and the published architecture, not this codebase.
2. **Evaluate client-side PII/content classification portability**: the regex/checksum half
   (India entities, secrets) is a trivial port whenever undertaken; the real open question is
   sourcing and evaluating a browser-runnable NER model to replace spaCy's `en_core_web_lg` (no
   existing ONNX export), or a documented, evaluated rule-based fallback with explicitly
   reported lower recall if no such model is adopted.

---

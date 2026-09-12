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

**Call site:** `server/analyzer.py`'s `/analyze/scene` handler, unconditionally after the OCR
loop, on the SAME already-decoded PNG bytes (`png = _decode_png(body.imageBase64)` computed
once, passed to both `run_ocr` and `detect_faces`).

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

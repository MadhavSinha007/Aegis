# Aegis · SIH PS 26171 (ISRO)

On-device visual perception for browser agents: a browser extension that perceives
the page locally and applies a **Keep/Abstract/Remove disclosure policy** — driven by
independent sensitivity and necessity scores per element, grounded in Contextual
Integrity (Nissenbaum 2004) and the local-broker pattern of Minim (ICML 2026) — before
anything can leave the machine, letting a server-side VLM plan actions over placeholders
it can never resolve. See [docs/SANITIZATION-DESIGN.md](docs/SANITIZATION-DESIGN.md).

This repository is a **merge of two lines of work** that were built in parallel
against the same problem statement. Both are kept intact:

| Track | Path | What it is | Build output |
|---|---|---|---|
| **Aegis Phase 1 shell** | `src/`, `scripts/build-aegis.mjs` | Plain-JS MV3 extension: capture, DOM inventory, Set-of-Marks overlay, message contract. No bundler. | `dist/chrome`, `dist/firefox` |
| **On-device Privacy Agent slice** | `extension/`, `server/`, `shared/` | TypeScript extension + FastAPI planner: packaged ONNX text-region model, reference-only planner payload, local Qwen (`PLANNER_MODE=vlm`), local text chat at `/`. | `dist/` |

`npm run build` builds **both**. The two share the SIH 26171 architecture — local
perception, a strict network boundary, a server that only ever sees placeholders.

`dist/` is a single extension with three tabs in one popup:

- **Private fill** — the original single shipping-address slice: local vision → sanitized
  protocol-2 scene → local Qwen selects an authorized reference → validated local fill.
- **Autofill** — protocol 3, multi-field. **Scan this form** discovers the real
  personal-data fields on the active `http(s)` form by HTML `autocomplete` token (name /
  email / phone / address lines / city / state / postcode / country / organisation) and
  the popup shows input rows only for what the page actually asks for. **Fill this page**
  then sends the server only opaque field references + a text-presence count via
  `POST /autofill`, and fills each field locally from a one-use in-extension vault.
  `extension/autofill-*.ts`, `server` models + route.
- **Page perception** — Aegis Phase 1, ported: DOM inventory, Set-of-Marks overlay,
  opaque-region budget, `PageSnapshot`, the `Envelope`/`OP` contract
  (`extension/agent-protocol.ts` + `pagescan.ts` + `scan.ts`), plus a counts-only
  `POST /scan` verdict.

`src/` is kept unchanged as the original Phase 1 reference. See **Convergence** below.

## Phase status

| Phase | Scope | State |
|---|---|---|
| 1 | Extension shell, capture, DOM inventory, Set-of-Marks overlay, message contract | **done** (`src/`) |
| 2 | PII cascade (regex + checksum + NER), placeholder vault, canvas redaction; packaged text-region model + local sanitized preview | **slice done** (`extension/`, `fixtures/phase2/`) |
| — | Multi-field private autofill on real `autocomplete` forms (protocol 3, `/autofill`) | **working** (`extension/autofill-*`, `server/test_autofill.py`, e2e) |
| 3 | Offscreen inference host, WebGPU, face detector, OCR, ViT classifier | partial — WASM OCR runs in the popup today |
| 4 | Server VLM, constrained JSON actions, rehydration, action execution | **slice done** (`server/`, `PLANNER_MODE=vlm`) |
| 5 | Eval harness, leakage test, resource and latency dashboard | partial (`fixtures/phase2/results/`, `scripts/vlm-eval/`) |

## Quick start

```bash
npm install
npm run build        # -> dist/chrome, dist/firefox (Aegis) and dist/ (Privacy Agent)
npm run check        # parse-check every src/ file (Aegis)
npm test             # vitest unit suite (Privacy Agent + launcher predicates)
```

### Load the Aegis Phase 1 shell

**Chrome** — `chrome://extensions` → Developer mode → Load unpacked → `dist/chrome`
**Firefox** — `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`

Open `tests/fixtures/eseva-form.html` in a tab, click the extension icon, hit **Scan page**.
Full Phase 1 notes: [docs/AEGIS-PHASE1.md](docs/AEGIS-PHASE1.md).

### Run the Privacy Agent slice

Requires Node.js 22+ and Python 3.11+.

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r server/requirements.lock.txt
npm run model:download           # ~4.75 MB, pinned SHA256
npm run build
.venv/Scripts/python.exe -m uvicorn server.main:app --host 127.0.0.1 --port 8171 --no-access-log
```

Then load `dist/` as an unpacked extension, open `http://localhost:8171/fixture`, open the
**Privacy Agent** popup and select **Run private fill**. Full slice notes, the privacy
boundary table, and verification steps: [docs/PRIVACY-AGENT-SLICE.md](docs/PRIVACY-AGENT-SLICE.md).

`scripts/dev.mjs` (`npm run demo:up` / `demo:status` / `demo:down`) owns the FastAPI backend
on port 8171 for the demo.

### Device-local analyzer (OCR / PII / secrets)

The perception pipeline (OCR, PII, secret detection) runs as a **separate loopback process**
on port 8271 — it is not the planner boundary; its output feeds redaction only. It needs its
own CPython 3.12 venv because onnxruntime / RapidOCR / Presidio have no 3.14 wheels:

```powershell
uv venv .venv-analyzer --python 3.12
uv pip install --python .venv-analyzer/Scripts/python.exe -r server/requirements-analyzer.txt
.venv-analyzer/Scripts/python.exe -m spacy download en_core_web_lg   # or install the wheel
npm run analyzer:up        # start on :8271   (analyzer:status / analyzer:down)
```

Endpoints: `POST /analyze/ocr` (RapidOCR / PP-OCRv4), `POST /analyze/pii` (Presidio + spaCy +
India recognisers), `POST /analyze/scene` (image → OCR → PII + secrets → redaction rects).
The **Page perception** scan folds the scene result in automatically when the analyzer is up;
it's silently skipped when it isn't. See [docs/PIPELINE-STATUS.md](docs/PIPELINE-STATUS.md).

## What Phase 1 establishes (load-bearing for every later phase)

**The message contract** (`src/lib/protocol.js`). Four actors — popup, background, content,
host — one `Envelope` format, three rules: the content script never touches the network,
the background is the only actor that may call `fetch`, every message is an `Envelope` so it
can be logged, replayed and diffed. Phases 2–5 add ops; they do not change the shape.

**The `PageSnapshot` schema.** `elements` (interactive elements, occlusion-filtered, numbered
for Set-of-Marks so the server says `click 14` not pixel coordinates); `opaqueRegions` (every
`img`/`canvas`/`video`/`svg`/`iframe`/`embed` the DOM can't describe — the pixel-pass work
list, and the whole latency budget); `textRuns` (text as line boxes from
`Range.getClientRects()`, so redaction can target one line without blacking out a paragraph).

## Privacy boundary (Privacy Agent slice)

Private fill sends `POST /plan` with **protocol 2**: opaque refs plus a strict, enum-only
`scene`. The synthetic `991 Vault Lane` address is used **only on the bundled local fixture**;
on a real page the value filled is the street address the user typed into the popup, and it
never leaves the device.

| Local extension only (never sent) | Planner receives on `/plan` (protocol 2) |
|---|---|
| Screenshot, decoded pixels, model tensors | `protocol: 2` |
| The user's real street address (or the fixture's synthetic one) | Random task / observation / target UUIDs |
| OCR strings, page text, field labels, DOM node identity | `fieldKind: "shipping-address"`, `valueRef: "ADDRESS_1"` |
| Document, tab title, origin, URL, extension version | `scene`: bounded enums only — `pageKind` ∈ {checkout, form, unknown}, `goal: "fill-shipping-address"`, one `controls` entry (`target`, `fieldKind`, `state` ∈ {empty, filled}), one `privateCapabilities` entry (`valueRef`, `kind: "address"`, `available`), `allowedActions: ["fill"]` |
| Inference timing and text-probability statistics | `scene.localVision`: `status: "passed"`, `textPresence` ∈ {detected, not-detected}, `preview: "local-only-best-effort"`, `pixelsShared: false`, `ocrTextShared: false` (fixed assertions, re-checked server-side) |

The worker builds the payload field by field and validates every planner response against
validators generated from `shared/protocol.schema.json` (generation avoids runtime `eval`
under MV3 CSP). The server re-runs the same allowlist: `server/models.py` is `extra='forbid'`
+ strict, and a `model_validator` rejects any `scene` that describes a different
target/value/goal than the request already commits to — before Qwen is called. No raw
strings, images, DOM dump, URL, cookies or telemetry cross this channel.

The other two channels are narrower still: `POST /scan` (**protocol 1**) is counts only;
`POST /autofill` (**protocol 3**) carries opaque per-field references and a text-presence
count, never labels or values. The device-local analyzer on `:8271` does receive the
screenshot and DOM text, but it is a separate loopback process whose only output is
redaction rects for the local preview — it is not the planner boundary.

## Convergence

**Merged into the one extension (`dist/`):** the whole Phase 1 "Scan page" flow,
now wired to the server.
`src/lib/protocol.js` → `extension/agent-protocol.ts` (typed `Envelope`/`OP`/`ERR`/
`SENSITIVITY` + `PageSnapshot`/`ElementRecord`/`OpaqueRegion`/`TextRun`);
`src/content/content.js` → `extension/pagescan.ts` (DOM inventory, occlusion test,
line-box text runs, Set-of-Marks overlay) with the pure helpers in
`extension/pagescan-core.ts` (unit-tested, `tests/pagescan.test.ts`);
`src/background.js` scan/capture → `extension/scan.ts`. The popup is a two-tab
layout — **Private fill** and the full **Page perception** view (site line, 4-figure
readout, `<meter>` pixel budget, timing strip, element-inventory table with
All/Sensitive/Unnamed filters, Copy snapshot JSON) — ported from Aegis's
`src/popup/`.

**Scan → server.** After a scan the background (the only actor allowed to `fetch`)
POSTs a **counts-only summary** to `POST /scan`: `elements`, `opaqueRegions`,
`sensitiveHigh/Low`, `textRuns`, `crossOriginFrames`, `opaquePixels`,
`viewportPixels` — numbers only. The Pydantic `PageScanSummary`
(`extra='forbid'`, strict) rejects any unknown key or smuggled string with a 422
that echoes nothing. The server returns a `ScanVerdict`: pixel-budget percentage and
whether it is within the architecture's ~20% expectation. No page text, name, URL or
pixel crosses this channel; the downscaled screenshot is measured on-device and
dropped.

**Still separate on purpose:** `extension/agent-protocol.ts` (in-process scan
envelope) vs `extension/protocol.ts` + `shared/protocol.schema.json` (the sanitized
*outbound* planner allowlist) — different trust boundaries, kept as different modules.
`src/` stays as the build-free Phase 1 reference; it is not wired into `dist/`.

Shared throughout: the SIH 26171 architecture; the "server sees only placeholders"
contract; Set-of-Marks numbering; synthetic labelled fixtures.

## Layout

```
src/                     Aegis Phase 1 — MV3 shell, DOM inventory, Set-of-Marks overlay
  lib/protocol.js         the message contract (Envelope / OP / PageSnapshot)
  background.js            orchestrator; owns capture and the network boundary
  content/content.js       DOM reads and overlay
  popup/                   diagnostic readout
extension/               The merged extension — TypeScript, built to dist/
  background.ts            task orchestration, the single planner fetch, scan dispatch
  content.ts              isolated observation and immediate DOM execution checks
  agent-protocol.ts       Phase 1 Envelope / OP / PageSnapshot (ported from src/lib/protocol.js)
  pagescan.ts             Phase 1 "Scan page" content script (ported from src/content/content.js)
  pagescan-core.ts        pure scan helpers — unit-tested
  scan.ts                 Phase 1 scan + downscaled-capture orchestrator (ported from src/background.js)
  task.ts                 one-use, expiring local value authorization
  vision.ts               real PP-OCRv4 ONNX inference
  protocol.ts             outbound allowlist and closed action contract
server/                  FastAPI: strict models, deterministic + VLM planner (/plan),
                         Phase 1 perception check (/scan, counts-only), fixture route, tests
shared/protocol.schema.json   the outbound/action contract (validators generated from this)
scripts/
  build.mjs               builds both tracks
  build-aegis.mjs         src/ -> dist/<target>
  build-privacy-agent.mjs  extension/ -> dist/ (esbuild + packaged ONNX/WASM)
  check.mjs               parse-checks every src/ file
  dev.mjs                 owns the demo FastAPI backend on :8171
tests/
  fixtures/               Aegis synthetic pages with labelled ground truth
  *.test.ts               Privacy Agent vitest suites
  e2e/                    Playwright extension tests
fixtures/phase2/          Phase 2 detection/redaction fixtures + frozen eval split
models/                   packaged text-detector / -recognizer (Apache-2.0, see models/README.md)
docs/AEGIS-PHASE1.md      original Aegis README
docs/PRIVACY-AGENT-SLICE.md  original Privacy Agent README (setup, verification, full boundary)
```

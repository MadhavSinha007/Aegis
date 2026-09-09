# Aegis · SIH PS 26171 (ISRO)

On-device visual perception for browser agents: a browser extension that perceives
the page locally, redacts anything identifying before it can leave the machine, and
lets a server-side VLM plan actions over placeholders it can never resolve.

This repository is a **merge of two lines of work** that were built in parallel
against the same problem statement. Both are kept intact:

| Track | Path | What it is | Build output |
|---|---|---|---|
| **Aegis Phase 1 shell** | `src/`, `scripts/build-aegis.mjs` | Plain-JS MV3 extension: capture, DOM inventory, Set-of-Marks overlay, message contract. No bundler. | `dist/chrome`, `dist/firefox` |
| **On-device Privacy Agent slice** | `extension/`, `server/`, `shared/` | TypeScript extension + FastAPI planner: packaged ONNX text-region model, reference-only planner payload, local Qwen (`PLANNER_MODE=vlm`), local text chat at `/`. | `dist/` |

`npm run build` builds **both**. The two share the SIH 26171 architecture — local
perception, a strict network boundary, a server that only ever sees placeholders —
and are being converged; see **Convergence** below for what is already shared and
what still lives in each track.

## Phase status

| Phase | Scope | State |
|---|---|---|
| 1 | Extension shell, capture, DOM inventory, Set-of-Marks overlay, message contract | **done** (`src/`) |
| 2 | PII cascade (regex + checksum + NER), placeholder vault, canvas redaction; packaged text-region model + local sanitized preview | **slice done** (`extension/`, `fixtures/phase2/`) |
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

| Local extension only | Planner receives |
|---|---|
| Screenshot, decoded pixels, model tensors | `protocol: 1` |
| Synthetic vault address | Random task/observation/target UUIDs |
| DOM node identity, document, tab, origin, version | `fieldKind: "shipping-address"` |
| Inference timing and text probability statistics | `valueRef: "ADDRESS_1"` |

The worker builds the payload field by field and validates every planner response against
validators generated from `shared/protocol.schema.json` (generation avoids runtime `eval`
under MV3 CSP). No raw strings, images, DOM dump, URL, cookies or telemetry cross this channel.

## Convergence

Shared today: the SIH 26171 architecture; the "server sees only placeholders" contract; the
Set-of-Marks idea (`src/lib/protocol.js` `PageSnapshot.elements` ↔ `shared/protocol.schema.json`
field references); synthetic labelled fixtures.

Still track-specific: `src/lib/protocol.js` (JS `Envelope`/`OP`) vs `extension/protocol.ts` +
`shared/protocol.schema.json` (typed outbound allowlist); Aegis's build-free `src/` vs the
esbuild + packaged-ONNX pipeline for `extension/`. Next convergence step is a single protocol
module both extensions import.

## Layout

```
src/                     Aegis Phase 1 — MV3 shell, DOM inventory, Set-of-Marks overlay
  lib/protocol.js         the message contract (Envelope / OP / PageSnapshot)
  background.js            orchestrator; owns capture and the network boundary
  content/content.js       DOM reads and overlay
  popup/                   diagnostic readout
extension/               On-device Privacy Agent — TypeScript
  background.ts            task orchestration and the single planner fetch
  content.ts              isolated observation and immediate DOM execution checks
  task.ts                 one-use, expiring local value authorization
  vision.ts               real PP-OCRv4 ONNX inference
  protocol.ts             outbound allowlist and closed action contract
server/                  FastAPI planner: strict models, deterministic + VLM planner, fixture route, tests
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

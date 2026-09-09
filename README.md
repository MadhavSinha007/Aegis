# Aegis — on-device visual perception for browser agents

SIH problem statement 26171 (ISRO). A browser extension that perceives the page
locally, redacts anything identifying before it can leave the machine, and lets
a server-side VLM plan actions over placeholders it can never resolve.

## Phase status

| Phase | Scope | State |
|---|---|---|
| 1 | Extension shell, capture, DOM inventory, Set-of-Marks overlay, message contract | **done** |
| 2 | PII cascade (regex + checksum + NER), placeholder vault, canvas redaction | next |
| 3 | Offscreen inference host, WebGPU, face detector, OCR, ViT classifier | |
| 4 | Server VLM, constrained JSON actions, rehydration, action execution | |
| 5 | Eval harness, leakage test, resource and latency dashboard | |

## Running it

```bash
node scripts/build.mjs
```

**Chrome** — `chrome://extensions` → enable Developer mode → Load unpacked → `dist/chrome`
**Firefox** — `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `dist/firefox/manifest.json`

Open `tests/fixtures/eseva-form.html` in a tab, click the extension icon, hit
**Scan page**.

`node scripts/check.mjs` parse-checks every source file. Run it with
`node --experimental-vm-modules` on Node < 24.

## What Phase 1 actually establishes

The visible output is an element inventory and an overlay. The load-bearing
output is two things that every later phase depends on.

**The message contract** (`src/lib/protocol.js`). Four actors, one envelope
format, and three rules: the content script never touches the network,
the background is the only actor that may call `fetch`, and every message is an
`Envelope` so a message can be logged, replayed and diffed. Phases 2–5 add ops;
they do not change the shape.

**The `PageSnapshot` schema.** Three fields matter:

- `elements` — interactive elements with computed accessible names, occlusion
  filtered, nested duplicates collapsed, numbered for Set-of-Marks prompting.
  The numbering is what lets the server say `click 14` instead of guessing pixel
  coordinates.
- `opaqueRegions` — every `img`, `canvas`, `video`, `svg`, `iframe` and `embed`
  the DOM cannot describe in text. This is the pixel-pass work list. Phase 3
  runs vision models on exactly these rects and nothing else, which is where the
  client-resource and latency budget comes from.
- `textRuns` — text as **line boxes**, from `Range.getClientRects()`, not element
  boxes. Redacting the third line of a paragraph needs line boxes; element rects
  would black out the whole paragraph and destroy the context the server needs.

## Things to verify before moving on

Open the fixture and check the readout:

- The pixel-budget bar should read low single-digit percent. That number is the
  architecture working. If it climbs above ~20% on ordinary sites, the opaque
  region filter is too loose and Phase 3 will be slow.
- The transaction PIN field should be flagged red. That is `input[type=password]`
  caught by DOM signal alone, at zero inference cost.
- The canvas at the bottom should appear in the opaque-region count. Its text is
  invisible to the DOM but readable by a human — exactly the case that justifies
  a pixel pass at all.
- Scan a heavy real site (a news homepage, a bank login). Watch `snapshot` in the
  timing strip. It should stay under ~80 ms. Occlusion sampling is the expensive
  part; if it drifts, that is the knob.

Every element with `data-gt` in the fixture is labelled ground truth. Phase 5
reads those attributes to compute PII precision, recall and redaction IoU
automatically.

## Layout

```
src/
  manifest.chrome.json      MV3, service worker
  manifest.firefox.json     MV3, event page — Firefox has no chrome.offscreen
  background.js             orchestrator; owns capture and the network boundary
  lib/protocol.js           the contract
  content/content.js        DOM reads and overlay; self-contained by necessity
  popup/                    diagnostic readout
scripts/build.mjs           copies src → dist/<target> with the right manifest
tests/fixtures/             synthetic pages with labelled ground truth
```

No bundler yet, on purpose — plain ES modules load as-is, so `git clone` to
running extension is one command. A bundler arrives in Phase 3 when ONNX Runtime
Web needs its wasm assets resolved.

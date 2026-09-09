# Phase 1 acceptance tests

Nothing here needs the network or a build beyond `node scripts/build.mjs`.

---

## A. Extension smoke test — 5 minutes

Load `dist/chrome` unpacked (or `dist/firefox/manifest.json` via `about:debugging`).

| # | Action | Pass criterion |
|---|---|---|
| A1 | Open `tests/fixtures/eseva-form.html`, click the icon, Scan page | Readout appears, no red error strip |
| A2 | Look at the overlay on the page | Numbered boxes on every input and button; **no box on the masthead text** |
| A3 | Find the transaction PIN row in the table | Row is red, reason reads `input_type_password` |
| A4 | Check the sensitive-field count | ≥ 1. If it is 0, `sensitivityOf()` is not firing |
| A5 | Check the opaque-region count | ≥ 2 — the applicant photo and the canvas |
| A6 | Compare screenshot dimensions in the caption | Source is larger than output; output long edge = 1024 |
| A7 | Click Copy snapshot JSON, paste into an editor | Valid JSON; `textRuns[].rect` values differ within one paragraph |

**A7 is the one to actually inspect.** Find a multi-line paragraph in the JSON and confirm you got several `textRuns` entries with different `y` values rather than one entry spanning the whole block. That is line-box extraction working, and Phase 2's redaction precision depends entirely on it.

## B. Negative tests — these should fail gracefully

| # | Action | Pass criterion |
|---|---|---|
| B1 | Scan while on `chrome://extensions` | Plain-English message about restricted pages, no console exception |
| B2 | Scan a page, scroll down, scan again | Marks clear on scroll; second scan renumbers from 1 |
| B3 | Open a page with a cookie banner and scan | Elements *behind* the banner are absent from the table |
| B4 | Scan twice in a row without reloading | Second scan does not re-inject; `inject` timing drops to near 0 |

B3 is the occlusion filter earning its cost. If elements behind the banner still appear, `isReachable()` is broken and your element-inventory accuracy is inflated by ghosts.

## C. Real-site measurement — the part that decides Phase 3

Do **not** load the unpacked extension into your bank. Use the probe instead:
open DevTools console, paste all of `tests/harness/probe.js`, press enter.

Run it on at least these five, and fill in the table:

| Site | elements | dropped by occlusion | opaque total | unique | big/mid/small | area % | snapshot ms |
|---|---|---|---|---|---|---|---|
| eseva fixture | | | | | | | |
| bhoonidhi fixture | | | | | | | |
| a bank login page | | | | | | | |
| a news homepage | | | | | | | |
| bhuvan.nrsc.gov.in | | | | | | | |

### How to read the result

**`snapshot ms` is a hard gate.** Under 80 ms is fine. Over 150 ms and the
occlusion sampling needs to go — three `elementFromPoint` calls per candidate
forces style and layout recalculation, and on a page with 400 candidates that
adds up. The fix is sampling one point instead of three, or skipping the check
for elements whose rect is already unobstructed by any later-painted sibling.

**`area %` is a coverage story, not a cost.** It tells you how much of what the
user sees the DOM cannot describe. On a geoportal it will be enormous — one
full-bleed canvas — and that is the point. High area % is the argument for the
pixel pass, not a problem with it.

**`opaque total` and `unique` are the actual cost.** Inference cost tracks the
number of crops, not their size. One 900×620 canvas is a single model call. Sixty
120×90 news thumbnails are sixty. Expect roughly:

- geoportal / bank login / webmail: **3–15 regions**, high area %, low count — the easy case
- ordinary form or app page: **5–25 regions**, 5–20% area
- news homepage: **30–80 regions**, 40–60% area — this is the stress case

If a news homepage comes back with 60+ regions, that is not a bug in the
threshold. It is a real finding, and the correct response is triage in Phase 3
rather than a looser filter:

1. Deduplicate by `src` before inference — the `unique` count in the probe shows
   how much this buys. Repeated avatars and sprite icons are one crop.
2. Skip face detection below 64×64. Faces smaller than that are not
   re-identifiable and are not worth a model call.
3. Sort by area and cap the per-frame budget, deferring the tail to idle time.
4. Run the cheap detector first; only crops that trip it go to the ViT.

Report `unique` alongside `total`. If dedup collapses 60 regions to 12, Phase 3
is comfortable and you should say so in the submission — it is a concrete
client-resource claim backed by a measurement.

## D. What would change Phase 2's design

Two results would make me rewrite the plan before building the PII cascade:

- **`snapshot ms` over 150 on a real site.** The cascade adds NER on top of this
  budget. If harvesting is already slow, tokenization has nowhere to live and the
  occlusion strategy has to change first.
- **`droppedByOcclusion` at zero everywhere.** That means the filter is a no-op
  and the element inventory is unvalidated. Worth an hour before building on it.

Everything else — a high area %, a big region count on news sites — is expected
and handled by triage rather than by redesign.

# Aegis — continuation prompt

Paste this into a fresh session to continue. Working dir: `C:\Users\Jai Negi\Desktop\171`.
Remote: `github.com/MadhavSinha007/Aegis` (push to `main`). Local branch `aegis-merge`.
Also has remote `origin` = `github.com/jaisinghnegi/Browser` — **not** updated with the
merge; decide per task whether to push there too.

---

## What this is

On-device browser perception + privacy-preserving action prototype, SIH PS 26171 (ISRO).
The extension perceives a page locally, sends a remote planner only opaque references /
enum facts (never page text, pixels, URLs, or the user's values), and validates + executes
the returned action locally. One repo, two source trees kept intact:

- `src/` — Aegis Phase-1 JS shell (build-free), builds to `dist/chrome` + `dist/firefox`.
- `extension/` + `server/` + `shared/` — the TypeScript extension + FastAPI, builds to
  `dist/`. **This is the primary extension.** Load `dist/` (never `dist-e2e/`).

`npm run build` builds both. After a build, if `background.ts`/`scan.ts`/`autofill-run.ts`
changed, **Remove + Load unpacked** in `chrome://extensions` — the reload arrow does not
restart an already-running MV3 service worker.

---

## Done so far

1. **Merged the two repos losslessly.** Nothing from Aegis removed. Reconciled
   `package.json`, `.gitignore`, `README.md`, `scripts/build.mjs` (now an orchestrator over
   `build-aegis.mjs` + `build-privacy-agent.mjs`), added `.gitattributes` (`* text=auto
   eol=lf` — the Phase-2 fixtures are SHA256-frozen and a CRLF checkout broke a test).
   `scripts/check.mjs` self-re-execs with `--experimental-vm-modules`.

2. **Ported Aegis Phase 1 "Scan page" into the TS extension** — one extension, not two:
   `extension/agent-protocol.ts` (typed `Envelope`/`OP`/`ERR`/`SENSITIVITY` + `PageSnapshot`
   types), `extension/pagescan.ts` (shadow-aware DOM inventory, occlusion test, line-box
   text runs, Set-of-Marks overlay), `extension/pagescan-core.ts` (pure, unit-tested),
   `extension/scan.ts` (background scan + downscale-capture orchestrator).

3. **Popup is now three tabs** (`popup.html`/`popup.ts`/`popup.css`), CSP-safe throughout
   (`classList` + `hidden` + `<meter>`, no inline style):
   - **Private fill** — the original protocol-2 single shipping-address slice, live Qwen.
   - **Autofill** — protocol-3 multi-field (see below).
   - **Page perception** — the ported scan view: element table with All/Sensitive/Unnamed
     filters, `<meter>` pixel budget, timing strip, Copy snapshot JSON, on-page overlay,
     plus a server verdict from **`POST /scan`** (counts-only summary → `ScanVerdict` with
     `pixelBudgetPct` / `withinBudget` against the ~20% expectation; `extra='forbid'`,
     422-with-no-echo).

4. **Milestone A** (from `docs/PROJECT-HANDOFF-AND-COMPLETION.md`):
   - Fresh full-suite verification (nothing had been re-run): typecheck · vitest · launcher
     7/7 · pytest · build (both) · check 6/6 · e2e non-VLM 33/33 · **e2e @vlm 1/1**
     (real browser → FastAPI → local Qwen on :8973 → schema/binding-validated fill).
   - Fixed the §5 address-lifetime bug: `popup.ts` now clears `#local-address` on `CAPTURE`
     (value already held in the background one-use `Task` by then); disclosure copy fixed.
   - Planner-mode honesty: verified, no change needed.

5. **Protocol 3 — multi-field private autofill** (additive; protocol 2 / `/plan` untouched):
   - Contract (`shared/protocol.schema.json` + generated validators): 12 HTML-`autocomplete`
     field kinds, one opaque `valueRef` per kind, `autofillScene` (1..40 controls, 1..12
     capabilities), `autofillPlan` (0..40 closed fill actions).
   - Server: `POST /autofill` — **deterministic** same-kind pairing (no Qwen yet, on
     purpose — no silent model claim). Pydantic `extra='forbid'` + strict, `valueRef`↔kind
     cross-checked, no body logging.
   - Extension: `autofill-discover.ts` (pure classifier — autocomplete tokens → input type →
     conservative name/label heuristics; never a password/opted-out field or `<select>`),
     `autofill-content.ts` (own message namespace: `AF_OBSERVE` discovers up to 40 fields,
     `AF_CHECK` freshness, `AF_FILL` writes, never overwriting a non-empty field, one-use
     observation), `autofill-vault.ts` (background-only `Map<ValueRef,string>`, one-use per
     ref, TTL, wiped on finish/cancel/disconnect/navigate), `autofill-run.ts` (orchestrator:
     observe → capture → popup local vision → `buildAutofillPayload` → `POST /autofill` →
     `parseAutofillPlan` trust boundary → resolve refs from vault → `AF_FILL`).
   - Popup **Autofill** tab: 12-field form; values go popup→background only, cleared on
     capture; the outbound payload is shown for transparency.
   - Boundary held: server sees enums + opaque refs + a text-presence count only.

6. **CSP fix** (the `connect-src` / `data:` screenshot error): `scan.ts` and
   `src/background.js` decode captures via `atob`→`Blob`→`createImageBitmap`, no
   `fetch(data:)`; `extension/manifest.json` also adds `connect-src ... data:` (a data URL
   is inline bytes, not a network endpoint — safe, and future-proofs image decode).

Latest pushed commit: `f93a065`. All checks green as of then.

---

## To do

### Autofill parity (highest value — this is the "works on normal sites" path)
- **Qwen-backed `/autofill`.** Multi-candidate prompt + resolve in `server/vlm_planner.py` /
  a new function: give Qwen the enum scene, get back a list of closed fill actions, run each
  through the same `resolve_action`-style boundary (model's free-text only *selects* an
  offered control; trusted target/ref come from the candidate). Fail closed, no deterministic
  fallback while claiming AI mode. Add a `@vlm` e2e mirroring `privacy.spec.ts:419`.
- **Test depth to match protocol 2.** Add autofill e2e for: stale observation, replay, wrong
  target, navigation mid-plan, mutation, tab switch, popup close — the protocol-2 suite has
  all of these; protocol 3 has 3 tests. Add per-field-kind leakage assertions (no value, no
  label, no origin on the wire for every kind).
- **`<select>` support** (country dropdowns are common on real checkouts) — `autofill-content`
  discovery + fill for `<select>`, new field state, tests.
- **Fold Private fill into Autofill.** Once the above lands: make the Private-fill tab a
  special case of Autofill (or drop it), migrate its ~26 e2e, then remove the protocol-2
  `/plan` path + `content.ts`/`task.ts` single-field code. Keep the privacy invariants.

### Milestone B — credible local detection/redaction (from the handoff doc)
- Reproduce the recorded Phase-2 leakage first: `fixtures/phase2/results/leakage-report.json`
  shows 1 required-secret email exposed (`email-tuning-04`) + ambiguous/benign exposures.
  Understand why before changing `extension/classify.ts` / the phase2 pipeline.
- Improve the supported-category pipeline (email/phone/address regex today). Add
  checksum/NER/visual models only against evidenced need. Keep tuning/holdout separate.
- Report per-category precision/recall, masking coverage, exposed regions, over-redaction,
  withholding rate — processed vs withheld reported separately.
- Preview images stay local under the current contract. Sending sanitized images later is a
  separate design change with its own review.

### Milestone C — perception/runtime
- Offscreen document / worker inference host so popup lifetime ≠ inference lifetime; preserve
  cancellation + memory cleanup. Today OCR runs in the popup and closing it aborts.
- Compare implemented capabilities vs the full PS; record remaining requirement gaps.

### Housekeeping
- Stale docs: `README.md` phase table, `docs/superpowers/plans/*` checkboxes, and
  `docs/PROJECT-HANDOFF-AND-COMPLETION.md` §2 still contain protocol-1 / "Qwen not
  integrated" / fixture-only language. Current reality: protocol 2 + Qwen wired + real-site
  discovery + protocol 3 autofill. Reconcile.
- Firefox: the TS extension is Chrome-only (`dist/`). `src/` builds a Firefox target but that
  is the Phase-1 shell, not feature parity. Decide scope.
- Manual real-site smoke test (no submit) on a supported public form; document the exact
  markup that works and the limits.
- `origin` (`jaisinghnegi/Browser`) has never received the merge history. Decide whether to
  push it there too.

### Invariants — do not regress
Schema validation, one-use, expiry, freshness/binding checks, ambiguity abstention, "no page
text / label / URL / value / pixels to either planner hop", required-vision-failure blocks
planning (optional preview failure only withholds the preview), no form submission, no silent
deterministic fallback while claiming AI mode. Every new capability is additive and
evidence-gated. Distinguish planner-channel privacy from the destination site reading a
filled value.

### Verification commands
```
npm run typecheck
npm test                       # vitest
npm run test:launcher
.venv/Scripts/python.exe -m pytest server/ -q
npm run build                  # both extensions
npm run check                  # aegis src/ parse
npm run build:e2e-isolated && npm run test:e2e:isolated     # e2e on :8172, dist-e2e
npm run test:e2e:vlm           # @vlm-tagged, needs local Qwen on :8973
```

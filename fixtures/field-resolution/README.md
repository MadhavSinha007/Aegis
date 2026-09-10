# Field-resolution eval set (field sensitivity)

**Separate from** the frozen 44-sample PII *text* eval in `fixtures/phase2/`. Different
purpose, different numbers — never merge the two.

28 hand-authored form fixtures covering the ways real sites break a label-only guess:

- standard `autocomplete` tokens (Tier 1)
- no autocomplete, generic `name`/`id`, English labels (Tier 2)
- `<table>` and Bootstrap-grid layouts with no `for=`/`aria`
- **Hindi / Devanagari** labels (आधार, मोबाइल नंबर, पिता का नाम, पिन कोड …)
- **open shadow DOM** custom widget (Tier 3)
- **same-origin iframe** payment field (Tier 3)
- label rendered as a positioned div with no `for`/`aria` link — needs OCR proximity (Tier 4)
- **recognised-and-benign** fields (search, captcha, quantity, coupon, order-number, opt-in
  checkbox) → classified as a benign kind at Tier 2, sensitivity NONE — NOT floored
- fields with **genuinely no signal** (no label, generic name like `field_42`,
  `ctl00_MainContent_tb7`) → Tier 5, default HIGH via the floor
- a field whose visible label disagrees with its `name` attribute
- benign fields (search, quantity, captcha) — must NOT resolve to a PII kind

`ground-truth.json` gives, per field: `{ fixture, selector, expectedKind,
expectedSensitivity }`. `expectedSensitivity` is the label that matters — the eval tracks
**false negatives** (a sensitive field graded NONE/LOW) as a distinct metric.

## Run

```
node scripts/eval-field-resolution.mjs
```

Writes `results/report.json`:
- `kindAccuracy`, `sensitivityAccuracy` (separate)
- `falseNegativeRate` — sensitive field misclassified as NONE/LOW, tracked distinctly
- `byTier` / `bySignal` — which tier/signal decided, and its accuracy when it decided

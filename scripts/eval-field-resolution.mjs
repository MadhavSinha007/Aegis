/**
 * Field-resolution eval. Loads each fixture page in a real browser, runs the SAME
 * resolveFieldKind + decideSensitivity + shadow/iframe accessible-name code the extension
 * uses, and grades every labelled field against fixtures/field-resolution/ground-truth.json.
 *
 * SEPARATE from the frozen 44-sample PII text eval (fixtures/phase2). Different numbers,
 * never merged.
 *
 * Reports (fixtures/field-resolution/results/report.json + stdout):
 *   - kindAccuracy, sensitivityAccuracy (separate)
 *   - falseNegativeRate  -- sensitive field graded none/low, tracked DISTINCTLY
 *   - byTier / bySignal  -- which tier/signal decided, and its accuracy when it decided
 *
 * Run:  node scripts/eval-field-resolution.mjs
 */
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fxDir = join(root, 'fixtures/field-resolution');
const pagesDir = join(fxDir, 'pages');

// --- bundle the resolver for in-page injection ------------------------------------------
const bundle = await build({
  entryPoints: [join(root, 'scripts/field-resolution-eval-entry.mjs')],
  bundle: true, format: 'iife', globalName: 'FieldEval', write: false, logLevel: 'silent',
});
const evalIIFE = bundle.outputFiles[0].text;

// --- static server for the fixtures ----------------------------------------------------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json' };
const server = createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    const buf = await readFile(join(pagesDir, rel));
    res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'text/plain' });
    res.end(buf);
  } catch {
    res.writeHead(404); res.end('not found');
  }
});
await new Promise(r => server.listen(0, r));
const port = server.address().port;
const base = `http://localhost:${port}`;

// --- ground truth --------------------------------------------------------------------
const gt = JSON.parse(await readFile(join(fxDir, 'ground-truth.json'), 'utf8')).fields;
const fixtures = [...new Set(gt.map(f => f.fixture))];
for (const f of fixtures) {
  // make sure each referenced fixture exists
  await readFile(join(pagesDir, `${f}.html`));
}

const browser = await chromium.launch();
const ctx = await browser.newContext();
const page = await ctx.newPage();

const rows = [];
for (const fixture of fixtures) {
  await page.goto(`${base}/${fixture}.html`, { waitUntil: 'networkidle' });
  await page.addScriptTag({ content: evalIIFE });
  // resolve every labelled field for this fixture
  const wanted = gt.filter(f => f.fixture === fixture);
  const got = await page.evaluate((selectors) => window.FieldEval.resolveAll(selectors), wanted.map(w => w.selector));
  for (let i = 0; i < wanted.length; i++) {
    const w = wanted[i];
    const g = got[i] || { error: 'not found' };
    rows.push({
      fixture, selector: w.selector,
      expectedKind: w.expectedKind, gotKind: g.kind ?? null,
      expectedSensitivity: w.expectedSensitivity, gotSensitivity: g.level ?? null,
      tier: g.tier ?? null, source: g.source ?? null,
      decidedBy: g.decidedBy ?? null,
      error: g.error ?? null,
    });
  }
}
await browser.close();
server.close();

// --- metrics -----------------------------------------------------------------------
const n = rows.length;
const kindHits = rows.filter(r => r.gotKind === r.expectedKind).length;
const sensHits = rows.filter(r => r.gotSensitivity === r.expectedSensitivity).length;

const RANK = { none: 0, low: 1, high: 2 };
const sensitiveRows = rows.filter(r => RANK[r.expectedSensitivity] >= RANK.low);
const falseNegatives = sensitiveRows.filter(r => RANK[r.gotSensitivity ?? 'none'] < RANK[r.expectedSensitivity]);
// The metric that matters most: a sensitive field graded none/low.
const strictFN = rows.filter(r => r.expectedSensitivity === 'high' && (r.gotSensitivity === 'none' || r.gotSensitivity === 'low'))
  .concat(rows.filter(r => r.expectedSensitivity === 'low' && r.gotSensitivity === 'none'));

const groupAcc = (key) => {
  const out = {};
  for (const r of rows) {
    const k = r[key] ?? 'none';
    (out[k] ??= { decided: 0, kindCorrect: 0, sensCorrect: 0 });
    out[k].decided++;
    if (r.gotKind === r.expectedKind) out[k].kindCorrect++;
    if (r.gotSensitivity === r.expectedSensitivity) out[k].sensCorrect++;
  }
  for (const k of Object.keys(out)) {
    out[k].kindAccuracy = +(out[k].kindCorrect / out[k].decided).toFixed(3);
    out[k].sensAccuracy = +(out[k].sensCorrect / out[k].decided).toFixed(3);
  }
  return out;
};

// Per-type recall + false-negative rate for the core PII types. Grouped by EXPECTED kind
// (folding given-name/family-name into name, all address-* into address). A strong aggregate
// can hide one type -- typically name, which has no checksum and rests on label/NER alone.
const CORE_TYPE_GROUPS = {
  aadhaar: ['aadhaar'],
  pan: ['pan'],
  mobile: ['tel', 'tel-country-code'],
  email: ['email'],
  name: ['name', 'given-name', 'family-name'],
  passport: ['passport'],
  address: ['address-line1', 'address-line2', 'address-level1', 'address-level2', 'postal-code'],
};
const perType = {};
for (const [type, kinds] of Object.entries(CORE_TYPE_GROUPS)) {
  const grp = rows.filter(r => kinds.includes(r.expectedKind));
  if (!grp.length) continue;
  const kindHit = grp.filter(r => r.expectedKind === r.gotKind).length;
  const sensHit = grp.filter(r => r.expectedSensitivity === r.gotSensitivity).length;
  // recall of the TYPE: we resolved it to a kind in the same group (not necessarily exact).
  const typeRecalled = grp.filter(r => kinds.includes(r.gotKind)).length;
  // false negative: this type graded LESS sensitive than its ground truth.
  const RANK2 = { none: 0, low: 1, high: 2, critical: 3 };
  const fn = grp.filter(r => RANK2[r.gotSensitivity ?? 'none'] < RANK2[r.expectedSensitivity]);
  perType[type] = {
    n: grp.length,
    typeRecall: +(typeRecalled / grp.length).toFixed(3),
    exactKindAccuracy: +(kindHit / grp.length).toFixed(3),
    sensitivityAccuracy: +(sensHit / grp.length).toFixed(3),
    falseNegativeRate: +(fn.length / grp.length).toFixed(3),
    falseNegatives: fn.map(r => ({ fixture: r.fixture, selector: r.selector, expected: r.expectedSensitivity, got: r.gotSensitivity })),
  };
}

const report = {
  set: 'field-resolution',
  note: 'SEPARATE from the frozen 44-sample PII text eval (fixtures/phase2). Do not merge these numbers.',
  samples: n,
  kindAccuracy: +(kindHits / n).toFixed(3),
  sensitivityAccuracy: +(sensHits / n).toFixed(3),
  falseNegativeRate: +(falseNegatives.length / Math.max(1, sensitiveRows.length)).toFixed(3),
  falseNegatives: falseNegatives.map(r => ({ fixture: r.fixture, selector: r.selector, expected: r.expectedSensitivity, got: r.gotSensitivity })),
  strictFalseNegatives: strictFN.map(r => ({ fixture: r.fixture, selector: r.selector, expected: r.expectedSensitivity, got: r.gotSensitivity })),
  perCoreType: perType,
  byTier: groupAcc('tier'),
  bySignal: groupAcc('decidedBy'),
  rows,
};

await writeFile(join(fxDir, 'results/report.json'), JSON.stringify(report, null, 2));

console.log(`\nField-resolution eval  (${n} labelled fields, ${fixtures.length} fixtures)  [separate from the PII text eval]\n`);
console.log(`  kind accuracy         ${(report.kindAccuracy * 100).toFixed(1)}%`);
console.log(`  sensitivity accuracy  ${(report.sensitivityAccuracy * 100).toFixed(1)}%`);
console.log(`  FALSE-NEGATIVE rate   ${(report.falseNegativeRate * 100).toFixed(1)}%   (sensitive graded lower — the metric that matters)`);
if (report.strictFalseNegatives.length) {
  console.log('\n  strict false negatives (sensitive -> none/low):');
  for (const f of report.strictFalseNegatives) console.log(`    ${f.fixture}  ${f.selector}  expected ${f.expected}, got ${f.got}`);
}
console.log('\n  PER CORE TYPE  (type recall / exact-kind acc / sensitivity acc / FN rate / n):');
for (const [type, v] of Object.entries(report.perCoreType)) {
  const fnFlag = v.falseNegativeRate > 0 ? '  <-- FN!' : '';
  console.log(`    ${type.padEnd(9)} ${(v.typeRecall * 100).toFixed(0)}% / ${(v.exactKindAccuracy * 100).toFixed(0)}% / ${(v.sensitivityAccuracy * 100).toFixed(0)}% / ${(v.falseNegativeRate * 100).toFixed(0)}% / ${v.n}${fnFlag}`);
  for (const f of v.falseNegatives) console.log(`        FN  ${f.fixture} ${f.selector}: expected ${f.expected}, got ${f.got}`);
}

console.log('\n  per tier (kind acc / sens acc / n):');
for (const [t, v] of Object.entries(report.byTier)) {
  console.log(`    tier ${t}   ${(v.kindAccuracy * 100).toFixed(0)}% / ${(v.sensAccuracy * 100).toFixed(0)}% / ${v.decided}`);
}
console.log('\n  per deciding signal:');
for (const [s, v] of Object.entries(report.bySignal)) {
  console.log(`    ${s.padEnd(10)} ${(v.sensAccuracy * 100).toFixed(0)}% sens acc / ${v.decided} decided`);
}
console.log(`\n  full report -> fixtures/field-resolution/results/report.json\n`);

process.exit(report.strictFalseNegatives.length > 0 ? 1 : 0);

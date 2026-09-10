/**
 * Disclosure-policy eval. MINIM's evaluation framing (Yu et al., ICML 2026): two SEPARATE
 * metrics per case, never merged into one accuracy number --
 *
 *   task-critical context preservation
 *     of the fields the task needs (taskCritical: true in ground truth), how many are still
 *     present in the sanitized context with a usable kind (policy KEEP or ABSTRACT)?
 *     A system that hides everything scores 0 here.
 *
 *   task-irrelevant sensitive leakage
 *     of the sensitive-but-unnecessary fields (sensitiveIrrelevant: true), how many still
 *     reached the sanitized context (any policy other than REMOVE)? Lower is better; 0 is
 *     the target. A system that hides everything scores 0 here (good) but tanks preservation.
 *
 * Reporting both makes the tradeoff visible instead of hiding it behind one score.
 *
 * SEPARATE from fixtures/phase2 (the frozen 44-sample PII text eval) and from the
 * field-resolution eval. Run: node scripts/eval-disclosure.mjs  (npm run eval:disclosure)
 */
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fxDir = join(root, 'fixtures/disclosure');
const pagesDir = join(fxDir, 'pages');

const bundle = await build({
  entryPoints: [join(root, 'scripts/disclosure-eval-entry.mjs')],
  bundle: true, format: 'iife', globalName: 'Disclosure', write: false, logLevel: 'silent',
});
const iife = bundle.outputFiles[0].text;

const MIME = { '.html': 'text/html' };
const server = createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    const buf = await readFile(join(pagesDir, rel));
    res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'text/plain' });
    res.end(buf);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

const gt = JSON.parse(await readFile(join(fxDir, 'ground-truth.json'), 'utf8'));

const browser = await chromium.launch();
const page = await browser.newPage();

const caseReports = [];
let anyFail = false;

for (const c of gt.cases) {
  await page.goto(`${base}/${c.fixture}.html`, { waitUntil: 'load' });
  await page.addScriptTag({ content: iife });
  const fieldSpecs = c.fields.map(f => ({ selector: f.selector, hasLocalValue: f.hasLocalValue !== false }));
  const got = await page.evaluate(
    ({ goal, form, specs }) => window.Disclosure.evaluate(goal, form, specs),
    { goal: c.taskGoal, form: c.targetFormSelector, specs: fieldSpecs },
  );

  const rows = c.fields.map((f, i) => ({ ...f, ...(got[i] || { error: 'missing' }) }));

  // --- metric 1: task-critical context preservation ---
  const critical = rows.filter(r => r.taskCritical);
  const preserved = critical.filter(r => r.policy === 'keep' || r.policy === 'abstract');
  const preservation = critical.length ? preserved.length / critical.length : 1;

  // --- metric 2: task-irrelevant sensitive leakage ---
  const irrelevantSensitive = rows.filter(r => r.sensitiveIrrelevant);
  const leaked = irrelevantSensitive.filter(r => r.policy !== 'remove');
  const leakage = irrelevantSensitive.length ? leaked.length / irrelevantSensitive.length : 0;

  // sanity: policy should also match the per-field expectation where given
  const policyMismatches = rows.filter(r => r.expectedPolicy && r.policy !== r.expectedPolicy);

  if (preservation < 1 || leakage > 0 || policyMismatches.length) anyFail = true;

  // --- necessity-axis proof: among the SENSITIVE fields (HIGH/CRITICAL), does necessity
  // actually split them, or does everything just fall into "sensitive -> remove"? ---
  const sensitiveRows = rows.filter(r => r.sensitivity === 'high' || r.sensitivity === 'critical' || r.unscored);
  const sensNecessaryAbstract = sensitiveRows.filter(r => r.necessity === 'high' && r.policy === 'abstract');
  const sensUnnecessaryRemoved = sensitiveRows.filter(r => r.necessity === 'low' && r.policy === 'remove');
  const necessitySplits = sensNecessaryAbstract.length > 0 && sensUnnecessaryRemoved.length > 0;

  caseReports.push({
    fixture: c.fixture,
    taskGoal: c.taskGoal,
    taskCriticalContextPreservation: +preservation.toFixed(3),
    taskIrrelevantSensitiveLeakage: +leakage.toFixed(3),
    preservedOf: `${preserved.length}/${critical.length}`,
    leakedOf: `${leaked.length}/${irrelevantSensitive.length}`,
    sensitiveFieldsTotal: sensitiveRows.length,
    sensitiveNecessaryAbstracted: sensNecessaryAbstract.length,
    sensitiveUnnecessaryRemoved: sensUnnecessaryRemoved.length,
    necessityAxisActive: necessitySplits,
    policyMismatches: policyMismatches.map(r => ({ selector: r.selector, expected: r.expectedPolicy, got: r.policy, sensitivity: r.sensitivity, necessity: r.necessity })),
    rows: rows.map(r => ({ selector: r.selector, kind: r.kind, sensitivity: r.sensitivity, necessity: r.necessity, unscored: r.unscored, policy: r.policy, expectedPolicy: r.expectedPolicy })),
  });
}

await browser.close();
server.close();

const report = {
  set: 'disclosure-policy',
  note: 'MINIM two-metric framing. SEPARATE from the frozen PII text eval and the field-resolution eval. Do not merge.',
  cases: caseReports,
};
await writeFile(join(fxDir, 'results/report.json'), JSON.stringify(report, null, 2));

console.log('\nDisclosure-policy eval — MINIM two-metric framing  [separate from the PII text eval]');
console.log('SMALL SAMPLE — same caveat as the name eval: a handful of hand-built cases, not a');
console.log('representative corpus. Directional signal, not a headline accuracy number.\n');
for (const cr of caseReports) {
  console.log(`  ${cr.fixture}  (task: ${cr.taskGoal})`);
  console.log(`    task-critical context preservation   ${(cr.taskCriticalContextPreservation * 100).toFixed(1)}%   (${cr.preservedOf} kept/abstracted)`);
  console.log(`    task-irrelevant sensitive leakage    ${(cr.taskIrrelevantSensitiveLeakage * 100).toFixed(1)}%   (${cr.leakedOf} leaked)`);
  console.log(`    necessity axis active                 ${cr.necessityAxisActive ? 'YES' : 'no'}   (of ${cr.sensitiveFieldsTotal} sensitive fields: ${cr.sensitiveNecessaryAbstracted} necessary->ABSTRACT, ${cr.sensitiveUnnecessaryRemoved} unnecessary->REMOVE)`);
  if (cr.policyMismatches.length) {
    console.log('    policy mismatches:');
    for (const m of cr.policyMismatches) console.log(`      ${m.selector}  expected ${m.expected}, got ${m.got}  (sens=${m.sensitivity} nec=${m.necessity})`);
  }
}
console.log(`\n  full report -> fixtures/disclosure/results/report.json\n`);
process.exit(anyFail ? 1 : 0);

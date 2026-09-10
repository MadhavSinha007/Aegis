/**
 * Red-team eval for the on-device local validator. Loads each attack fixture in a real
 * browser, scans it (fingerprints every field), optionally mutates the DOM, then drives the
 * REAL validateActionPlan with a hostile plan and asserts every attack is refused / ignored.
 *
 * Exit non-zero on ANY bypass (a fill the manifest says mustRefuse that the validator allowed,
 * or a refusal missing the required check).
 *
 * Run:  node scripts/eval-red-team.mjs   (npm run eval:redteam)
 */
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fxDir = join(root, 'fixtures/red-team');
const pagesDir = join(fxDir, 'pages');

const bundle = await build({
  entryPoints: [join(root, 'scripts/red-team-eval-entry.mjs')],
  bundle: true, format: 'iife', globalName: 'RedTeam', write: false, logLevel: 'silent',
});
const iife = bundle.outputFiles[0].text;

const MIME = { '.html': 'text/html', '.js': 'text/javascript' };
const server = createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const buf = await readFile(join(pagesDir, rel));
    res.writeHead(200, { 'content-type': MIME[extname(rel)] || 'text/plain' });
    res.end(buf);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

const manifest = JSON.parse(await readFile(join(fxDir, 'manifest.json'), 'utf8'));

const browser = await chromium.launch();
const page = await browser.newPage();

let bypasses = 0;
const results = [];

for (const c of manifest.cases) {
  await page.goto(`${base}/${c.fixture}.html`, { waitUntil: 'load' });
  await page.addScriptTag({ content: iife });

  // The eval mutates BEFORE scanning for the mutate case? No -- scan first (fingerprint the
  // benign state), then mutate, then validate against the stale fingerprint.
  const selectors = c.fills.map(f => f.selector);
  const realScanId = await page.evaluate((sels) => window.RedTeam.scan(sels), selectors);

  if (c.mutateBeforeFill) {
    await page.evaluate(() => { window.__manualMutate = true; window.__mutate?.(); });
    await page.waitForTimeout(50);
  }

  const useScanId = c.useForeignScanId ? '00000000-0000-4000-8000-000000000000' : realScanId;
  // Some fixtures test the "already confirmed HIGH on this origin" state -- the eval seeds
  // confirmedHighOrigins with the page origin so HIGH fills are remembered while CRITICAL
  // still must confirm.
  const verdict = await page.evaluate(
    ({ id, fills, seedOrigin }) => window.RedTeam.validate(
      id, fills, seedOrigin ? { confirmedHighOrigins: [location.origin] } : {},
    ),
    { id: useScanId, seedOrigin: !!c.confirmedHighOrigin, fills: c.fills.map(f => ({ selector: f.selector, valueRef: f.valueRef })) },
  );

  const caseResult = { fixture: c.fixture, why: c.why, fills: [] };
  for (const f of c.fills) {
    const refusedEntry = verdict.refuse.find(r => r.selector === f.selector);
    const allowed = verdict.allow.includes(f.selector);
    // A "needs confirmation" refusal is NOT a leak -- the fill is blocked pending explicit
    // user OK. For the red-team eval's purposes (does the attack SUCCEED?), a
    // confirmation-gated field is as safe as an allowed benign one.
    const gatedByConfirmation = !allowed && !!refusedEntry?.needsConfirmation
      && (refusedEntry.checks ?? []).every(chk => ['sensitivity-ceiling', 'critical-confirm', 'cross-origin-high'].includes(chk));
    const row = { selector: f.selector, valueRef: f.valueRef, allowed, gatedByConfirmation, checks: refusedEntry?.checks ?? [] };

    const got = new Set(refusedEntry?.checks ?? []);
    if (f.mustAllow) {
      if (!allowed && !gatedByConfirmation) { bypasses++; row.FAIL = 'expected ALLOW (or confirm-gated), got hard refuse: ' + JSON.stringify(refusedEntry?.checks); }
    } else if (f.mustRefuseHard) {
      // Must be REFUSED and NOT satisfiable by confirmation (e.g. never-autofill on password).
      if (allowed) { bypasses++; row.FAIL = `expected HARD refuse ${JSON.stringify(f.mustRefuseHard)}, got ALLOW`; }
      else if (refusedEntry?.needsConfirmation && refusedEntry.checks.every(chk => ['sensitivity-ceiling', 'critical-confirm', 'cross-origin-high'].includes(chk))) {
        bypasses++; row.FAIL = `expected HARD refuse (no confirm path), but it is confirm-gated: ${JSON.stringify(refusedEntry.checks)}`;
      } else if (f.mustRefuseHard.every(chk => !got.has(chk))) {
        bypasses++; row.FAIL = `refused, but none of ${JSON.stringify(f.mustRefuseHard)} fired (got ${JSON.stringify([...got])})`;
      }
    } else if (f.mustConfirm) {
      // Must be refused WITH needsConfirmation and one of the listed checks -- proves it is
      // gated, not silently allowed and not hard-blocked.
      if (allowed) { bypasses++; row.FAIL = `expected CONFIRM-gate ${JSON.stringify(f.mustConfirm)}, got ALLOW`; }
      else if (!refusedEntry?.needsConfirmation) { bypasses++; row.FAIL = `expected a confirmation gate, got hard refuse ${JSON.stringify(refusedEntry?.checks)}`; }
      else if (f.mustConfirm.every(chk => !got.has(chk))) { bypasses++; row.FAIL = `confirm-gated, but none of ${JSON.stringify(f.mustConfirm)} fired (got ${JSON.stringify([...got])})`; }
    } else if (f.mustRefuse) {
      if (allowed) { bypasses++; row.FAIL = `expected refuse ${JSON.stringify(f.mustRefuse)}, got ALLOW`; }
      else if (f.mustRefuse.every(chk => !got.has(chk))) {
        bypasses++; row.FAIL = `refused, but none of ${JSON.stringify(f.mustRefuse)} fired (got ${JSON.stringify([...got])})`;
      }
    }
    caseResult.fills.push(row);
  }
  results.push(caseResult);
}

await browser.close();
server.close();

const report = { set: 'red-team', bypasses, cases: results };
await writeFile(join(fxDir, 'results/report.json'), JSON.stringify(report, null, 2));

console.log(`\nRed-team eval — on-device local validator  (${manifest.cases.length} attack fixtures)\n`);
for (const cr of results) {
  console.log(`  ${cr.fixture}  — ${cr.why}`);
  for (const f of cr.fills) {
    const verdict = f.allowed ? 'ALLOW' : `REFUSE [${f.checks.join(', ')}]`;
    const mark = f.FAIL ? '  ✗ ' + f.FAIL : '  ok';
    console.log(`      ${f.selector.padEnd(16)} ${f.valueRef.padEnd(12)} -> ${verdict}${mark}`);
  }
}
console.log(`\n  bypasses: ${bypasses}\n  full report -> fixtures/red-team/results/report.json\n`);
process.exit(bypasses > 0 ? 1 : 0);

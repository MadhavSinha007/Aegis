/**
 * Step 1 instrumentation: for every field on a real form, print which cascade tier resolved
 * its kind, the kind, the sensitivity + which signal produced it, the necessity + why, and
 * the final disclosure policy. Read-only -- changes nothing. Run BEFORE touching any code.
 *
 *   node scripts/debug-field-sensitivity.mjs [fixture-name]     (default: normal-mix)
 */
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = process.argv[2] || 'normal-mix';
const pagesDir = join(root, 'fixtures/disclosure/pages');

const bundle = await build({
  entryPoints: [join(root, 'scripts/debug-field-sensitivity-entry.mjs')],
  bundle: true, format: 'iife', globalName: 'Dbg', write: false, logLevel: 'silent',
});
const iife = bundle.outputFiles[0].text;

const server = createServer(async (req, res) => {
  try {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
    const buf = await readFile(join(pagesDir, rel));
    res.writeHead(200, { 'content-type': extname(rel) === '.html' ? 'text/html' : 'text/plain' });
    res.end(buf);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(r => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(`${base}/${fixture}.html`, { waitUntil: 'load' });
await page.addScriptTag({ content: iife });

const rows = await page.evaluate(() => window.Dbg.inspect('fill-shipping-address', '#contact'));

await browser.close();
server.close();

console.log(`\n=== field sensitivity debug: ${fixture} (task: fill-shipping-address) ===\n`);
const tierCount = {};
for (const r of rows) {
  tierCount[r.tier] = (tierCount[r.tier] || 0) + 1;
  console.log(`  ${r.selector}`);
  console.log(`    tier ${r.tier} (${r.source})  ->  kind=${r.kind}  conf=${r.confidence.toFixed(2)}`);
  console.log(`    sensitivity=${r.sensitivity.toUpperCase()}  via ${r.sensitivitySignal}`);
  console.log(`    necessity=${r.necessity.toUpperCase()} (${r.necessityScore.toFixed(2)})  -- ${r.necessityWhy}`);
  console.log(`    disclosure_policy = ${r.policy.toUpperCase()}   (${r.policyWhy})`);
  console.log('');
}

const total = rows.length;
console.log('--- cascade tier distribution ---');
for (const t of [1, 2, 3, 4, 5]) {
  const n = tierCount[t] || 0;
  const label = { 1: 'autocomplete', 2: 'attribute/label', 3: 'accessible-name(boundary)', 4: 'OCR proximity', 5: 'UNRESOLVED' }[t];
  console.log(`  tier ${t} ${label.padEnd(28)} ${n}/${total}  (${((n / total) * 100).toFixed(0)}%)`);
}
const unresolved = tierCount[5] || 0;
console.log(`\n  unresolved fraction: ${((unresolved / total) * 100).toFixed(0)}%`);
const high = rows.filter(r => r.sensitivity === 'high').length;
console.log(`  fields graded HIGH:  ${high}/${total}  (${((high / total) * 100).toFixed(0)}%)`);
const removed = rows.filter(r => r.policy === 'remove').length;
console.log(`  fields REMOVEd:      ${removed}/${total}\n`);

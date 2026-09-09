#!/usr/bin/env node
// Parse-checks every source file so syntax errors surface before you reload the
// extension and stare at an empty popup wondering what happened.
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

// vm.SourceTextModule only exists under --experimental-vm-modules. Re-exec ourselves
// with the flag rather than making every caller remember it (Node >= 20).
if (typeof vm.SourceTextModule !== 'function') {
  const r = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  process.exit(r.status ?? 1);
}

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
let failed = 0, checked = 0;

async function walk(dir) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { await walk(p); continue; }
    const ext = extname(e.name);
    const body = await readFile(p, 'utf8');
    try {
      if (ext === '.js') new vm.SourceTextModule(body, { identifier: p });
      else if (ext === '.json') JSON.parse(body);
      else continue;
      checked++;
    } catch (err) {
      failed++;
      console.error(`FAIL ${p}\n  ${err.message}`);
    }
  }
}

await walk(src);
console.log(failed ? `${failed} file(s) failed, ${checked} ok` : `all ${checked} files parse`);
process.exit(failed ? 1 : 0);

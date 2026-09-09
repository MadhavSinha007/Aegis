#!/usr/bin/env node
/**
 * Unified build for the merged repo.
 *
 * Two extensions now live side by side in this tree and this script builds both:
 *
 *   1. Aegis Phase 1 shell  (src/*.js)      -> dist/chrome, dist/firefox
 *      Plain ES modules, no bundler. `scripts/build-aegis.mjs`.
 *
 *   2. On-device Privacy Agent (extension/*.ts) -> dist/
 *      esbuild bundle + packaged ONNX/WASM. `scripts/build-privacy-agent.mjs`.
 *      Needs `npm run model:download` first; if the model artifacts or the
 *      esbuild dependency are missing this stage is skipped with a warning
 *      rather than failing the whole build, so a fresh clone can still produce
 *      the Aegis unpacked targets immediately.
 *
 * Run a single side directly with `npm run build:aegis` or `npm run build:privacy`.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const passthroughArgs = process.argv.slice(2);

function run(script, { fatal }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, script), ...passthroughArgs], {
      stdio: 'inherit',
    });
    child.on('exit', (code) => {
      if (code === 0) return resolve(true);
      if (fatal) {
        console.error(`\n${script} failed (exit ${code}).\n`);
        process.exit(code ?? 1);
      }
      console.warn(
        `\n  warning: ${script} did not complete (exit ${code}).\n` +
          '  The Privacy Agent build needs `npm install` and `npm run model:download`.\n' +
          '  Aegis dist/chrome and dist/firefox were still built.\n',
      );
      resolve(false);
    });
  });
}

console.log('building Aegis Phase 1 shell -> dist/chrome, dist/firefox');
await run('build-aegis.mjs', { fatal: true });

console.log('\nbuilding On-device Privacy Agent -> dist/');
await run('build-privacy-agent.mjs', { fatal: false });

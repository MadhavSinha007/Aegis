#!/usr/bin/env node
/**
 * No bundler yet — the source is plain ES modules and loads as-is.
 * This copies src/ into dist/<target>/ and drops in the right manifest.
 *
 * A bundler arrives in Phase 3, when ONNX Runtime Web needs its wasm assets
 * resolved. Until then, staying build-free means "load unpacked" works the
 * instant you clone the repo.
 */
import { cp, mkdir, rm, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');
const targets = ['chrome', 'firefox'];
const skip = new Set(['manifest.chrome.json', 'manifest.firefox.json']);

const rel = (p) => relative(root, p);

/** Empty source files are the single most common scaffold mistake. Name them all
 *  at once rather than dying on whichever one the loop reached first. */
async function findEmpty(dir, out = []) {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { await findEmpty(p, out); continue; }
    if (e.name === '.gitkeep') continue;
    if ((await stat(p)).size === 0) out.push(rel(p));
  }
  return out;
}

async function loadManifest(target) {
  const path = join(src, `manifest.${target}.json`);
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    throw new Error(`${rel(path)} is missing.`);
  }
  if (!raw.trim()) {
    throw new Error(`${rel(path)} is empty. Paste the manifest contents into it.`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`${rel(path)} is not valid JSON — ${err.message}`);
  }
}

async function buildTarget(target) {
  const manifest = await loadManifest(target);
  const out = join(root, 'dist', target);

  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  for (const entry of await readdir(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    await cp(join(src, entry.name), join(out, entry.name), { recursive: true });
  }
  await writeFile(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  // Every path the manifest points at must actually exist, or the browser will
  // load the extension and then fail silently in a way that looks like your code.
  const referenced = [
    manifest.background?.service_worker,
    ...(manifest.background?.scripts ?? []),
    manifest.action?.default_popup,
  ].filter(Boolean);

  const missing = [];
  for (const r of referenced) {
    try { await stat(join(out, r)); } catch { missing.push(r); }
  }
  if (missing.length) {
    throw new Error(`manifest references files that were not copied: ${missing.join(', ')}`);
  }

  return referenced.length;
}

const empty = await findEmpty(src);
if (empty.length) {
  console.warn(`\n  warning: ${empty.length} empty source file(s) — the extension will not work until these are filled in:`);
  for (const p of empty) console.warn(`    ${p}`);
  console.warn('');
}

let failed = 0;
for (const target of targets) {
  try {
    const n = await buildTarget(target);
    console.log(`  ok    dist/${target}  (${n} entry point${n === 1 ? '' : 's'} verified)`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  dist/${target}  ${err.message}`);
  }
}

if (failed) {
  console.error(`\n${failed} of ${targets.length} targets failed.\n`);
  process.exit(1);
}
console.log(`\nbuilt ${targets.length} targets.\n`);

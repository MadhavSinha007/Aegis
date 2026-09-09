#!/usr/bin/env node
// Minimal launcher for the device-local analyzer service (server/analyzer.py) on
// .venv-analyzer (CPython 3.12). Loopback-only, port 8271. up | status | down.
import { spawn, execSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { resolve } from 'node:path';

const PORT = Number(process.env.ANALYZER_PORT || 8271);
const root = resolve(process.argv[1], '..', '..');
const py = resolve(root, '.venv-analyzer/Scripts/python.exe');
const cmd = process.argv[2] || 'status';

function pidsOnPort() {
  try {
    const out = execSync(`powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort ${PORT} -State Listen -ErrorAction SilentlyContinue).OwningProcess"`, { encoding: 'utf8' });
    return [...new Set(out.split(/\s+/).map(s => s.trim()).filter(Boolean))];
  } catch { return []; }
}

if (cmd === 'status') {
  const pids = pidsOnPort();
  console.log(pids.length ? `analyzer :${PORT} up (pid ${pids.join(', ')})` : `analyzer :${PORT} down`);
  process.exit(0);
}

if (cmd === 'down') {
  const pids = pidsOnPort();
  for (const pid of pids) { try { execSync(`taskkill /PID ${pid} /F /T`); } catch { /* gone */ } }
  console.log(pids.length ? `stopped analyzer pid ${pids.join(', ')}` : 'analyzer was not running');
  process.exit(0);
}

if (cmd === 'up') {
  if (!existsSync(py)) {
    console.error('.venv-analyzer not found. Create it:\n  uv venv .venv-analyzer --python 3.12\n  uv pip install --python .venv-analyzer/Scripts/python.exe -r server/requirements-analyzer.txt');
    process.exit(1);
  }
  if (pidsOnPort().length) { console.log(`analyzer :${PORT} already up`); process.exit(0); }
  mkdirSync(resolve(root, 'test-results'), { recursive: true });
  const log = openSync(resolve(root, 'test-results/analyzer.log'), 'a');
  const child = spawn(py, ['-m', 'uvicorn', 'server.analyzer:analyzer_app', '--host', '127.0.0.1', '--port', String(PORT), '--no-access-log'], {
    cwd: root, detached: true, stdio: ['ignore', log, log],
  });
  child.unref();
  console.log(`analyzer starting on :${PORT} (pid ${child.pid}); log: test-results/analyzer.log`);
  process.exit(0);
}

console.error(`unknown command "${cmd}" (use: up | status | down)`);
process.exit(1);

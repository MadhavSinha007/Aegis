import { OP, envelope } from '../lib/protocol.js';

const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

let snapshot = null;
let filter = 'all';

const FRIENDLY = {
  no_active_tab: 'No active tab found. Focus a browser tab and try again.',
  restricted_page: 'Browsers block extensions on this page. Open a normal website and scan again.',
  inject_failed: 'Could not run in this page. Reload the tab, then scan again.',
  content_timeout: 'The page did not answer in time. Reload the tab and scan again.',
  capture_failed: 'Screen capture was refused by the browser.',
};

function showMessage(text) {
  const el = $('msg');
  if (!text) { el.hidden = true; return; }
  el.textContent = text;
  el.hidden = false;
}

function reveal(...ids) { for (const id of ids) $(id).hidden = false; }

function renderTable() {
  const body = $('tbody');
  body.textContent = '';
  if (!snapshot) return;

  const rows = snapshot.elements.filter((e) => {
    if (filter === 'sensitive') return e.sensitivity.level !== 'none';
    if (filter === 'unnamed') return !e.name;
    return true;
  });

  for (const e of rows) {
    const tr = document.createElement('tr');
    tr.className = e.sensitivity.level;

    const id = document.createElement('td');
    id.className = 'idc';
    id.textContent = e.id;

    const role = document.createElement('td');
    role.className = 'role';
    role.textContent = e.type ? `${e.role}:${e.type}` : e.role;

    const name = document.createElement('td');
    name.className = e.name ? 'nm' : 'nm none';
    name.textContent = e.name || 'no accessible name';
    name.title = e.name || '';
    if (e.sensitivity.reasons.length) {
      const why = document.createElement('span');
      why.className = 'why';
      why.textContent = e.sensitivity.reasons.join(', ');
      name.append(why);
    }

    const box = document.createElement('td');
    box.className = 'box';
    box.textContent = `${Math.round(e.rect.x)},${Math.round(e.rect.y)} ${Math.round(e.rect.w)}\u00d7${Math.round(e.rect.h)}`;

    tr.append(id, role, name, box);
    body.append(tr);
  }
}

function render(result) {
  snapshot = result.snapshot;
  const s = snapshot.stats;

  $('site').textContent = snapshot.url.replace(/^https?:\/\//, '').slice(0, 52);

  $('n-elements').textContent = s.elements;
  $('n-opaque').textContent = s.opaqueRegions;
  $('n-sensitive').textContent = s.sensitiveHigh + s.sensitiveLow;
  $('n-text').textContent = s.textRuns;

  const pct = s.viewportPixels ? Math.min(100, (s.opaquePixels / s.viewportPixels) * 100) : 0;
  $('pixel-fill').style.width = `${pct.toFixed(1)}%`;
  $('pixel-pct').textContent = `${pct.toFixed(1)}%`;

  $('t-inject').textContent = `${result.timings.inject}ms`;
  $('t-snapshot').textContent = `${result.timings.snapshot}ms`;
  $('t-capture').textContent = `${result.timings.capture}ms`;
  $('t-total').textContent = `${result.timings.total}ms`;

  if (result.capture) {
    $('shot').src = result.capture.dataUrl;
    $('shot-note').textContent =
      `${result.capture.srcW}\u00d7${result.capture.srcH} \u2192 ${result.capture.w}\u00d7${result.capture.h} \u00b7 ` +
      `${(result.capture.bytes / 1024).toFixed(0)} KB \u00b7 never leaves this machine`;
    reveal('shot-wrap');
  }

  renderTable();
  reveal('readout', 'budget', 'timing', 'table-wrap');
  $('copy').disabled = false;
}

async function scan() {
  const btn = $('scan');
  btn.disabled = true;
  btn.textContent = 'Scanning\u2026';
  showMessage('');

  try {
    const res = await api.runtime.sendMessage(
      envelope(OP.AGENT_SCAN, { overlay: $('overlay').checked }),
    );
    if (!res) { showMessage('The extension background did not respond. Reload the extension.'); return; }
    if (res.error) {
      showMessage(FRIENDLY[res.error.code] || `${res.error.code}: ${res.error.detail}`);
      return;
    }
    if (res.payload.captureError) {
      showMessage(`Elements read successfully, but capture failed: ${res.payload.captureError}`);
    }
    render(res.payload);
  } catch (e) {
    showMessage(String(e?.message || e));
  } finally {
    btn.disabled = false;
    btn.textContent = 'Scan page';
  }
}

$('scan').addEventListener('click', scan);

$('overlay').addEventListener('change', (e) => {
  api.runtime.sendMessage(envelope(OP.AGENT_OVERLAY_TOGGLE, { on: e.target.checked }));
});

document.querySelectorAll('.chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.querySelectorAll('.chip').forEach((c) => c.classList.toggle('is-on', c === chip));
    filter = chip.dataset.filter;
    renderTable();
  });
});

$('copy').addEventListener('click', async () => {
  if (!snapshot) return;
  await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2));
  const b = $('copy');
  b.textContent = 'Copied';
  setTimeout(() => { b.textContent = 'Copy snapshot JSON'; }, 1200);
});

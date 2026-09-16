/**
 * MCP relay page logic. Connects to the Aegis extension exactly the way the standalone chat
 * page already does (chrome.runtime.connect, externally_connectable -- see
 * extension/background.ts's onConnectExternal listener and extension/mcp-bridge.ts), then
 * long-polls this same server for queued MCP jobs (server/mcp_bridge.py), forwards each one to
 * the extension over the port, and posts the extension's answer back to the server -- which is
 * what server/mcp_server.py's tools (called by an external MCP agent) actually receive.
 *
 * This file has NO pipeline logic of its own: it never scans, validates, or executes anything.
 * It only relays job payloads and renders one thing locally -- a confirmation dialog -- when
 * the extension asks a human to approve a CRITICAL-tier fill or a click/submit/navigate step,
 * the same gate chat already enforces.
 */
(() => {
  const dot = document.getElementById('dot');
  const label = document.getElementById('label');
  const connectBtn = document.getElementById('connect');
  const disconnectBtn = document.getElementById('disconnect');
  const logEl = document.getElementById('log');
  const confirmCard = document.getElementById('confirm');
  const confirmDetail = document.getElementById('confirm-detail');
  const confirmReasons = document.getElementById('confirm-reasons');
  const confirmAllow = document.getElementById('confirm-allow');
  const confirmDeny = document.getElementById('confirm-deny');

  let port = null;
  let polling = false;
  let pendingConfirmAnswer = null;

  function log(line) {
    const t = new Date().toLocaleTimeString();
    logEl.textContent = `[${t}] ${line}\n` + logEl.textContent;
  }
  function setState(state) {
    dot.dataset.state = state;
    label.textContent = { 'not-connected': 'Not connected', connecting: 'Connecting…',
      connected: 'Connected', error: 'Connection failed' }[state] || state;
    connectBtn.hidden = state === 'connected';
    disconnectBtn.hidden = state !== 'connected';
  }

  function showConfirm(detail, reasons) {
    confirmDetail.textContent = detail;
    confirmReasons.innerHTML = '';
    for (const r of reasons || []) { const li = document.createElement('li'); li.textContent = r; confirmReasons.append(li); }
    confirmCard.classList.add('open');
    return new Promise(resolve => { pendingConfirmAnswer = resolve; });
  }
  function closeConfirm() { confirmCard.classList.remove('open'); pendingConfirmAnswer = null; }
  confirmAllow.addEventListener('click', () => { const r = pendingConfirmAnswer; closeConfirm(); r?.(true); });
  confirmDeny.addEventListener('click', () => { const r = pendingConfirmAnswer; closeConfirm(); r?.(false); });

  /** Sends one job to the extension over the port and waits for its matching *_RESULT message. */
  function sendToExtension(type, requestId, extra) {
    return new Promise((resolve, reject) => {
      if (!port) { reject(new Error('not connected')); return; }
      const onMessage = m => {
        if (m?.type === 'MCP_CONFIRM_REQUEST' && m.requestId === requestId) {
          // Deliberately built from STRUCTURAL fields only (type/ref/url) -- never the
          // MCP-supplied `rationale` free text, which an untrusted or compromised caller could
          // craft to mislead the human clicking Allow. This mirrors chat's own confirm dialogs
          // (extension/browser-tools.ts's describeBrowserAction), which never surface a
          // caller's own explanation as the thing a person is asked to trust.
          const stepLabel = m.step?.type === 'navigate' ? `Navigate to ${m.step.url}` : `${m.step?.type} ${m.step?.ref || ''}`;
          void showConfirm(stepLabel, m.reasons).then(approved => {
            try { port.postMessage({ type: 'MCP_CONFIRM_RESPONSE', confirmId: m.confirmId, approved }); } catch { /* closed */ }
          });
          return;
        }
        if (m?.requestId === requestId && String(m?.type || '').endsWith('_RESULT') && m.type !== 'MCP_CONFIRM_RESPONSE') {
          port.onMessage.removeListener(onMessage);
          resolve(m);
        }
      };
      port.onMessage.addListener(onMessage);
      try { port.postMessage({ type, requestId, ...extra }); } catch (e) { port.onMessage.removeListener(onMessage); reject(e); }
    });
  }

  const JOB_MESSAGE_TYPE = { scan_page: 'MCP_SCAN', get_fillable_kinds: 'MCP_FILLABLE', propose_action: 'MCP_PROPOSE', execute_approved: 'MCP_EXECUTE' };

  async function pollLoop() {
    while (port) {
      try {
        const res = await fetch('/api/mcp/next');
        const { job } = await res.json();
        if (!job) { await new Promise(r => setTimeout(r, 1000)); continue; }
        log(`Job received: ${job.kind}`);
        const messageType = JOB_MESSAGE_TYPE[job.kind];
        let result;
        try {
          result = await sendToExtension(messageType, job.id, job.payload);
        } catch (e) {
          result = { ok: false, error: String(e?.message || e) };
        }
        log(`Job ${job.kind} -> ${result.ok ? 'ok' : 'error: ' + (result.error || 'refused')}`);
        await fetch(`/api/mcp/next/${job.id}/result`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result),
        });
      } catch (e) {
        log(`Poll error: ${e?.message || e}`);
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  }

  async function connect() {
    setState('connecting');
    let extensionId;
    try {
      const r = await fetch('/api/extension-id');
      extensionId = (await r.json()).extensionId;
    } catch { extensionId = null; }
    if (!extensionId || typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connect) {
      setState('error'); log('Could not reach the extension. Is Aegis installed and running?'); return;
    }
    try {
      port = chrome.runtime.connect(extensionId, { name: 'privacy-mcp-relay' });
    } catch { port = null; }
    if (!port) { setState('error'); return; }
    const timeout = setTimeout(() => { if (dot.dataset.state === 'connecting') { setState('error'); port = null; } }, 6000);
    port.onMessage.addListener(m => {
      if (m?.type === 'MCP_RELAY_HANDSHAKE_RESULT') {
        clearTimeout(timeout);
        if (m.ok) { setState('connected'); log('Connected to extension.'); if (!polling) { polling = true; void pollLoop(); } }
        else { setState('error'); port = null; }
      }
    });
    port.onDisconnect.addListener(() => {
      clearTimeout(timeout);
      port = null; polling = false;
      setState('not-connected');
      log('Disconnected from extension.');
    });
    try { port.postMessage({ type: 'MCP_RELAY_HANDSHAKE' }); }
    catch { clearTimeout(timeout); setState('error'); port = null; }
  }

  function disconnect() {
    if (port) { try { port.disconnect(); } catch { /* already gone */ } }
    port = null; polling = false;
    setState('not-connected');
  }

  connectBtn.addEventListener('click', () => { void connect(); });
  disconnectBtn.addEventListener('click', disconnect);
  setState('not-connected');
})();

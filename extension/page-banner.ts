// On-page "sign-in form detected" banner. Injected on demand (never declared in manifest.json)
// only AFTER background.ts's own local, structural page-role scan (browser-tools.ts's
// observeDocument()) has already proved a login form exists -- this file never inspects the
// page itself, never reads field values, and never calls the network. It only renders a small
// status card and reports two user actions back to background.ts: approve or dismiss.
(() => {
  const world = globalThis as typeof globalThis & { aegisBannerInstalled?: boolean };
  if (world.aegisBannerInstalled) return;
  world.aegisBannerInstalled = true;

  const HOST_ID = '__aegis_banner';
  let host: HTMLElement | null = null;
  let shadow: ShadowRoot | null = null;
  let card: HTMLElement | null = null;
  let autoHideTimer: ReturnType<typeof setTimeout> | undefined;

  function ensureHost(): { shadow: ShadowRoot; card: HTMLElement } {
    if (host?.isConnected && shadow && card) return { shadow, card };
    host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'all:initial;position:fixed;top:16px;right:16px;z-index:2147483647;';
    shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .card{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
        background:#1c1730;color:#f4f1ff;border:1px solid #6d5fc7;border-radius:10px;
        padding:12px 14px;min-width:250px;max-width:320px;box-shadow:0 10px 28px rgba(0,0,0,.4);
        display:flex;flex-direction:column;gap:8px;}
      .row{display:flex;align-items:center;gap:8px;}
      .dot{width:8px;height:8px;border-radius:50%;background:#8b7ff0;flex:none;}
      .dot.busy{animation:aegis-pulse 1s ease-in-out infinite;}
      @keyframes aegis-pulse{0%,100%{opacity:.3}50%{opacity:1}}
      .title{font-weight:600;letter-spacing:.01em;}
      .msg{opacity:.88;}
      .actions{display:flex;gap:8px;justify-content:flex-end;margin-top:2px;}
      button{font:inherit;border:none;border-radius:6px;padding:5px 11px;cursor:pointer;}
      button:focus-visible{outline:2px solid #b3a6ff;outline-offset:1px;}
      .approve{background:#8b7ff0;color:#160f2e;font-weight:600;}
      .approve:hover{background:#a297f5;}
      .dismiss{background:transparent;color:#cfc8f5;border:1px solid #4d4370;}
      .dismiss:hover{background:#2a2347;}
    `;
    card = document.createElement('div');
    card.className = 'card';
    shadow.append(style, card);
    document.documentElement.append(host);
    return { shadow, card };
  }

  function remove() {
    clearTimeout(autoHideTimer);
    host?.remove();
    host = null; shadow = null; card = null;
  }

  function send(type: string) {
    try { chrome.runtime.sendMessage({ type }); } catch { /* extension context gone */ }
  }

  function renderScanning() {
    const { card } = ensureHost();
    clearTimeout(autoHideTimer);
    card.replaceChildren();
    const row = document.createElement('div'); row.className = 'row';
    const dot = document.createElement('div'); dot.className = 'dot busy';
    const title = document.createElement('div'); title.className = 'title'; title.textContent = 'Aegis';
    row.append(dot, title);
    const msg = document.createElement('div'); msg.className = 'msg';
    msg.textContent = 'Scanning this page locally…';
    card.append(row, msg);
  }

  function renderFound(detail: string) {
    const { card } = ensureHost();
    card.replaceChildren();
    const row = document.createElement('div'); row.className = 'row';
    const dot = document.createElement('div'); dot.className = 'dot';
    const title = document.createElement('div'); title.className = 'title'; title.textContent = 'Aegis';
    row.append(dot, title);
    const msg = document.createElement('div'); msg.className = 'msg';
    msg.textContent = detail;
    const actions = document.createElement('div'); actions.className = 'actions';
    const dismiss = document.createElement('button'); dismiss.className = 'dismiss'; dismiss.type = 'button';
    dismiss.textContent = 'Not now';
    dismiss.addEventListener('click', () => { send('AEGIS_BANNER_DISMISS'); remove(); });
    const approve = document.createElement('button'); approve.className = 'approve'; approve.type = 'button';
    approve.textContent = 'Fill it for me';
    approve.addEventListener('click', () => { send('AEGIS_BANNER_APPROVE'); renderWorking(); });
    actions.append(dismiss, approve);
    card.append(row, msg, actions);
    autoHideTimer = setTimeout(remove, 20_000);
  }

  function renderWorking() {
    const { card } = ensureHost();
    clearTimeout(autoHideTimer);
    card.replaceChildren();
    const row = document.createElement('div'); row.className = 'row';
    const dot = document.createElement('div'); dot.className = 'dot busy';
    const title = document.createElement('div'); title.className = 'title'; title.textContent = 'Aegis';
    row.append(dot, title);
    const msg = document.createElement('div'); msg.className = 'msg';
    msg.textContent = 'Opening the side panel to continue with your saved details…';
    card.append(row, msg);
    autoHideTimer = setTimeout(remove, 8_000);
  }

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return; // only from background, never the page
    if (message?.type === 'AEGIS_BANNER_SET') {
      if (message.state === 'scanning') renderScanning();
      else if (message.state === 'found') renderFound(String(message.detail || 'Sign-in form detected.'));
      else if (message.state === 'working') renderWorking();
      else remove();
    }
  });
})();

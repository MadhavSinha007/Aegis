'use strict';

/**
 * ============================================================================
 * AEGIS ONBOARDING & INITIALIZATION CONTROLLER
 * Stages:
 * 1. Splash / Boot Initialization
 * 2. System Check & Diagnostics
 * 3. How Aegis Works / Architecture Pipeline
 * 4. Live Privacy Redaction Interception Demo
 * 5. Aegis Ready / Summary
 * 6. Smooth Transition to Main Chat Application
 * ============================================================================
 */

class AegisOnboarding {
  constructor() {
    // DOM Elements
    this.overlay = document.querySelector('#aegis-onboarding');
    this.mainApp = document.querySelector('#aegis-main-app');
    this.stages = document.querySelectorAll('.onboarding-stage');
    this.dots = document.querySelectorAll('.step-dot');
    this.btnPrev = document.querySelector('#stepper-prev');
    this.btnNext = document.querySelector('#stepper-next');
    this.btnSkip = document.querySelector('#onboarding-skip');
    this.btnSyscheckNext = document.querySelector('#syscheck-next-btn');
    this.btnArchNext = document.querySelector('#arch-next-btn');
    this.btnDemoNext = document.querySelector('#demo-next-btn');
    this.btnEnterAegis = document.querySelector('#enter-aegis-btn');
    this.btnRestartTour = document.querySelector('#restart-tour-btn');
    this.btnSidebarReplay = document.querySelector('#sidebar-replay-tour');

    // Stage 1 (Splash) elements
    this.splashProgress = document.querySelector('#splash-progress-bar');
    this.splashStatus = document.querySelector('#splash-status-text');

    // Stage 2 (Syscheck) elements
    this.dialFill = document.querySelector('#syscheck-dial-fill');
    this.syscheckPct = document.querySelector('#syscheck-pct');
    this.checkItems = [
      { el: document.querySelector('#chk-env'), title: 'Secure environment', running: 'Initializing local sandbox...', done: '✓ Local enclave verified' },
      { el: document.querySelector('#chk-model'), title: 'Local model', running: 'Loading local Qwen weights (:8973)...', done: '✓ Qwen local weights linked' },
      { el: document.querySelector('#chk-privacy'), title: 'Privacy engine', running: 'Activating redaction & PP-OCRv4...', done: '✓ PP-OCRv4 & PII cascade loaded' },
      { el: document.querySelector('#chk-bridge'), title: 'Browser bridge', running: 'Connecting to browser extension IPC...', done: '✓ In-memory envelope IPC open' },
      { el: document.querySelector('#chk-ready'), title: 'All systems ready', running: 'Synchronizing pipeline...', done: '✓ Systems initialized & ready' },
    ];

    // Stage 4 (Demo) elements
    this.laserScanner = document.querySelector('#laser-scanner');
    this.scanStatusPill = document.querySelector('#scan-status-pill');
    this.btnReplayScan = document.querySelector('#replay-scan-btn');
    this.inspectorCode = document.querySelector('#inspector-code code');
    this.fields = [
      { wrap: document.querySelector('#field-name-wrap'), val: document.querySelector('#val-name'), red: document.querySelector('#red-name'), tag: document.querySelector('#tag-name'), ref: 'PERSON_1' },
      { wrap: document.querySelector('#field-email-wrap'), val: document.querySelector('#val-email'), red: document.querySelector('#red-email'), tag: document.querySelector('#tag-email'), ref: 'EMAIL_1' },
      { wrap: document.querySelector('#field-pass-wrap'), val: document.querySelector('#val-pass'), red: document.querySelector('#red-pass'), tag: document.querySelector('#tag-pass'), ref: 'PASSWORD_1' },
      { wrap: document.querySelector('#field-phone-wrap'), val: document.querySelector('#val-phone'), red: document.querySelector('#red-phone'), tag: document.querySelector('#tag-phone'), ref: 'PHONE_1' },
    ];

    // State
    this.currentStage = 0;
    this.totalStages = 5;
    this.autoTimer = null;
    this.isAutoAdvancing = true;
    this.isSyscheckComplete = false;
    this.isDemoRunning = false;

    this.initEvents();
    this.startFlow();
  }

  initEvents() {
    // Stepper dots
    this.dots.forEach((dot, idx) => {
      dot.addEventListener('click', () => {
        this.stopAutoTimer();
        this.goToStage(idx);
      });
    });

    // Nav controls
    if (this.btnPrev) {
      this.btnPrev.addEventListener('click', () => {
        this.stopAutoTimer();
        if (this.currentStage > 0) this.goToStage(this.currentStage - 1);
      });
    }

    if (this.btnNext) {
      this.btnNext.addEventListener('click', () => {
        this.stopAutoTimer();
        if (this.currentStage < this.totalStages - 1) this.goToStage(this.currentStage + 1);
        else this.enterMainApp();
      });
    }

    if (this.btnSkip) {
      this.btnSkip.addEventListener('click', () => this.enterMainApp());
    }

    if (this.btnSyscheckNext) {
      this.btnSyscheckNext.addEventListener('click', () => {
        this.stopAutoTimer();
        this.goToStage(2);
      });
    }

    if (this.btnArchNext) {
      this.btnArchNext.addEventListener('click', () => {
        this.stopAutoTimer();
        this.goToStage(3);
      });
    }

    if (this.btnDemoNext) {
      this.btnDemoNext.addEventListener('click', () => {
        this.stopAutoTimer();
        this.goToStage(4);
      });
    }

    if (this.btnEnterAegis) {
      this.btnEnterAegis.addEventListener('click', () => this.enterMainApp());
    }

    if (this.btnRestartTour) {
      this.btnRestartTour.addEventListener('click', () => {
        this.resetAllStates();
        this.goToStage(0);
      });
    }

    if (this.btnSidebarReplay) {
      this.btnSidebarReplay.addEventListener('click', () => {
        this.resetAllStates();
        this.showOnboarding();
      });
    }

    // Demo replay button
    if (this.btnReplayScan) {
      this.btnReplayScan.addEventListener('click', () => {
        this.runRedactionDemo();
      });
    }
  }

  startFlow() {
    this.goToStage(0);
  }

  stopAutoTimer() {
    if (this.autoTimer) {
      clearTimeout(this.autoTimer);
      this.autoTimer = null;
    }
  }

  goToStage(stageIndex) {
    this.stopAutoTimer();
    this.currentStage = Math.max(0, Math.min(stageIndex, this.totalStages - 1));

    // Update active stage visibility
    this.stages.forEach((st, idx) => {
      if (idx === this.currentStage) {
        st.classList.add('active');
      } else {
        st.classList.remove('active');
      }
    });

    // Update stepper dots
    this.dots.forEach((dot, idx) => {
      dot.classList.remove('active');
      if (idx === this.currentStage) {
        dot.classList.add('active');
        dot.setAttribute('aria-selected', 'true');
      } else if (idx < this.currentStage) {
        dot.classList.add('passed');
        dot.setAttribute('aria-selected', 'false');
      } else {
        dot.classList.remove('passed');
        dot.setAttribute('aria-selected', 'false');
      }
    });

    // Update prev/next button state
    if (this.btnPrev) this.btnPrev.disabled = this.currentStage === 0;
    if (this.btnNext) {
      this.btnNext.textContent = this.currentStage === this.totalStages - 1 ? 'Enter Aegis →' : 'Next →';
    }

    // Trigger stage-specific animations
    switch (this.currentStage) {
      case 0:
        this.runSplashStage();
        break;
      case 1:
        this.runSyscheckStage();
        break;
      case 2:
        this.runArchitectureStage();
        break;
      case 3:
        this.runRedactionDemo();
        break;
      case 4:
        this.runReadyStage();
        break;
    }
  }

  // --- Stage 1: Splash / Boot ---
  runSplashStage() {
    let progress = 0;
    const duration = 2800;
    const interval = 40;
    const increment = 100 / (duration / interval);

    const statuses = [
      'BOOTING_CORE // LOCAL',
      'ISOLATING_SANDBOX // OK',
      'PERCEPTION_ENGINE // READY',
      'AIR_GAP_BOUNDARY // SECURED',
    ];

    const timer = setInterval(() => {
      progress += increment;
      if (this.splashProgress) {
        this.splashProgress.style.width = `${Math.min(100, progress)}%`;
      }
      if (this.splashStatus) {
        const sIdx = Math.min(statuses.length - 1, Math.floor((progress / 100) * statuses.length));
        this.splashStatus.textContent = statuses[sIdx];
      }

      if (progress >= 100) {
        clearInterval(timer);
        if (this.currentStage === 0) {
          this.autoTimer = setTimeout(() => {
            this.goToStage(1);
          }, 600);
        }
      }
    }, interval);
  }

  // --- Stage 2: System Check ---
  runSyscheckStage() {
    this.isSyscheckComplete = false;
    if (this.btnSyscheckNext) this.btnSyscheckNext.disabled = true;

    // Reset items
    this.checkItems.forEach(item => {
      if (!item.el) return;
      item.el.className = 'check-item pending';
      item.el.querySelector('.check-icon').textContent = '◌';
      item.el.querySelector('.check-sub').textContent = item.running;
      item.el.querySelector('.check-badge').textContent = 'PENDING';
    });

    const circumference = 326.7; // 2 * PI * 52
    if (this.dialFill) {
      this.dialFill.style.strokeDashoffset = circumference;
      this.dialFill.classList.remove('complete');
    }
    if (this.syscheckPct) this.syscheckPct.textContent = '0%';

    let step = 0;
    const totalSteps = this.checkItems.length;

    const processStep = () => {
      if (step >= totalSteps) {
        this.isSyscheckComplete = true;
        if (this.dialFill) this.dialFill.classList.add('complete');
        if (this.btnSyscheckNext) this.btnSyscheckNext.disabled = false;
        if (this.currentStage === 1) {
          this.autoTimer = setTimeout(() => {
            this.goToStage(2);
          }, 1200);
        }
        return;
      }

      const item = this.checkItems[step];
      if (item && item.el) {
        // Set running state
        item.el.className = 'check-item running';
        item.el.querySelector('.check-icon').textContent = '◐';
        item.el.querySelector('.check-badge').textContent = 'CHECKING';

        setTimeout(() => {
          // Set success state
          item.el.className = 'check-item success';
          item.el.querySelector('.check-icon').textContent = '✓';
          item.el.querySelector('.check-sub').textContent = item.done;
          item.el.querySelector('.check-badge').textContent = 'VERIFIED';

          const pct = Math.round(((step + 1) / totalSteps) * 100);
          if (this.syscheckPct) this.syscheckPct.textContent = `${pct}%`;
          if (this.dialFill) {
            const offset = circumference - (pct / 100) * circumference;
            this.dialFill.style.strokeDashoffset = offset;
          }

          step++;
          setTimeout(processStep, 500);
        }, 650);
      } else {
        step++;
        processStep();
      }
    };

    setTimeout(processStep, 300);
  }

  // --- Stage 3: Architecture Flow ---
  runArchitectureStage() {
    if (this.currentStage === 2) {
      this.autoTimer = setTimeout(() => {
        this.goToStage(3);
      }, 5500);
    }
  }

  // --- Stage 4: Live Redaction Demo ---
  runRedactionDemo() {
    if (this.isDemoRunning) return;
    this.isDemoRunning = true;

    // Reset fields
    this.fields.forEach(f => {
      if (f.wrap) f.wrap.className = 'mock-field-group';
      if (f.val) f.val.classList.remove('blurred');
      if (f.red) f.red.classList.remove('show');
      if (f.tag) f.tag.classList.remove('show');
    });

    if (this.scanStatusPill) {
      this.scanStatusPill.className = 'live-scan-pill';
      this.scanStatusPill.textContent = 'SCANNING VIEWPORT...';
    }

    if (this.laserScanner) {
      this.laserScanner.classList.remove('scanning');
      void this.laserScanner.offsetWidth; // trigger reflow
      this.laserScanner.classList.add('scanning');
    }

    if (this.inspectorCode) {
      this.inspectorCode.textContent = `{\n  "protocol": 2,\n  "status": "scanning_local_viewport",\n  "rawTokensTransmitted": 0\n}`;
    }

    let fieldIndex = 0;

    const processField = () => {
      if (fieldIndex >= this.fields.length) {
        if (this.scanStatusPill) {
          this.scanStatusPill.className = 'live-scan-pill done';
          this.scanStatusPill.textContent = 'SCAN COMPLETE · SANITIZED';
        }
        if (this.inspectorCode) {
          this.inspectorCode.textContent = `{\n  "protocol": 2,\n  "taskId": "7f8b91a2-local",\n  "target": "field-01",\n  "fieldKind": "shipping-address",\n  "valueRef": "PERSON_1",\n  "localVision": {\n    "status": "passed",\n    "pixelsShared": false,\n    "ocrTextShared": false\n  }\n}`;
        }
        this.isDemoRunning = false;
        if (this.currentStage === 3) {
          this.autoTimer = setTimeout(() => {
            this.goToStage(4);
          }, 3500);
        }
        return;
      }

      const f = this.fields[fieldIndex];
      if (f.wrap) {
        // Step 1: Detect
        f.wrap.classList.add('detected');
        if (f.tag) f.tag.classList.add('show');

        setTimeout(() => {
          // Step 2: Redact
          f.wrap.classList.remove('detected');
          f.wrap.classList.add('redacted');
          if (f.val) f.val.classList.add('blurred');
          if (f.red) f.red.classList.add('show');
          if (f.tag) f.tag.classList.remove('show');

          // Update live inspector
          if (this.inspectorCode) {
            this.inspectorCode.textContent = `{\n  "protocol": 2,\n  "intercepted": "${f.ref}",\n  "vaultMapping": "ENCLAVE_SYNTHETIC",\n  "rawShared": false\n}`;
          }

          fieldIndex++;
          setTimeout(processField, 450);
        }, 550);
      } else {
        fieldIndex++;
        processField();
      }
    };

    setTimeout(processField, 800);
  }

  // --- Stage 5: Ready ---
  runReadyStage() {
    // Ready state active
  }

  // --- Stage 6: Enter Main App ---
  enterMainApp() {
    this.stopAutoTimer();
    if (this.overlay) {
      this.overlay.classList.add('closing');
      setTimeout(() => {
        this.overlay.hidden = true;
        this.overlay.classList.remove('closing');
        if (this.mainApp) {
          this.mainApp.hidden = false;
          // Focus the prompt in the main app
          const promptInput = document.querySelector('#prompt');
          if (promptInput) promptInput.focus();
        }
      }, 550);
    }
  }

  showOnboarding() {
    if (this.mainApp) this.mainApp.hidden = true;
    if (this.overlay) {
      this.overlay.hidden = false;
      this.goToStage(0);
    }
  }

  resetAllStates() {
    this.stopAutoTimer();
    this.currentStage = 0;
    this.isSyscheckComplete = false;
    this.isDemoRunning = false;
    if (this.splashProgress) this.splashProgress.style.width = '0%';
    this.checkItems.forEach(item => {
      if (!item.el) return;
      item.el.className = 'check-item pending';
    });
    this.fields.forEach(f => {
      if (f.wrap) f.wrap.className = 'mock-field-group';
      if (f.val) f.val.classList.remove('blurred');
      if (f.red) f.red.classList.remove('show');
      if (f.tag) f.tag.classList.remove('show');
    });
  }
}

/**
 * ============================================================================
 * MAIN CHAT WORKSPACE CONTROLLER (PRESERVED & INTEGRATED)
 * ============================================================================
 */

/**
 * ============================================================================
 * EXTENSION BRIDGE -- Connect / disconnect this standalone page to the Aegis
 * extension over chrome.runtime.connect(extensionId, {name: 'privacy-standalone'})
 * (externally_connectable; see extension/manifest.json + extension/background.ts's
 * handlePrivacyPort). This is a THIN CLIENT of the SAME pipeline the side panel
 * drives -- it sends the identical AUTOFILL_START / SIDEPANEL_CHAT messages and
 * renders the identical port responses. No pipeline logic lives here.
 * ============================================================================
 */
const ExtensionBridge = (() => {
  let port = null;
  let state = 'not-connected'; // not-connected | connecting | connected | not-found
  let connectedTab = null;     // { id, host } once connected
  let messageHandler = null;   // set by whoever is driving an in-flight run
  let automatedRequest = null;
  const listeners = new Set();

  function setState(next, tab) {
    state = next;
    connectedTab = tab ?? null;
    for (const fn of listeners) fn(state, connectedTab);
  }

  function onStateChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  async function connect() {
    if (state === 'connecting' || state === 'connected') return;
    setState('connecting');
    let extensionId;
    try {
      const res = await fetch('/api/extension-id');
      const json = await res.json();
      extensionId = json.extensionId;
    } catch {
      setState('not-found');
      return;
    }
    if (!extensionId || typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connect) {
      setState('not-found');
      return;
    }
    try {
      port = chrome.runtime.connect(extensionId, { name: 'privacy-standalone' });
    } catch {
      port = null;
    }
    if (!port) { setState('not-found'); return; }

    // Ask the extension which tab it would target (mirrors the side panel's send-time
    // resolution) via a lightweight discovery message BEFORE committing to "connected", so a
    // genuinely unreachable extension (port opens, but the service worker never answers --
    // Chrome allows this) still surfaces as not-found rather than a false "connected".
    const discoveryTimeout = setTimeout(() => { if (state === 'connecting') setState('not-found'); }, 6000);
    port.onMessage.addListener(msg => {
      if (msg && msg.type === 'STANDALONE_HANDSHAKE_RESULT') {
        clearTimeout(discoveryTimeout);
        if (msg.ok) {
          setState('connected', msg.tab);
        } else {
          setState('not-found');
          try { port.disconnect(); } catch { /* already gone */ }
          port = null;
        }
        return;
      }
      if (msg && msg.type === 'AUTOFILL_CAPTURE') {
        // Local vision gate for a page-aware turn. The /plan-context path sends NO screenshot
        // regardless (Schema A is structure-only) -- this is a liveness formality, not a
        // "screenshot is safe to send" check, so it is answered immediately rather than
        // requiring this thin page to run any local perception itself.
        try { port.postMessage({ type: 'AUTOFILL_VISION', taskId: msg.taskId, ok: true }); } catch { /* closed */ }
        return;
      }
      if (msg.type === 'BROWSER_PROGRESS') {
        pendingRequests.get(msg.chatId)?.progress?.(msg.text);
        if (automatedRequest?.chatId === msg.chatId) automatedRequest.progress?.(msg.text);
        return;
      }
      if (msg.type === 'BROWSER_CONFIRM_REQUEST') {
        if (pendingRequests.has(msg.chatId) || automatedRequest?.chatId === msg.chatId) showBrowserConfirmation(msg);
        return;
      }
      if (msg.type === 'BROWSER_CONFIRM_CLOSED') { closeBrowserConfirmation(); return; }
      if (automatedRequest?.chatId === msg.chatId && msg.type === 'AGENT_CONFIRM_REQUEST') {
        showBrowserConfirmation({ ...msg,
          description: `Submit the locally filled login form on ${connectedTab?.host || 'the connected tab'}?` },
        'AGENT_CONFIRM_RESPONSE');
        return;
      }
      if (automatedRequest?.chatId === msg.chatId && msg.type === 'SIDEPANEL_CHAT_RESULT') {
        automatedRequest.latestResult = msg;
        return;
      }
      if (automatedRequest?.chatId === msg.chatId && msg.type === 'AUTOMATED_FLOW_RESULT') {
        if (msg.ok) automatedRequest.resolve(automatedRequest.latestResult || { ok: true });
        else automatedRequest.reject(new Error(msg.error || 'The login workflow stopped.'));
        return;
      }
      if (automatedRequest && msg.type === 'AUTOFILL_RESULT') {
        automatedRequest.progress?.(msg.reason === 'success'
          ? `Filled ${msg.filled || 0} field(s) locally; checking the submit step…`
          : `The credential fill stopped: ${msg.reason || 'unknown'}.`);
        return;
      }
      if (handleOneShotReply(msg)) return; // SIDEPANEL_CHAT_RESULT / CHAT_HISTORY_RESULT
      if (messageHandler) messageHandler(msg);
    });
    port.onDisconnect.addListener(() => {
      closeBrowserConfirmation();
      automatedRequest?.reject(new Error('Lost connection to the browser extension.'));
      for (const pending of pendingRequests.values()) pending.reject(new Error('Lost connection to the browser extension.'));
      pendingRequests.clear();
      clearTimeout(discoveryTimeout);
      port = null;
      if (state !== 'not-connected') setState('not-found');
    });
    try {
      port.postMessage({ type: 'STANDALONE_HANDSHAKE' });
    } catch {
      clearTimeout(discoveryTimeout);
      setState('not-found');
      port = null;
    }
  }

  function disconnect() {
    // Cancel whatever is in flight for this session before dropping the channel -- a
    // scan/plan/validate cycle must not keep running against a session no longer connected.
    if (port) {
      try { port.postMessage({ type: 'AUTOFILL_CANCEL' }); } catch { /* already gone */ }
      try { port.disconnect(); } catch { /* already gone */ }
    }
    port = null;
    setState('not-connected');
  }

  /** Send one page-aware turn: {instruction, entries}. `onMessage` receives every port
   *  message for this run (AUTOFILL_SCHEMA_A, AUTOFILL_PLAN_B, AUTOFILL_REFUSALS,
   *  AUTOFILL_INSTRUCTION_SCAN, AUTOFILL_RESULT) -- the SAME shape the side panel consumes. */
  function actOnTab(instruction, entries, onMessage, intent = 'act') {
    if (!port || state !== 'connected') { onMessage({ type: 'AUTOFILL_RESULT', reason: 'stale' }); return; }
    messageHandler = onMessage;
    port.postMessage({
      type: 'AUTOFILL_START', entries, instruction, intent,
      tabScope: { kind: 'user-active' },
      targetTabId: connectedTab ? connectedTab.id : undefined,
    });
  }

  // One-shot request/response messages (SIDEPANEL_CHAT / CHAT_HISTORY_GET / CHAT_HISTORY_CLEAR)
  // -- separate from actOnTab()'s long-lived per-run `messageHandler` slot, correlated by an id
  // the caller mints, exactly like the side panel's own chatId pattern for SIDEPANEL_CHAT_RESULT.
  const pendingRequests = new Map();
  function handleOneShotReply(msg) {
    if (!msg) return false;
    if (msg.type === 'SIDEPANEL_CHAT_RESULT' && pendingRequests.has(msg.chatId)) {
      pendingRequests.get(msg.chatId).resolve(msg);
      pendingRequests.delete(msg.chatId);
      return true;
    }
    if (msg.type === 'INTENT_CLASSIFY_RESULT' && pendingRequests.has(msg.requestId)) {
      pendingRequests.get(msg.requestId).resolve(msg.intent);
      pendingRequests.delete(msg.requestId);
      return true;
    }
    if ((msg.type === 'CHAT_HISTORY_RESULT') && pendingRequests.has('history')) {
      pendingRequests.get('history').resolve(msg);
      pendingRequests.delete('history');
      return true;
    }
    if (['PROFILE_STORE_RESULT', 'PROFILE_REFS_RESULT'].includes(msg.type) && pendingRequests.has(msg.requestId)) {
      pendingRequests.get(msg.requestId).resolve(msg);
      pendingRequests.delete(msg.requestId);
      return true;
    }
    return false;
  }

  function profileRequest(type, entries) {
    if (!port || state !== 'connected') return Promise.reject(new Error('Connect to the extension before saving details.'));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pendingRequests.delete(requestId); reject(new Error('Extension vault did not respond.')); }, 8000);
      pendingRequests.set(requestId, {
        resolve: message => {
          clearTimeout(timer);
          message.error ? reject(new Error('Extension vault could not save details.')) : resolve(message.refs || []);
        },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try { port.postMessage({ type, requestId, ...(entries ? { entries } : {}) }); }
      catch (error) { clearTimeout(timer); pendingRequests.delete(requestId); reject(error); }
    });
  }
  const storeProfile = entries => profileRequest('PROFILE_STORE', entries);
  const getSavedProfileRefs = () => profileRequest('PROFILE_REFS_GET');

  /** Sends ONE general-chat turn through the shared extension-owned history (shared-chat.ts) --
   *  the SAME SIDEPANEL_CHAT message/response shape the side panel uses, so a reply here lands
   *  in the one conversation both surfaces read from. Rejects if not connected. */
  let browserConfirmation = null;
  function closeBrowserConfirmation() {
    browserConfirmation?.close(); browserConfirmation?.remove(); browserConfirmation = null;
  }
  function showBrowserConfirmation(msg, responseType = 'BROWSER_CONFIRM_RESPONSE') {
    closeBrowserConfirmation();
    const dialog = document.createElement('dialog'); browserConfirmation = dialog;
    const title = document.createElement('h3'); title.textContent = 'Approve browser action';
    const description = document.createElement('p'); description.textContent = msg.description;
    const allow = document.createElement('button'); allow.textContent = 'Allow action';
    const deny = document.createElement('button'); deny.textContent = 'Cancel action';
    const answer = approved => {
      try { port?.postMessage({ type: responseType, confirmId: msg.confirmId, approved }); } catch {}
      closeBrowserConfirmation();
    };
    allow.addEventListener('click', () => answer(true)); deny.addEventListener('click', () => answer(false));
    dialog.addEventListener('cancel', e => { e.preventDefault(); answer(false); });
    dialog.append(title, description, allow, deny); document.body.append(dialog); dialog.showModal();
  }
  function cancelBrowser(reset = false) {
    try { port?.postMessage({ type: reset ? 'BROWSER_RESET' : 'BROWSER_CANCEL' }); } catch {}
    closeBrowserConfirmation();
  }
  function sendSharedChat(text, signal, progress) {
    if (!port || state !== 'connected') return Promise.reject(new Error('Browser extension is not connected.'));
    const chatId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        pendingRequests.delete(chatId); closeBrowserConfirmation(); fn(value);
      };
      const abort = () => { cancelBrowser(); finish(reject, new Error('Browser task stopped.')); };
      const timer = setTimeout(() => { cancelBrowser(); finish(reject, new Error('Browser task timed out.')); }, 250000);
      pendingRequests.set(chatId, { resolve: value => finish(resolve, value), reject: error => finish(reject, error), progress });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try { port.postMessage({ type: 'SIDEPANEL_CHAT', chatId, text }); }
      catch (error) { finish(reject, error); }
    });
  }

  function sendAutomatedLogin(text, signal, progress) {
    if (!port || state !== 'connected') return Promise.reject(new Error('Browser extension is not connected.'));
    if (automatedRequest) return Promise.reject(new Error('A login workflow is already running.'));
    const chatId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (fn, value) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        automatedRequest = null; closeBrowserConfirmation(); fn(value);
      };
      const abort = () => { cancelBrowser(); finish(reject, new Error('Login workflow stopped.')); };
      const timer = setTimeout(() => { cancelBrowser(); finish(reject, new Error('Login workflow timed out.')); }, 250000);
      automatedRequest = { chatId, progress,
        resolve: value => finish(resolve, value), reject: error => finish(reject, error), latestResult: null };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try { port.postMessage({ type: 'AUTOMATED_TURN', chatId, text,
        targetTabId: connectedTab?.id, tabScope: { kind: 'user-active' } }); }
      catch (error) { finish(reject, error); }
    });
  }

  function classifyIntent(text) {
    if (!port || state !== 'connected') return Promise.resolve('conversation');
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pendingRequests.delete(requestId); reject(new Error('Intent routing timed out.')); }, 5000);
      pendingRequests.set(requestId, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      try { port.postMessage({ type: 'INTENT_CLASSIFY', requestId, text }); }
      catch (error) { clearTimeout(timer); pendingRequests.delete(requestId); reject(error); }
    });
  }

  /** Fetches the shared history (for resyncing the thread on connect/load), or clears it
   *  ("New conversation"). Both no-ops (resolve to an empty/whatever result) when not connected
   *  -- there is nothing shared to read without an extension connection. */
  function getSharedHistory() {
    if (!port || state !== 'connected') return Promise.resolve({ history: [] });
    return new Promise((resolve, reject) => {
      pendingRequests.set('history', { resolve, reject });
      try { port.postMessage({ type: 'CHAT_HISTORY_GET' }); } catch (e) { pendingRequests.delete('history'); reject(e); }
    });
  }
  function clearSharedHistory() {
    if (!port || state !== 'connected') return Promise.resolve({ history: [] });
    return new Promise((resolve, reject) => {
      pendingRequests.set('history', { resolve, reject });
      try { port.postMessage({ type: 'CHAT_HISTORY_CLEAR' }); } catch (e) { pendingRequests.delete('history'); reject(e); }
    });
  }

  function getState() { return { state, connectedTab }; }

  return { connect, disconnect, actOnTab, onStateChange, getState, sendSharedChat, sendAutomatedLogin, classifyIntent,
    storeProfile, getSavedProfileRefs, cancelBrowser, getSharedHistory, clearSharedHistory, handleOneShotReply };
})();

function initMainChat() {
  const form = document.querySelector('#chat-form');
  const prompt = document.querySelector('#prompt');
  const messages = document.querySelector('#messages');
  const welcome = document.querySelector('#welcome');
  const notice = document.querySelector('#notice');
  const send = document.querySelector('#send');
  const stop = document.querySelector('#stop');
  const thinking = document.querySelector('#thinking');
  const statusDot = document.querySelector('#status-dot');
  const composerDot = document.querySelector('#composer-dot');
  const modelState = document.querySelector('#model-state');
  const modelSelect = document.querySelector('#model');
  const composerModel = document.querySelector('#composer-model');
  const recheck = document.querySelector('#recheck');
  const toastContainer = document.querySelector('#toast-container');

  // Connect widget
  const connectWidget = document.querySelector('#connect-widget');
  const connectBtn = document.querySelector('#connect-btn');
  const disconnectBtn = document.querySelector('#disconnect-btn');
  const connectDot = document.querySelector('#connect-dot');
  const connectLabel = document.querySelector('#connect-label');
  const privacyNoteConnectState = document.querySelector('#privacy-note-connect-state');
  const actOnPageWrap = document.querySelector('#act-on-page-wrap');
  const actOnPageToggle = document.querySelector('#act-on-page-toggle');

  // Modals & Drawers
  const settingsModal = document.querySelector('#settings-modal');
  const openSettingsBtn = document.querySelector('#open-settings');
  const closeSettingsBtn = document.querySelector('#close-settings');
  const saveSettingsBtn = document.querySelector('#save-settings');
  const setAutoscroll = document.querySelector('#set-autoscroll');
  const setPrivacyBadge = document.querySelector('#set-privacy-badge');
  const setSoundCues = document.querySelector('#set-sound-cues');

  const activityDrawer = document.querySelector('#activity-log-drawer');
  const toggleActivityLogBtn = document.querySelector('#toggle-activity-log');
  const closeDrawerBtn = document.querySelector('#close-drawer');
  const clearActivityLogBtn = document.querySelector('#clear-activity-log');
  const copyActivityLogBtn = document.querySelector('#copy-activity-log');
  const logCountBadge = document.querySelector('#log-count-badge');
  const statTurns = document.querySelector('#stat-turns');
  const statModelName = document.querySelector('#stat-model-name');
  const logEntriesList = document.querySelector('#log-entries-list');

  const confirmModal = document.querySelector('#confirm-modal');
  const cancelConfirmBtn = document.querySelector('#cancel-confirm');
  const proceedConfirmBtn = document.querySelector('#proceed-confirm');
  const exportChatBtn = document.querySelector('#export-chat');

  let history = [];
  let active = null;
  let ready = null;
  let probing = false;

  // Local Settings
  let settings = {
    autoscroll: true,
    privacyBadge: true,
    soundCues: false,
  };

  try {
    const savedSettings = localStorage.getItem('aegis_agent_settings');
    if (savedSettings) {
      settings = { ...settings, ...JSON.parse(savedSettings) };
    }
  } catch (e) {
    // Fallback to default
  }

  // Update Settings Checkboxes
  if (setAutoscroll) setAutoscroll.checked = settings.autoscroll;
  if (setPrivacyBadge) setPrivacyBadge.checked = settings.privacyBadge;
  if (setSoundCues) setSoundCues.checked = settings.soundCues;

  // Session Activity Logs
  const activityLog = [];

  function logActivity(type, label, detail) {
    const entry = {
      id: Date.now(),
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      type,
      label,
      detail,
    };
    activityLog.unshift(entry);
    updateActivityLogUI();
  }

  function updateActivityLogUI() {
    if (logCountBadge) logCountBadge.textContent = String(activityLog.length);
    if (statTurns) {
      const turnCount = history.filter(m => m.role === 'assistant').length;
      statTurns.textContent = String(turnCount);
    }
    if (statModelName && modelSelect && modelSelect.selectedOptions[0]) {
      statModelName.textContent = modelSelect.selectedOptions[0].text;
    }

    if (!logEntriesList) return;

    if (activityLog.length === 0) {
      logEntriesList.innerHTML = '<div class="empty-log-state">No activity logged in this session yet.</div>';
      return;
    }

    logEntriesList.innerHTML = activityLog.map(item => `
      <div class="log-entry-row">
        <div class="entry-header">
          <span class="entry-tag tag-${item.type}">${item.type.toUpperCase()}</span>
          <span class="entry-time">${item.time}</span>
        </div>
        <div class="entry-label">${item.label}</div>
        ${item.detail ? `<div class="entry-detail">${item.detail}</div>` : ''}
      </div>
    `).join('');
  }

  // Toast Notification System
  function showToast(msg) {
    if (!toastContainer) return;
    const toast = document.createElement('div');
    toast.className = 'aegis-toast';
    toast.textContent = msg;
    toastContainer.append(toast);

    setTimeout(() => toast.classList.add('show'), 10);
    setTimeout(() => {
      toast.classList.remove('show');
      setTimeout(() => toast.remove(), 300);
    }, 3000);
  }

  // Synthesize Click Audio Cue (if enabled)
  function playSoundCue(freq = 440, type = 'sine') {
    if (!settings.soundCues) return;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.03, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.12);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.12);
    } catch (e) {
      // Audio context ignored if blocked
    }
  }

  const STATE_TEXT = { checking: 'checking…', ready: 'ready', unavailable: 'unavailable' };
  
  function renderModelState(state) {
    if (statusDot) statusDot.dataset.state = state;
    if (composerDot) composerDot.dataset.state = state;
    if (modelState) modelState.textContent = STATE_TEXT[state] || state;
    if (send) send.disabled = state === 'unavailable';
    if (recheck) {
      recheck.hidden = state !== 'unavailable';
      recheck.disabled = probing;
    }
  }

  async function refreshModel() {
    if (probing) return;
    probing = true;
    renderModelState('checking');
    ready = null;
    try {
      const res = await fetch('/api/models', { headers: { Accept: 'application/json' } });
      const data = await res.json();
      const model = data?.models?.[0];
      if (model) {
        const label = `${model.name}${model.location === 'local' ? ' · Local' : ''}`;
        if (modelSelect && modelSelect.options[0]) {
          modelSelect.options[0].textContent = label;
          modelSelect.options[0].value = model.id;
        }
        if (composerModel) composerModel.textContent = model.name;

        // Restore saved model selection if applicable
        const savedModel = localStorage.getItem('aegis_selected_model');
        if (savedModel && modelSelect) {
          modelSelect.value = savedModel;
        }
      }
      ready = model?.ready === true;
    } catch {
      ready = false;
    } finally {
      probing = false;
      renderModelState(ready ? 'ready' : 'unavailable');
    }
  }

  // Model Selection Change Handler
  if (modelSelect) {
    modelSelect.addEventListener('change', () => {
      const selectedValue = modelSelect.value;
      const selectedName = modelSelect.selectedOptions[0]?.text || selectedValue;
      localStorage.setItem('aegis_selected_model', selectedValue);
      if (composerModel) composerModel.textContent = selectedName.split('·')[0].trim();
      logActivity('system', 'Model Selection Changed', `Active model set to: ${selectedName}`);
      showToast(`Selected model: ${selectedName}`);
    });
  }

  if (recheck) recheck.addEventListener('click', () => { refreshModel(); });
  refreshModel();

  function addMessage(role, text) {
    const article = document.createElement('article');
    article.className = `message ${role}`;
    const heading = document.createElement('div');
    heading.className = 'message-heading';
    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.textContent = role === 'user' ? 'Y' : '◒';
    avatar.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.textContent = role === 'user' ? 'You' : 'Qwen · Local';
    heading.append(avatar, name);

    if (role === 'assistant' && settings.privacyBadge) {
      const badge = document.createElement('span');
      badge.className = 'enclave-badge';
      badge.textContent = '🔒 ON-DEVICE ENCLAVE';
      heading.append(badge);
    }

    const content = document.createElement('div');
    content.className = 'message-content';
    content.textContent = text;
    article.append(heading, content);
    if (messages) messages.append(article);
    if (welcome) welcome.hidden = true;
    
    if (settings.autoscroll) {
      article.scrollIntoView({ block: 'end', behavior: 'smooth' });
    }
    return article;
  }

  // General chat is synchronized with the local server regardless of extension connection.
  let sharedSignature = "";
  function resyncFromSharedHistory(turns) {
    history = turns;
    sharedSignature = JSON.stringify(turns);
    if (messages) messages.replaceChildren();
    if (welcome) welcome.hidden = history.length > 0;
    for (const turn of history) addMessage(turn.role, turn.content);
  }

  let syncingHistory = false;
  async function syncHistory() {
    if (active || syncingHistory || document.hidden) return;
    syncingHistory = true;
    const before = sharedSignature;
    try {
      const response = await fetch('/api/conversation', { cache: 'no-store' });
      if (!response.ok) return;
      const result = await response.json();
      if (!active && before === sharedSignature && Array.isArray(result.history) && JSON.stringify(result.history) !== sharedSignature) {
        resyncFromSharedHistory(result.history);
      }
    } catch { /* send and readiness checks report connectivity errors */ }
    finally { syncingHistory = false; }
  }
  void syncHistory();
  setInterval(syncHistory, 1500);
  document.addEventListener('visibilitychange', syncHistory);

  /** Inline transparency card for a page-aware turn -- SAME component/shape the side panel's
   *  addAuditCard() renders (literal Schema A + "NO screenshot/image" + removed-fields list,
   *  the model's Schema B proposal, the per-field validator verdict). Not a second, simpler
   *  version -- same fields, same states, dropped straight into this message thread. */
  function addAuditCard() {
    const card = document.createElement('details');
    card.className = 'chat-audit-card';
    card.open = true;
    const summary = document.createElement('summary');
    summary.textContent = 'How this was handled — scan · sanitized payload · plan · validator';
    const body = document.createElement('div');
    body.className = 'chat-audit-body';
    card.append(summary, body);
    if (messages) messages.append(card);
    if (welcome) welcome.hidden = true;
    if (settings.autoscroll) card.scrollIntoView({ block: 'end', behavior: 'smooth' });

    const short = u => (typeof u === 'string' ? u.slice(0, 8) : String(u));
    const section = title => {
      const h = document.createElement('h4'); h.textContent = title;
      const wrap = document.createElement('div'); wrap.className = 'chat-audit-section'; wrap.append(h);
      body.appendChild(wrap);
      return wrap;
    };

    return {
      setSchemaA(context, reasoning, instructionSent) {
        const s = section('Sent to the local planner (Qwen, 127.0.0.1) — contract Schema A');
        const note = document.createElement('div');
        note.className = 'chat-audit-row chat-audit-noimg';
        const removed = (reasoning || []).filter(r => r.disclosure === 'remove');
        note.textContent =
          'NO screenshot / image · NO page text · NO field values · NO URL / labels' +
          (instructionSent ? '  ·  instruction forwarded as data (PII-scanned first)' : '  ·  no instruction forwarded') +
          (removed.length ? `\n${removed.length} field(s) REMOVED — not sent: ${removed.map(r => r.kind).join(', ')}` : '');
        const pre = document.createElement('pre');
        pre.textContent = JSON.stringify(context, null, 2);
        s.append(note, pre);
      },
      setPlan(actions) {
        const s = section('Planner proposed (Schema B)');
        const pre = document.createElement('pre');
        pre.textContent = (actions && actions.length)
          ? actions.map(a => `${a.type}  field ${short(a.ref)}  <- ${a.value_ref ?? 'null'}`).join('\n')
          : '(no actions)';
        s.append(pre);
      },
      setVerdict(filled, planned, refusals) {
        const s = section('On-device validator verdict');
        const line = document.createElement('div');
        line.className = 'chat-audit-row';
        line.textContent = `${filled} of ${planned} field(s) filled after all 6 checks.`;
        s.append(line);
        for (const r of (refusals || [])) {
          const rr = document.createElement('div');
          rr.className = 'chat-audit-row chat-audit-refuse';
          rr.textContent = `REFUSED [${r.check}]  field ${short(r.ref)} — ${r.reason}`;
          s.append(rr);
        }
        if (!(refusals && refusals.length) && filled === planned && planned > 0) {
          const ok = document.createElement('div');
          ok.className = 'chat-audit-row chat-audit-ok';
          ok.textContent = 'All proposed fills approved.';
          s.append(ok);
        }
      },
      fail(why) {
        const s = section('Result');
        const rr = document.createElement('div');
        rr.className = 'chat-audit-row chat-audit-refuse';
        rr.textContent = `Blocked: ${why}. Nothing was filled.`;
        s.append(rr);
      },
    };
  }

  const AF_REASON_TEXT = {
    'no-fields': 'this page has no fillable contact fields',
    'nothing-to-fill': 'none of your stored details match a field here',
    'planner-rejected': 'the local planner returned an unusable or malformed plan',
    'vision-failed': 'the local vision / sanitization step did not pass',
    stale: 'the page changed (or the connection was dropped) before the plan could be applied',
    navigated: 'the page navigated away',
    'wrong-tab': 'the connected tab is not a normal web page',
    'permission-needed': 'the extension could not access the connected tab',
    'file-access': 'enable "Allow access to file URLs" for the extension to use it on local files',
    'observation-failed': 'the page could not be read',
    'origin-changed': 'the page navigated to a different site (e.g. a login redirect) while scanning — try again once it has finished loading',
    'capture-failed': 'screen capture failed — wait a moment and retry',
    timeout: 'the request timed out',
    cancelled: 'cancelled',
  };

  // ---- connect widget wiring --------------------------------------------------------------
  function renderConnectState(state, tab) {
    if (connectWidget) connectWidget.dataset.state = state;
    if (connectBtn) connectBtn.hidden = state === 'connected';
    if (disconnectBtn) disconnectBtn.hidden = state !== 'connected';
    if (connectDot) connectDot.dataset.state = state === 'not-connected' ? 'off' : state;
    if (connectLabel) {
      connectLabel.textContent = state === 'connecting' ? 'Connecting…'
        : state === 'not-found' ? 'Extension not found'
        : 'Connect to extension';
    }
    if (disconnectBtn && state === 'connected') disconnectBtn.textContent = tab ? `Browser connected (${tab.host})` : 'Browser connected';
    if (privacyNoteConnectState) {
      privacyNoteConnectState.textContent = state === 'connected'
        ? `Connected${tab ? ` to ${tab.host}` : ''}. Browser commands use opaque references and structural roles; raw page text and field values are not sent to Qwen. Browser changes ask for confirmation.`
        : state === 'connecting' ? 'Connecting to the browser extension…'
        : state === 'not-found' ? 'Extension not found — this chat cannot act on any page right now. Install/enable the Aegis extension and try Connect again.'
        : 'Not connected to a browser tab — this chat cannot act on any page right now.';
    }
    if (state === 'connected') logActivity('system', 'Connected to extension', tab ? tab.host : '');
    if (state === 'not-found') logActivity('system', 'Extension not found', '');
    // The act-on-page toggle only means anything once connected -- hidden otherwise, and
    // reset to OFF (general chat, the shared-memory default) whenever the connection drops,
    // so a stale "act on page" checked state never survives a disconnect/reconnect cycle.
    if (actOnPageWrap) actOnPageWrap.hidden = state !== 'connected';
    if (state !== 'connected' && actOnPageToggle) actOnPageToggle.checked = false;

  }
  ExtensionBridge.onStateChange(renderConnectState);
  ExtensionBridge.onStateChange(state => {
    if (state !== 'connected') return;
    const legacy = loadStandaloneProfile();
    if (!legacy.length) return;
    void ExtensionBridge.storeProfile(legacy).then(() => {
      try { localStorage.removeItem(STANDALONE_PROFILE_KEY); } catch { /* local copy inaccessible */ }
    }).catch(() => { /* preserve old values until the extension can receive them */ });
  });
  renderConnectState('not-connected', null);
  void ExtensionBridge.connect();

  if (connectBtn) connectBtn.addEventListener('click', () => { void ExtensionBridge.connect(); });
  if (disconnectBtn) {
    disconnectBtn.addEventListener('click', () => {
      ExtensionBridge.disconnect();
      logActivity('system', 'Disconnected from extension', '');
      showToast('Disconnected. Chat is now general-only.');
    });
  }

  function setBusy(value) {
    if (send) send.hidden = value;
    if (stop) stop.hidden = !value;
    if (thinking) thinking.hidden = !value;
    if (prompt) prompt.disabled = value;
  }

  function cancelRequest() {
    if (!active) return;
    ExtensionBridge.cancelBrowser();
    active.abort();
    active = null;
    setBusy(false);
    logActivity('system', 'Request Cancelled', 'User aborted the in-flight model response.');
    if (notice) notice.textContent = 'Stopped waiting. The local model may finish its current request.';
    showToast('In-flight request cancelled.');
  }

  function performNewConversation() {
    ExtensionBridge.cancelBrowser(true);
    cancelRequest();
    history = [];
    if (messages) messages.replaceChildren();
    if (welcome) welcome.hidden = false;
    if (notice) notice.textContent = 'New conversation. Clearing the shared conversation…';
    if (prompt) {
      prompt.value = '';
      prompt.focus();
    }
    // Also clears the SHARED conversation (extension/shared-chat.ts) when connected -- the
    // side panel starts fresh too next time it resyncs, not just this tab's own render.
    void fetch('/api/conversation', { method: 'DELETE' }).then(async r => {
      if (!r.ok) throw new Error('Could not clear the shared conversation.');
      resyncFromSharedHistory((await r.json()).history);
    }).catch(e => { if (notice) notice.textContent = e.message; });
    logActivity('system', 'Conversation Cleared', 'Reset chat workspace context.');
    updateActivityLogUI();
    showToast('New conversation started.');
  }

  function requestNewConversation() {
    if (history.length > 0) {
      if (confirmModal) confirmModal.hidden = false;
    } else {
      performNewConversation();
    }
  }

  const btnNewChat = document.querySelector('#new-chat');
  if (btnNewChat) btnNewChat.addEventListener('click', requestNewConversation);
  
  const btnMobileNew = document.querySelector('#mobile-new');
  if (btnMobileNew) btnMobileNew.addEventListener('click', requestNewConversation);
  
  if (stop) stop.addEventListener('click', cancelRequest);

  // Clear Confirmation Handlers
  if (cancelConfirmBtn) {
    cancelConfirmBtn.addEventListener('click', () => {
      if (confirmModal) confirmModal.hidden = true;
    });
  }

  if (proceedConfirmBtn) {
    proceedConfirmBtn.addEventListener('click', () => {
      if (confirmModal) confirmModal.hidden = true;
      performNewConversation();
    });
  }

  // Export Chat Handler
  if (exportChatBtn) {
    exportChatBtn.addEventListener('click', () => {
      if (history.length === 0) {
        showToast('No messages in history to export.');
        return;
      }

      let markdown = `# Aegis Local Chat Transcript\n`;
      markdown += `*Exported on ${new Date().toLocaleString()}*\n\n`;
      markdown += `---\n\n`;

      history.forEach(m => {
        const sender = m.role === 'user' ? '**You**' : '**Qwen (Local)**';
        markdown += `${sender}:\n${m.content}\n\n`;
      });

      // Copy to Clipboard
      navigator.clipboard.writeText(markdown).then(() => {
        showToast('Chat transcript copied to clipboard!');
      }).catch(() => {});

      // Download .md File
      try {
        const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `aegis-chat-transcript-${Date.now()}.md`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        logActivity('system', 'Transcript Exported', `Exported ${history.length} messages.`);
      } catch (e) {
        // Fallback handled via copy
      }
    });
  }

  // Settings Modal Handlers
  const profileInputs = [...document.querySelectorAll('.setting-profile-grid input[data-ref]')];
  async function loadProfileIntoInputs() {
    for (const el of profileInputs) el.value = '';
    const status = document.querySelector('#extension-profile-status');
    if (status) {
      const refs = await ExtensionBridge.getSavedProfileRefs().catch(() => []);
      status.textContent = refs.length
        ? `${refs.length} detail field(s) saved in the extension. Values stay there and are never returned to this chat.`
        : 'Connect to the extension to save your details there.';
    }
  }

  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', () => {
      loadProfileIntoInputs();
      if (settingsModal) settingsModal.hidden = false;
    });
  }

  if (closeSettingsBtn) {
    closeSettingsBtn.addEventListener('click', () => {
      if (settingsModal) settingsModal.hidden = true;
    });
  }

  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener('click', async () => {
      settings.autoscroll = setAutoscroll ? setAutoscroll.checked : true;
      settings.privacyBadge = setPrivacyBadge ? setPrivacyBadge.checked : true;
      settings.soundCues = setSoundCues ? setSoundCues.checked : false;

      try {
        localStorage.setItem('aegis_agent_settings', JSON.stringify(settings));
      } catch (e) {}

      const entries = profileInputs
        .filter(el => el.value.trim())
        .map(el => [el.dataset.ref, el.value.trim()]);
      if (entries.length) {
        try { await ExtensionBridge.storeProfile(entries); }
        catch (error) { showToast(error.message); return; }
      }
      for (const el of profileInputs) el.value = '';
      try { localStorage.removeItem(STANDALONE_PROFILE_KEY); } catch { /* old local copy may be unavailable */ }

      if (settingsModal) settingsModal.hidden = true;
      logActivity('system', 'Settings Saved', `Autoscroll: ${settings.autoscroll}, Badge: ${settings.privacyBadge}`);
      showToast('Agent preferences saved.');
    });
  }

  // Activity Log Drawer Handlers
  if (toggleActivityLogBtn) {
    toggleActivityLogBtn.addEventListener('click', () => {
      updateActivityLogUI();
      if (activityDrawer) activityDrawer.hidden = false;
    });
  }

  if (closeDrawerBtn) {
    closeDrawerBtn.addEventListener('click', () => {
      if (activityDrawer) activityDrawer.hidden = true;
    });
  }

  if (clearActivityLogBtn) {
    clearActivityLogBtn.addEventListener('click', () => {
      activityLog.length = 0;
      updateActivityLogUI();
      showToast('Activity log cleared.');
    });
  }

  if (copyActivityLogBtn) {
    copyActivityLogBtn.addEventListener('click', () => {
      const json = JSON.stringify(activityLog, null, 2);
      navigator.clipboard.writeText(json).then(() => {
        showToast('Activity log JSON copied to clipboard!');
      });
    });
  }

  // Popovers & Composer Tool Elements
  const modelStatusTrigger = document.querySelector('#model-status-trigger');
  const modelStatusPopover = document.querySelector('#model-status-popover');
  const popModelStatus = document.querySelector('#pop-model-status');
  const popoverCheckBtn = document.querySelector('#popover-check-btn');

  const composerPrivacyPill = document.querySelector('#composer-privacy-pill');
  const privacyStatusPopover = document.querySelector('#privacy-status-popover');

  const btnAttach = document.querySelector('#btn-attach');
  const attachmentMenu = document.querySelector('#attachment-menu');
  const fileInputHidden = document.querySelector('#file-input-hidden');
  const attachmentPreviewContainer = document.querySelector('#attachment-preview-container');

  const btnVoice = document.querySelector('#btn-voice');
  const voiceIndicator = document.querySelector('#voice-indicator');
  const voiceTimer = document.querySelector('#voice-timer');

  // File Attachments State
  const attachedFiles = [];

  function renderAttachmentPreviews() {
    if (!attachmentPreviewContainer) return;
    if (attachedFiles.length === 0) {
      attachmentPreviewContainer.hidden = true;
      attachmentPreviewContainer.replaceChildren();
      return;
    }

    attachmentPreviewContainer.hidden = false;
    attachmentPreviewContainer.innerHTML = attachedFiles.map((fileObj, idx) => `
      <div class="attachment-pill">
        ${fileObj.isImage ? `<img src="${fileObj.dataUrl}" alt="${fileObj.name}" class="attachment-thumbnail">` : '📄'}
        <span>${fileObj.name}</span>
        <span class="attachment-remove" data-idx="${idx}" title="Remove attachment">✕</span>
      </div>
    `).join('');

    attachmentPreviewContainer.querySelectorAll('.attachment-remove').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = Number(e.currentTarget.dataset.idx);
        attachedFiles.splice(idx, 1);
        renderAttachmentPreviews();
      });
    });
  }

  if (btnAttach) {
    btnAttach.addEventListener('click', (e) => {
      e.stopPropagation();
      if (attachmentMenu) attachmentMenu.hidden = !attachmentMenu.hidden;
    });
  }

  document.querySelectorAll('.attach-option').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const type = e.currentTarget.dataset.type;
      if (attachmentMenu) attachmentMenu.hidden = true;
      if (fileInputHidden) {
        if (type === 'image') fileInputHidden.accept = 'image/png,image/jpeg,image/webp';
        else if (type === 'doc') fileInputHidden.accept = 'application/pdf,text/plain,.docx';
        else fileInputHidden.accept = '*/*';
        fileInputHidden.click();
      }
    });
  });

  if (fileInputHidden) {
    fileInputHidden.addEventListener('change', () => {
      const files = Array.from(fileInputHidden.files || []);
      files.forEach(file => {
        const isImage = file.type.startsWith('image/');
        const fileObj = { name: file.name, size: file.size, type: file.type, isImage, dataUrl: '' };
        
        if (isImage) {
          const reader = new FileReader();
          reader.onload = (e) => {
            fileObj.dataUrl = e.target.result;
            renderAttachmentPreviews();
          };
          reader.readAsDataURL(file);
        }
        attachedFiles.push(fileObj);
      });

      fileInputHidden.value = '';
      renderAttachmentPreviews();
      logActivity('system', 'Files Attached', `${files.length} file(s) added to composer context.`);
      showToast(`${files.length} file(s) attached.`);
    });
  }

  // Voice Input (Web Speech API Integration)
  let isRecording = false;
  let voiceRecognition = null;
  let voiceSeconds = 0;
  let voiceTimerInterval = null;

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

  if (btnVoice) {
    btnVoice.addEventListener('click', () => {
      if (isRecording) {
        stopVoiceRecording();
      } else {
        startVoiceRecording();
      }
    });
  }

  function startVoiceRecording() {
    if (!SpeechRecognition) {
      showToast('Speech recognition unsupported in this browser. Please type.');
      logActivity('system', 'Voice Input Unsupported', 'Browser lacks Web Speech API.');
      return;
    }

    try {
      voiceRecognition = new SpeechRecognition();
      voiceRecognition.continuous = true;
      voiceRecognition.interimResults = true;

      voiceRecognition.onstart = () => {
        isRecording = true;
        if (btnVoice) btnVoice.classList.add('recording');
        if (voiceIndicator) voiceIndicator.hidden = false;
        voiceSeconds = 0;
        if (voiceTimer) voiceTimer.textContent = '00:00';

        voiceTimerInterval = setInterval(() => {
          voiceSeconds++;
          const mins = String(Math.floor(voiceSeconds / 60)).padStart(2, '0');
          const secs = String(voiceSeconds % 60).padStart(2, '0');
          if (voiceTimer) voiceTimer.textContent = `${mins}:${secs}`;
        }, 1000);

        logActivity('system', 'Voice Listening', 'Recording microphone input...');
        showToast('Listening...');
      };

      voiceRecognition.onresult = (event) => {
        let transcript = '';
        for (let i = event.resultIndex; i < event.results.length; ++i) {
          transcript += event.results[i][0].transcript;
        }
        if (prompt && transcript) {
          prompt.value = transcript;
        }
      };

      voiceRecognition.onerror = (event) => {
        showToast(`Voice error: ${event.error || 'Permission denied'}`);
        stopVoiceRecording();
      };

      voiceRecognition.onend = () => {
        stopVoiceRecording();
      };

      voiceRecognition.start();
    } catch (e) {
      showToast('Microphone access denied or busy.');
      stopVoiceRecording();
    }
  }

  function stopVoiceRecording() {
    isRecording = false;
    if (voiceTimerInterval) {
      clearInterval(voiceTimerInterval);
      voiceTimerInterval = null;
    }
    if (voiceRecognition) {
      try { voiceRecognition.stop(); } catch (e) {}
      voiceRecognition = null;
    }
    if (btnVoice) btnVoice.classList.remove('recording');
    if (voiceIndicator) voiceIndicator.hidden = true;
  }

  // Model & Privacy Status Popover Handlers
  if (modelStatusTrigger) {
    modelStatusTrigger.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modelStatusPopover) modelStatusPopover.hidden = !modelStatusPopover.hidden;
      if (privacyStatusPopover) privacyStatusPopover.hidden = true;
    });
  }

  if (composerPrivacyPill) {
    composerPrivacyPill.addEventListener('click', (e) => {
      e.stopPropagation();
      if (privacyStatusPopover) privacyStatusPopover.hidden = !privacyStatusPopover.hidden;
      if (modelStatusPopover) modelStatusPopover.hidden = true;
    });
  }

  if (popoverCheckBtn) {
    popoverCheckBtn.addEventListener('click', () => {
      refreshModel();
      if (modelStatusPopover) modelStatusPopover.hidden = true;
    });
  }

  // Document Click Handler to Dismiss Popovers
  document.addEventListener('click', (e) => {
    if (attachmentMenu && !attachmentMenu.contains(e.target) && e.target !== btnAttach) {
      attachmentMenu.hidden = true;
    }
    if (modelStatusPopover && !modelStatusPopover.contains(e.target) && e.target !== modelStatusTrigger) {
      modelStatusPopover.hidden = true;
    }
    if (privacyStatusPopover && !privacyStatusPopover.contains(e.target) && e.target !== composerPrivacyPill) {
      privacyStatusPopover.hidden = true;
    }
  });

  // Close modals & popovers on Escape Key
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (settingsModal && !settingsModal.hidden) settingsModal.hidden = true;
      if (activityDrawer && !activityDrawer.hidden) activityDrawer.hidden = true;
      if (confirmModal && !confirmModal.hidden) confirmModal.hidden = true;
      if (attachmentMenu) attachmentMenu.hidden = true;
      if (modelStatusPopover) modelStatusPopover.hidden = true;
      if (privacyStatusPopover) privacyStatusPopover.hidden = true;
    }
  });

  document.querySelectorAll('[data-prompt]').forEach(button => {
    button.addEventListener('click', () => {
      if (active) return;
      if (prompt) {
        prompt.value = button.dataset.prompt;
        prompt.focus();
      }
    });
  });

  if (prompt) {
    prompt.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        if (form) form.requestSubmit();
      }
    });
  }

  if (form) {
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (active || !prompt || !prompt.value.trim()) return;
      const { state: connectState, connectedTab } = ExtensionBridge.getState();
      if (connectState !== 'connected' && ready === false) {
        if (notice) notice.textContent = 'Local Qwen isn’t responding. Use "Check again" once it’s running.';
        return;
      }
      let text = prompt.value.trim();

      // Append file references if attached
      if (attachedFiles.length > 0) {
        const fileNames = attachedFiles.map(f => `[Attached: ${f.name}]`).join(' ');
        text = `${fileNames}\n${text}`;
        attachedFiles.length = 0;
        renderAttachmentPreviews();
      }
      if (text.length > 4000) {
        if (notice) notice.textContent = 'Please keep your message under 4,000 characters.';
        return;
      }

      const controller = new AbortController();
      active = controller;
      addMessage('user', text);
      prompt.value = '';
      if (notice) notice.textContent = '';
      setBusy(true);
      playSoundCue(520, 'sine');
      logActivity('turn', 'User Message Sent', text.substring(0, 60) + (text.length > 60 ? '…' : ''));

      if (connectState === 'connected') {
        try {
          const intent = await ExtensionBridge.classifyIntent(text);
          const loginOrder = /^\s*(?:first\s+)?(?:(?:please|can you|could you|can u)\s+)?(?:log\s*in|login|sign\s*in)\b/i.test(text)
            || /\b(?:open|visit|go\s+to|navigate\s+to)\s+(?:https?:\/\/\S+|(?:the\s+)?pradan\b).*\b(?:log\s*in|login|sign\s*in)\b/i.test(text);
          if (loginOrder) await sendAutomatedLoginTurn(text, controller);
          else if (intent === 'inspect' || intent === 'act') await sendPageAwareTurn(text, controller, intent);
          else await sendBrowserTurn(text, controller);
        } catch (error) {
          if (active === controller) { if (notice) notice.textContent = error.message; active = null; setBusy(false); }
        }
      } else {
        await sendGeneralChatTurn(text, controller);
      }
    });

    async function sendBrowserTurn(text, controller) {
      try {
        const result = await ExtensionBridge.sendSharedChat(text, controller.signal, progress => {
          if (active === controller && notice) notice.textContent = progress;
        });
        if (active !== controller) return;
        if (!result.ok) throw new Error(result.error || "Couldn't complete the browser request.");
        resyncFromSharedHistory(result.history || []);
        if (notice) notice.textContent = '';
      } catch (error) {
        if (active !== controller) return;
        if (prompt) prompt.value = text;
        if (notice) notice.textContent = error.message;
      } finally {
        if (active === controller) { active = null; setBusy(false); }
      }
    }

    async function sendAutomatedLoginTurn(text, controller) {
      try {
        const refs = await ExtensionBridge.getSavedProfileRefs();
        if (!refs.includes('USERNAME_1') || !refs.includes('PASSWORD_1')) {
          throw new Error('Save your username and password in the extension’s “Your details” panel before signing in.');
        }
        const result = await ExtensionBridge.sendAutomatedLogin(text, controller.signal, progress => {
          if (active === controller && notice) notice.textContent = progress;
        });
        if (active !== controller) return;
        if (!result.ok) throw new Error(result.error || 'The browser workflow did not complete.');
        const history = await ExtensionBridge.getSharedHistory();
        resyncFromSharedHistory(history.history || result.history || []);
        if (notice) notice.textContent = 'Login workflow and requested follow-up completed.';
      } catch (error) {
        if (active !== controller) return;
        if (prompt) prompt.value = text;
        if (notice) notice.textContent = error.message;
      } finally {
        if (active === controller) { active = null; setBusy(false); }
      }
    }

    async function sendGeneralChatTurn(text, controller) {
      const deadline = setTimeout(() => controller.abort(), 35000);
      try {
        let response;
        try {
          response = await fetch('/api/conversation', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text }),
            signal: controller.signal,
          });
        } catch (networkError) {
          // fetch() itself threw -- no HTTP response was ever received (connection refused /
          // DNS / offline). This is NOT a Qwen problem; the backend process (server.main:app)
          // is down or unreachable. A raw "Failed to fetch" is not an accurate message for a
          // user to act on -- distinguish it from the case where the backend answered but
          // reported Qwen itself as unavailable (handled by the !response.ok branch below).
          if (controller.signal.aborted) throw networkError; // let the abort path's own message win
          throw new Error("Can't reach the local server — is it running?");
        }
        if (!response.ok) {
          if (response.status === 409) {
            const conflict = await response.json();
            throw new Error(conflict.error || 'Qwen is replying in the other window. Try again shortly.');
          }
          if (response.status !== 422) void refreshModel();
          throw new Error(response.status === 422 ? 'Message could not be accepted. Start a new conversation and try again.' : 'Local Qwen is unavailable or busy. Try again shortly.');
        }
        const result = await response.json();
        if (typeof result.reply !== 'string' || result.provider !== 'qwen-local') {
          throw new Error('Unexpected model response. Please try again.');
        }
        if (active !== controller || controller.signal.aborted) return;
        resyncFromSharedHistory(result.history);
        playSoundCue(660, 'sine');
        logActivity('turn', 'Assistant Reply Received', `Provider: ${result.provider} (${result.reply.length} chars)`);
      } catch (error) {
        if (active !== controller) return;
        const last = messages ? messages.lastElementChild : null;
        if (last && last.classList && last.classList.contains('message')) last.remove();
        if (prompt) prompt.value = text;
        if (welcome && messages) welcome.hidden = messages.childElementCount > 0;
        if (notice) notice.textContent = controller.signal.aborted ? 'Response timed out. Your message is ready to retry.' : error.message;
        logActivity('system', 'Model Error', error.message);
      } finally {
        clearTimeout(deadline);
        if (active === controller) {
          active = null;
          setBusy(false);
          if (prompt) prompt.focus();
        }
      }
    }

    /** CONNECTED route: AUTOFILL_START through ExtensionBridge, the EXACT SAME pipeline the
     *  side panel drives (instruction PII-scanned by scanInstructionText before it ever
     *  reaches /plan-context, route_planner -> Schema A -> Qwen -> Schema B -> AF_FILL -> the
     *  6-check validator against the connected tab's live DOM). Renders inline status
     *  progression + the shared audit card, exactly like the side panel. */
    async function sendPageAwareTurn(text, controller, intent = 'act') {
      const savedRefs = await ExtensionBridge.getSavedProfileRefs().catch(() => []);
      if (intent === 'act' && !savedRefs.length) {
        if (active === controller) {
          active = null;
          setBusy(false);
        }
        const last = messages ? messages.lastElementChild : null;
        if (last && last.classList && last.classList.contains('message')) last.remove();
        if (prompt) prompt.value = text;
        if (notice) notice.textContent = 'Add at least one value under Settings → “Your details” before sending a page-aware message.';
        return;
      }

      const audit = addAuditCard();
      const statusMsg = addMessage('assistant', 'Scanning the connected tab locally…');
      let pendingRefusals = [];
      const settle = (final) => {
        if (active !== controller) return;
        clearTimeout(safetyTimer);
        active = null;
        setBusy(false);
        statusMsg.querySelector('.message-content').textContent = final;
        logActivity('turn', 'Page-aware turn finished', final.substring(0, 80));
      };
      const safetyTimer = setTimeout(() => {
        if (active === controller) settle('Timed out waiting for the extension. Nothing was filled.');
      }, 40000);

      // The external page sends no saved values. The extension resolves its own vault after
      // the local scan and sends Qwen only field kinds and opaque references.
      ExtensionBridge.actOnTab(text, [], (msg) => {
        if (active !== controller) return;
        switch (msg && msg.type) {
          case 'AUTOFILL_SCHEMA_A':
            audit.setSchemaA(msg.context, msg.reasoning || [], !!msg.instruction);
            statusMsg.querySelector('.message-content').textContent = 'Local planner reasoning over the sanitized context…';
            break;
          case 'AUTOFILL_PLAN_B':
            audit.setPlan(msg.actions || []);
            break;
          case 'AUTOFILL_INSTRUCTION_SCAN':
            if (msg.verdict === 'has-sensitive') {
              addMessage('assistant', 'Your message looked like it contained a value (email / number). It was NOT sent to the model — only the sanitized field summary was.');
            }
            break;
          case 'AUTOFILL_REFUSALS':
            pendingRefusals = msg.refusals || [];
            break;
          case 'AUTOFILL_RESULT':
            if (msg.reason === 'inspected') {
              audit.setVerdict(0, 0, []);
              settle(msg.detail || 'The page inspection completed locally.');
              break;
            }
            if (msg.reason === 'success') {
              audit.setVerdict(msg.filled || 0, msg.planned || 0, pendingRefusals);
              settle((msg.filled || 0) > 0
                ? `Filled ${msg.filled} field(s) on the connected tab. See the card above for what the validator approved.`
                : 'Nothing was filled — the validator refused every proposed action. See the card above for why.');
            } else if (msg.reason === 'no-fields') {
              audit.fail('No actionable fields exist on this page.');
              settle('No actionable fields exist on this page.');
            } else if (msg.reason === 'nothing-to-fill' && msg.detail) {
              audit.fail(msg.detail);
              settle(msg.detail);
            } else if (msg.reason === 'observation-failed') {
              const detail = msg.detail ? ` ${String(msg.detail).slice(0, 200)}` : '';
              audit.fail(`The page could not be scanned.${detail}`);
              settle(`The page could not be scanned.${detail}`);
            } else {
              audit.fail(AF_REASON_TEXT[msg.reason] || msg.reason || 'unknown error');
              settle(`Could not act on the page: ${AF_REASON_TEXT[msg.reason] || msg.reason || 'unknown error'}.`);
            }
            pendingRefusals = [];
            break;
          default:
            break;
        }
      }, intent);
    }
  }
}

/** Read an older plaintext local profile only for one-time migration into extension storage. */
const STANDALONE_PROFILE_KEY = 'aegis.standalone.profile';
function loadStandaloneProfile() {
  try {
    const raw = localStorage.getItem(STANDALONE_PROFILE_KEY);
    const obj = raw ? JSON.parse(raw) : {};
    return Object.entries(obj).filter(([, v]) => typeof v === 'string' && v.trim());
  } catch {
    return [];
  }
}

// Initialize on DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
  new AegisOnboarding();
  initMainChat();
});

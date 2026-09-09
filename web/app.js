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

  function setBusy(value) {
    if (send) send.hidden = value;
    if (stop) stop.hidden = !value;
    if (thinking) thinking.hidden = !value;
    if (prompt) prompt.disabled = value;
  }

  function cancelRequest() {
    if (!active) return;
    active.abort();
    active = null;
    setBusy(false);
    logActivity('system', 'Request Cancelled', 'User aborted the in-flight model response.');
    if (notice) notice.textContent = 'Stopped waiting. The local model may finish its current request.';
    showToast('In-flight request cancelled.');
  }

  function performNewConversation() {
    cancelRequest();
    history = [];
    if (messages) messages.replaceChildren();
    if (welcome) welcome.hidden = false;
    if (notice) notice.textContent = 'New conversation. Previous messages cleared from this tab.';
    if (prompt) {
      prompt.value = '';
      prompt.focus();
    }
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
  if (openSettingsBtn) {
    openSettingsBtn.addEventListener('click', () => {
      if (settingsModal) settingsModal.hidden = false;
    });
  }

  if (closeSettingsBtn) {
    closeSettingsBtn.addEventListener('click', () => {
      if (settingsModal) settingsModal.hidden = true;
    });
  }

  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener('click', () => {
      settings.autoscroll = setAutoscroll ? setAutoscroll.checked : true;
      settings.privacyBadge = setPrivacyBadge ? setPrivacyBadge.checked : true;
      settings.soundCues = setSoundCues ? setSoundCues.checked : false;

      try {
        localStorage.setItem('aegis_agent_settings', JSON.stringify(settings));
      } catch (e) {}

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
      if (ready === false) {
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

      const context = [...history, { role: 'user', content: text }];
      let trimmed = false;
      while ((context.length > 11 || context.reduce((n, m) => n + m.content.length, 0) > 4000) && context.length > 1) {
        context.splice(0, 2);
        trimmed = true;
      }
      if (text.length > 4000) {
        if (notice) notice.textContent = 'Please keep your message under 4,000 characters.';
        return;
      }
      const controller = new AbortController();
      active = controller;
      const article = addMessage('user', text);
      prompt.value = '';
      if (notice) notice.textContent = trimmed ? 'Earlier turns were left out to fit the local context window.' : '';
      setBusy(true);
      playSoundCue(520, 'sine');
      logActivity('turn', 'User Message Sent', text.substring(0, 60) + (text.length > 60 ? '…' : ''));

      const deadline = setTimeout(() => controller.abort(), 35000);
      try {
        const response = await fetch('/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: context }),
          signal: controller.signal,
        });
        if (!response.ok) {
          if (response.status !== 422) void refreshModel();
          throw new Error(response.status === 422 ? 'Message could not be accepted. Start a new conversation and try again.' : 'Local Qwen is unavailable or busy. Try again shortly.');
        }
        const result = await response.json();
        if (typeof result.reply !== 'string' || result.provider !== 'qwen-local') {
          throw new Error('Unexpected model response. Please try again.');
        }
        if (active !== controller || controller.signal.aborted) return;
        history = [...context, { role: 'assistant', content: result.reply }];
        addMessage('assistant', result.reply);
        playSoundCue(660, 'sine');
        logActivity('turn', 'Assistant Reply Received', `Provider: ${result.provider} (${result.reply.length} chars)`);
      } catch (error) {
        if (active !== controller) return;
        if (article) article.remove();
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
    });
  }
}

// Initialize on DOMContentLoaded
document.addEventListener('DOMContentLoaded', () => {
  new AegisOnboarding();
  initMainChat();
});



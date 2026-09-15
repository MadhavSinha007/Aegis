/**
 * Aegis chat side panel (chrome.sidePanel).
 *
 * Two modes on the SAME thread:
 *   - BROWSER CHAT (default): local Qwen classifies chat or runs browser tools, via
 *     the background's SIDEPANEL_CHAT router shared with the standalone chat.
 *   - ACT ON THE CURRENT TAB (checkbox): the instruction is passed, alongside a scan of
 *     whichever tab is active AT SEND TIME, into the SAME pipeline the popup Autofill flow
 *     uses -- scan -> Schema A (schema-a-from-autofill) -> /plan-context -> Schema B ->
 *     local-validator (6 checks) -> fill. The panel renders the sanitized payload, the
 *     model's plan, and the per-field validator verdict INLINE in the conversation.
 *
 * The ONLY network-shaped call from this file is the device-local analyzer (loopback
 * :ANALYZER_PORT) for the vision gate and the instruction PII scan -- never a planner, never
 * an external host. Everything else goes to the background over the authenticated port.
 */
import { analyzeScene, type SceneAnalysis } from './analyzer-io';
import { redactImage } from './redact-canvas';
import { encryptLocal, decryptLocal } from './local-crypto';

const modeChip = document.querySelector<HTMLElement>('#sp-mode')!;
const thread = document.querySelector<HTMLElement>('#sp-thread')!;
const form = document.querySelector<HTMLFormElement>('#sp-form')!;
const input = document.querySelector<HTMLTextAreaElement>('#sp-input')!;
const stopBtn = document.querySelector<HTMLButtonElement>('#sp-stop')!;
const sendBtn = document.querySelector<HTMLButtonElement>('#sp-send')!;
const actOnPage = document.querySelector<HTMLInputElement>('#sp-act-on-page')!;
const agentActionsCheckbox = document.querySelector<HTMLInputElement>('#sp-agent-actions')!;
const tabHint = document.querySelector<HTMLElement>('#sp-tab-hint')!;
const newBtn = document.querySelector<HTMLButtonElement>('#sp-new')!;
const detailInputs = [...document.querySelectorAll<HTMLInputElement>('#sp-details-grid input[data-ref], #sp-credentials-grid input[data-ref]')];
/** These two refs are stored ENCRYPTED (local-crypto.ts's AES-GCM) -- every other "Your
 *  details" field stays plain JSON in chrome.storage.local, unchanged. */
const ENCRYPTED_REFS = new Set(['USERNAME_1', 'PASSWORD_1']);
const agentModeSelect = document.querySelector<HTMLSelectElement>('#sp-agent-mode')!;
const agentModePill = document.querySelector<HTMLElement>('#sp-agent-mode-pill')!;
const bypassDialog = document.querySelector<HTMLDialogElement>('#sp-bypass-dialog')!;
const bypassConfirmBtn = document.querySelector<HTMLButtonElement>('#sp-bypass-confirm')!;
const bypassCancelBtn = document.querySelector<HTMLButtonElement>('#sp-bypass-cancel')!;
const stepConfirmDialog = document.querySelector<HTMLDialogElement>('#sp-step-confirm-dialog')!;
const stepConfirmTitle = document.querySelector<HTMLElement>('#sp-step-confirm-title')!;
const stepConfirmDetail = document.querySelector<HTMLElement>('#sp-step-confirm-detail')!;
const stepConfirmApprove = document.querySelector<HTMLButtonElement>('#sp-step-confirm-approve')!;
const stepConfirmDeny = document.querySelector<HTMLButtonElement>('#sp-step-confirm-deny')!;
const planApproveDialog = document.querySelector<HTMLDialogElement>('#sp-plan-approve-dialog')!;
const planApproveDetail = document.querySelector<HTMLElement>('#sp-plan-approve-detail')!;
const planApproveApprove = document.querySelector<HTMLButtonElement>('#sp-plan-approve-approve')!;
const planApproveDeny = document.querySelector<HTMLButtonElement>('#sp-plan-approve-deny')!;
const privacyProofBtn = document.querySelector<HTMLButtonElement>('#sp-privacy-proof')!;

const STORE_KEY = 'aegis.sidepanel.profile';

// ---- stored contact profile (device-local) --------------------------------------------
async function loadProfile() {
  try {
    const got = await chrome.storage.local.get(STORE_KEY);
    const p = (got?.[STORE_KEY] ?? {}) as Record<string, string>;
    for (const el of detailInputs) {
      const ref = el.dataset.ref!;
      const stored = p[ref];
      if (typeof stored !== 'string' || !stored) continue;
      if (ENCRYPTED_REFS.has(ref)) {
        try { el.value = await decryptLocal(stored); } catch { /* corrupt/undecryptable -- leave blank, do not throw */ }
      } else {
        el.value = stored;
      }
    }
  } catch { /* storage unavailable -- fields just start empty */ }
}
let profileWrite = Promise.resolve();
function saveProfile(el: HTMLInputElement) {
  const ref = el.dataset.ref!;
  const value = el.value.trim();
  // Only update the edited ref: the connected web chat may have added other details to the
  // same extension vault while this panel was open. Serialize local edits so two rapid
  // username/password changes cannot race each other's read-modify-write cycle.
  profileWrite = profileWrite.then(async () => {
    const got = await chrome.storage.local.get(STORE_KEY);
    const profile = { ...((got?.[STORE_KEY] ?? {}) as Record<string, string>) };
    if (value) profile[ref] = ENCRYPTED_REFS.has(ref) ? await encryptLocal(value) : value;
    else delete profile[ref];
    await chrome.storage.local.set({ [STORE_KEY]: profile });
  }).catch(() => { /* storage unavailable -- do not expose a value through chat */ });
}
for (const el of detailInputs) el.addEventListener('change', () => {
  saveProfile(el);
  // A real login form was scanned before the extension asked for missing credentials.
  if (pendingLoginResume && (el.dataset.ref === 'USERNAME_1' || el.dataset.ref === 'PASSWORD_1')) {
    const username = detailInputs.find(d => d.dataset.ref === 'USERNAME_1');
    const password = detailInputs.find(d => d.dataset.ref === 'PASSWORD_1');
    if (username?.value.trim() && password?.value.trim()) {
      const resume = pendingLoginResume;
      pendingLoginResume = null;
      const match = /,?\s*(?:and\s+)?then\b\s*|\bafter\s+that\b,?\s*/i.exec(resume.text);
      const continuation = match ? resume.text.slice(match.index + match[0].length).trim() : '';
      const text = continuation ? `log in, then ${continuation}` : 'log in';
      pendingChatId = crypto.randomUUID();
      pendingChatText = text;
      pendingLoginSubmit = true;
      pendingRefusals = [];
      setBusy(true);
      addMsg('system', 'Saved in the extension. Resuming the scanned login form automatically.');
      send({ type: 'AUTOMATED_TURN', chatId: pendingChatId, windowId: resume.windowId,
        targetTabId: resume.targetTabId, text,
        entries: detailInputs.map(d => [d.dataset.ref!, d.value.trim()] as [string, string]).filter(([, v]) => v !== ''),
        tabScope: { kind: 'user-active' } });
    }
  }
});

// The local server owns general-chat memory for both interfaces; convo is a render copy.
type Turn = { role: 'user' | 'assistant'; content: string };
let convo: Turn[] = [];
let sharedSignature = "";

/** Re-renders the thread from a resynced history array (from the background, which owns the
 *  shared store) -- used on load and after every send, so this page never drifts from what the
 *  OTHER surface (side panel <-> standalone window) may have added meanwhile. */
function renderHistory(history: Turn[]) {
  convo = history;
  sharedSignature = JSON.stringify(history);
  thread.replaceChildren();
  for (const t of history) addMsg(t.role, t.content);
}

function addMsg(kind: 'user' | 'assistant' | 'system' | 'error', text: string): HTMLElement {
  const el = document.createElement('div');
  el.className = `sp-msg ${kind}`;
  el.textContent = text;
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
  return el;
}

/** The inline transparency card: what was sent, what the model proposed, what the validator
 *  did. Mirrors the popup's "view sanitized payload" panel, in the conversation. */
interface AgentStepResultLike {
  step: { type: string; ref: string; url: string | null; rationale: string };
  wasConfirmed: boolean;
  userApproved: boolean;
  executed: boolean;
  refusals: Array<{ check: string; ref: string; reason: string }>;
}

function addAuditCard(title = 'How this was handled — scan · sanitized payload · plan · validator'): {
  setSchemaA: (context: unknown, reasoning: AuditReason[], instructionSent: boolean) => void;
  setPlan: (actions: PlanAction[]) => void;
  setVerdict: (filled: number, planned: number, refusals: Refusal[]) => void;
  /** One labelled entry per navigate/click/submit/fill step -- action type, target,
   *  confirmation status, validator verdict. Demo-legible on its own: every mode (Confirm /
   *  Plan-approve / Bypass) produces the SAME entry shape here -- "unprompted" is shown
   *  plainly, never hidden, so Bypass never reads as "unlogged". */
  addStep: (r: AgentStepResultLike) => void;
  fail: (why: string) => void;
} {
  const card = document.createElement('details');
  card.className = 'sp-audit';
  card.open = true;
  const summary = document.createElement('summary');
  summary.textContent = title;
  const body = document.createElement('div');
  body.className = 'body';
  card.append(summary, body);
  thread.appendChild(card);
  thread.scrollTop = thread.scrollHeight;

  const section = (title: string) => {
    const h = document.createElement('h4'); h.textContent = title;
    const wrap = document.createElement('div'); wrap.append(h);
    body.appendChild(wrap);
    return wrap;
  };

  return {
    setSchemaA(context, reasoning, instructionSent) {
      const s = section('Sent to the local planner (Qwen, 127.0.0.1) — contract Schema A');
      const note = document.createElement('div');
      note.className = 'verdict-row noimg';
      const removed = (reasoning || []).filter(r => r.disclosure === 'remove');
      note.textContent =
        `NO screenshot / image · NO page text · NO field values · NO URL / labels` +
        (instructionSent ? '  ·  instruction forwarded as data (PII-scanned first)' : '  ·  no instruction forwarded') +
        (removed.length ? `\n${removed.length} field(s) REMOVED — not sent: ${removed.map(r => r.kind).join(', ')}` : '');
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify(context, null, 2);
      s.append(note, pre);
    },
    setPlan(actions) {
      const s = section('Planner proposed (Schema B)');
      const pre = document.createElement('pre');
      pre.textContent = actions.length
        ? actions.map(a => `${a.type}  field ${short(a.ref)}  <- ${a.value_ref ?? 'null'}`).join('\n')
        : '(no actions)';
      s.append(pre);
    },
    setVerdict(filled, planned, refusals) {
      const s = section('On-device validator verdict');
      const line = document.createElement('div');
      line.className = 'verdict-row';
      line.textContent = `${filled} of ${planned} field(s) filled after all 6 checks.`;
      s.append(line);
      for (const r of refusals) {
        const rr = document.createElement('div');
        rr.className = 'verdict-row refuse';
        rr.textContent = `REFUSED [${r.check}]  field ${short(r.ref)} — ${r.reason}`;
        s.append(rr);
      }
      if (!refusals.length && filled === planned && planned > 0) {
        const ok = document.createElement('div');
        ok.className = 'verdict-row ok';
        ok.textContent = 'All proposed fills approved.';
        s.append(ok);
      }
    },
    addStep(r) {
      const s = section(`${r.step.type.toUpperCase()}  ${r.step.type === 'navigate' ? (r.step.url ?? '') : short(r.step.ref)}`);
      const confirmLine = document.createElement('div');
      confirmLine.className = 'verdict-row';
      confirmLine.textContent = r.wasConfirmed
        ? `Confirmation: ${r.userApproved ? 'user APPROVED' : 'user DENIED'}`
        : 'Confirmation: not asked (allowed outright, or mode bypassed the prompt)';
      s.append(confirmLine);
      if (r.executed) {
        const ok = document.createElement('div');
        ok.className = 'verdict-row ok';
        ok.textContent = 'Validator verdict: ALLOWED — executed.';
        s.append(ok);
      } else {
        for (const x of r.refusals) {
          const rr = document.createElement('div');
          rr.className = 'verdict-row refuse';
          rr.textContent = `REFUSED [${x.check}] — ${x.reason}`;
          s.append(rr);
        }
        if (!r.refusals.length) {
          const rr = document.createElement('div');
          rr.className = 'verdict-row refuse';
          rr.textContent = 'Not executed (halted by an earlier step, or denied).';
          s.append(rr);
        }
      }
    },
    fail(why) {
      const s = section('Result');
      const rr = document.createElement('div');
      rr.className = 'verdict-row refuse';
      rr.textContent = `Blocked: ${why}. Nothing was filled.`;
      s.append(rr);
    },
  };
}
const short = (u: string) => (typeof u === 'string' ? u.slice(0, 8) : String(u));

/** Device-local vision gate for the "act on the tab" flow: run the analyzer's scene pass over
 *  the captured frame. Returns true if it answered (analyzer up + processed the frame). The
 *  side panel's /plan-context path sends no screenshot, so this is a liveness check on the
 *  local perception stack, not a "screenshot is safe to send" check. */
async function inspectCapture(screenshotDataUrl: string | null): Promise<SceneAnalysis | null> {
  try {
    // A liveness probe: any analyzer response (image or text-only) counts as vision passing.
    // The /plan-context path never sends this data anywhere else -- it exists only to confirm
    // the local perception stack is up before proceeding. Its return value is ALSO the same
    // redaction data the "Privacy proof" panel below renders -- reused, not recomputed.
    return screenshotDataUrl
      ? await analyzeScene(screenshotDataUrl, [], 1)
      : await analyzeScene(undefined, ['liveness probe'], 1);
  } catch {
    return null;
  }
}

type AuditReason = { ref: string; kind: string; sensitivity: string; disclosure?: string };

// ---- Privacy proof report: presentation only, over data the pipeline already produced -------
// Every field below is populated from messages sidepanel.ts already receives for its inline
// audit card (AUTOFILL_SCHEMA_A, AUTOFILL_CAPTURE/inspectCapture's SceneAnalysis, AUTOFILL_RESULT)
// -- no new scan, no new redaction call, no new classification. redactImage() (already used by
// the popup's own "view planner input" panel) is reused here to paint the SAME redaction boxes
// the analyzer already returned onto the SAME captured screenshot, purely for display. Handed
// off to a dedicated full-tab report (report.html) via chrome.storage.local, so it renders full
// screen -- clean for a demo recording -- rather than cramped inside the side panel.
type FieldBox = { ref: string; kind: string; sensitivity: string;
  box: { xPct: number; yPct: number; wPct: number; hPct: number } };
type OcrLine = { box: [number, number, number, number]; pii: string[]; secrets: string[]; redact: boolean };
interface PrivacyProof {
  startedAt: number; finishedAt: number;
  pageTitle: string; pageUrl: string;
  originalScreenshot: string | null; redactedScreenshot: string | null;
  redactionCount: number; faceCount: number; ocrEngine: string | null; analyzerMs: number;
  ocrLines: OcrLine[]; fieldBoxes: FieldBox[];
  schemaAContext: { fields: unknown[] } | null; disclosureReasoning: AuditReason[]; instructionSent: boolean;
  filled: number; planned: number;
}
const PRIVACY_PROOF_STORE_KEY = 'aegis.privacyProof.last';
let draftProof: Partial<PrivacyProof> | null = null;
let lastPrivacyProof: PrivacyProof | null = null;

async function openPrivacyReport() {
  if (lastPrivacyProof) {
    await chrome.storage.local.set({ [PRIVACY_PROOF_STORE_KEY]: lastPrivacyProof }).catch(() => {});
  }
  const url = chrome.runtime.getURL(`report.html${lastPrivacyProof ? '' : '?empty=1'}`);
  void chrome.tabs.create({ url });
}
privacyProofBtn.addEventListener('click', () => { void openPrivacyReport(); });
const PRIVACY_PROOF_COMMAND = /^\s*(?:show|open)?\s*(?:the\s+)?privacy\s*proof\s*[.!?]?\s*$/i;
type PlanAction = { type: string; ref: string; value_ref: string | null };
type Refusal = { check: string; ref: string; reason: string };

// ---- port to background --------------------------------------------------------------
let port: chrome.runtime.Port;
let busy = false;
let activeAudit: ReturnType<typeof addAuditCard> | null = null;
let agentAudit: ReturnType<typeof addAuditCard> | null = null;
let pendingChatId: string | null = null;
let pendingChatText = '';
let pendingLoginSubmit = false;
let pendingContinuation: { chatId: string; text: string } | null = null;
// The ORIGINAL instruction ("sign in using my saved details, then go to the catalog and
// download...") when it was intercepted because USERNAME_1/PASSWORD_1 weren't saved yet.
// Auto-resumed the moment both are filled -- the user should never have to retype it
// themselves, and the resumed instruction is the FULL original text, not just "log in".
let pendingLoginResume: { text: string; targetTabId?: number; windowId?: number } | null = null;
let pendingLoginTargetTabId: number | undefined;
let pendingLoginWindowId: number | undefined;
let pendingLoginPageUrl = '';
let currentAgentMode: 'confirm' | 'plan-approve' | 'bypass' = 'confirm';

function setAgentModeUi(mode: string) {
  currentAgentMode = mode === 'plan-approve' || mode === 'bypass' ? mode : 'confirm';
  agentModeSelect.value = currentAgentMode;
  agentModePill.dataset.mode = currentAgentMode;
  agentModePill.textContent = currentAgentMode === 'confirm' ? 'Confirm'
    : currentAgentMode === 'plan-approve' ? 'Plan-approve' : 'Bypass';
}

agentModeSelect.addEventListener('change', () => {
  const wanted = agentModeSelect.value;
  if (wanted === 'bypass') {
    // Switching TO bypass always shows the one-time explicit dialog first -- never a silent
    // toggle. Revert the select immediately; AGENT_MODE_SET (and the UI update) only happens
    // if the user explicitly confirms in the dialog.
    agentModeSelect.value = currentAgentMode;
    bypassDialog.showModal();
  } else {
    send({ type: 'AGENT_MODE_SET', mode: wanted });
  }
});
bypassConfirmBtn.addEventListener('click', () => {
  bypassDialog.close();
  send({ type: 'AGENT_MODE_SET', mode: 'bypass' });
});
bypassCancelBtn.addEventListener('click', () => { bypassDialog.close(); });

/** Shows the per-step confirmation dialog with full context (destination URL / click target /
 *  action type), and resolves true/false with the user's choice. Used for BOTH Confirm mode
 *  (every step) and any step a mode still requires asking about (agent-mode.ts's
 *  requiresPromptInMode) -- one dialog, one code path, so Confirm/Plan-approve/Bypass can never
 *  show visibly different confirmation UX for the same kind of gate. */
function promptStepConfirm(step: { type: string; ref: string; url: string | null; rationale: string },
                           reasons: Array<{ check: string; reason: string }>): Promise<boolean> {
  return new Promise(resolve => {
    stepConfirmTitle.textContent = `Confirm ${step.type}${step.type === 'navigate' ? ` to ${step.url}` : ''}`;
    stepConfirmDetail.textContent = reasons.map(r => `[${r.check}] ${r.reason}`).join('\n') || step.rationale;
    const onApprove = () => { cleanup(); resolve(true); };
    const onDeny = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      stepConfirmApprove.removeEventListener('click', onApprove);
      stepConfirmDeny.removeEventListener('click', onDeny);
      stepConfirmDialog.close();
    };
    stepConfirmApprove.addEventListener('click', onApprove);
    stepConfirmDeny.addEventListener('click', onDeny);
    stepConfirmDialog.showModal();
  });
}

/** Plan-approve's ONE up-front confirmation for the whole plan (rendered completely before
 *  anything executes). Individual steps may still separately prompt afterward if the
 *  validator raises a gate the up-front render didn't cover on its own (see agent-actions.ts). */
function promptPlanApprove(steps: Array<{ type: string; ref: string; url: string | null; rationale: string }>): Promise<boolean> {
  return new Promise(resolve => {
    planApproveDetail.textContent = steps
      .map((s, i) => `${i + 1}. ${s.type.toUpperCase()}${s.type === 'navigate' ? ` -> ${s.url}` : ` (${short(s.ref)})`} — ${s.rationale}`)
      .join('\n');
    const onApprove = () => { cleanup(); resolve(true); };
    const onDeny = () => { cleanup(); resolve(false); };
    const cleanup = () => {
      planApproveApprove.removeEventListener('click', onApprove);
      planApproveDeny.removeEventListener('click', onDeny);
      planApproveDialog.close();
    };
    planApproveApprove.addEventListener('click', onApprove);
    planApproveDeny.addEventListener('click', onDeny);
    planApproveDialog.showModal();
  });
}

function connect() {
  port = chrome.runtime.connect({ name: 'privacy-sidepanel' });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => { closeBrowserConfirmation(); busy = false; setBusy(false); });
  // A just-opened port is never stale -- these two go straight through, not via send(), so
  // reconnectAndSend()'s own reconnect attempt can never recurse back into this function.
  port.postMessage({ type: 'AGENT_MODE_GET' }); // fetch the session's current mode (defaults to confirm each new session)
  port.postMessage({ type: 'CHAT_HISTORY_GET' }); // resync with whatever the standalone window may have already added
}

/** MV3 service workers go idle after ~30s and the long-lived port this panel opened at load
 *  goes with them -- port.postMessage() on a dead port THROWS synchronously (a real bug this
 *  surfaced: "Attempting to use a disconnected port object", corrupting whatever send it hit
 *  and leaving that turn stuck forever since no response was ever going to arrive). Every OTHER
 *  send in this file goes through here instead of a raw port.postMessage(): on a dead port,
 *  reconnect (wakes the service worker back up) and retry ONCE before giving up loudly. */
function send(message: unknown): void {
  try {
    port.postMessage(message);
  } catch {
    connect();
    try {
      port.postMessage(message);
    } catch {
      addMsg('error', 'Lost connection to the extension. Try again.');
    }
  }
}
function setBusy(on: boolean) {
  busy = on;
  sendBtn.disabled = on;
  stopBtn.hidden = !on;
  input.disabled = on;
}

let browserConfirmation: HTMLDialogElement | null = null;
let browserProgress: HTMLElement | null = null;
function closeBrowserConfirmation() {
  browserConfirmation?.close(); browserConfirmation?.remove(); browserConfirmation = null;
}
function showBrowserConfirmation(m: any) {
  closeBrowserConfirmation();
  const dialog = document.createElement('dialog');
  browserConfirmation = dialog;
  const title = document.createElement('h3'); title.textContent = 'Approve browser action';
  const description = document.createElement('p'); description.textContent = m.description;
  const allow = document.createElement('button'); allow.textContent = 'Allow action';
  const deny = document.createElement('button'); deny.textContent = 'Cancel action';
  const answer = (approved: boolean) => {
    send({ type: 'BROWSER_CONFIRM_RESPONSE', confirmId: m.confirmId, approved });
    closeBrowserConfirmation();
  };
  allow.addEventListener('click', () => answer(true));
  deny.addEventListener('click', () => answer(false));
  dialog.addEventListener('cancel', e => { e.preventDefault(); answer(false); });
  dialog.append(title, description, allow, deny); document.body.append(dialog); dialog.showModal();
}
stopBtn.addEventListener('click', () => {
  send({ type: 'BROWSER_CANCEL' });
  send({ type: 'AUTOFILL_CANCEL' });
  closeBrowserConfirmation();
});

function onMessage(m: any) {
  switch (m?.type) {
    case 'AUTOFILL_CONTINUATION_READY':
      pendingContinuation = { chatId: String(m.chatId), text: String(m.text || '') };
      break;
    case 'BROWSER_PROGRESS':
      if (m.chatId !== pendingChatId) return;
      if (!browserProgress?.isConnected) browserProgress = addMsg('system', '');
      browserProgress.textContent = m.text;
      break;
    case 'BROWSER_CONFIRM_REQUEST':
      if (m.chatId === pendingChatId) showBrowserConfirmation(m);
      break;
    case 'BROWSER_CONFIRM_CLOSED':
      closeBrowserConfirmation();
      break;
    case 'AUTOMATED_INTENT':
      if (m.chatId !== pendingChatId) return;
      if (m.intent === 'inspect' || m.intent === 'act') {
        activeAudit = addAuditCard(m.intent === 'inspect' ? 'Local page inspection' : 'Protected browser action');
        addMsg('system', m.intent === 'inspect'
          ? 'Inspecting the active tab locally. Page values and embedded images stay out of model context.'
          : 'Scanning the active tab locally before planning any browser change.');
        draftProof = { startedAt: performance.now(), pageTitle: '', pageUrl: '', redactionCount: 0, faceCount: 0,
          ocrEngine: null, analyzerMs: 0, ocrLines: [], fieldBoxes: [],
          originalScreenshot: null, redactedScreenshot: null, disclosureReasoning: [], instructionSent: false };
      }
      break;
    case 'SIDEPANEL_CHAT_RESULT': {
      if (m.chatId !== pendingChatId) return;
      closeBrowserConfirmation();
      browserProgress?.remove(); browserProgress = null;
      pendingChatId = null;
      setBusy(false);
      // Successful turns return the server-owned conversation. Failed turns are not committed.
      if (Array.isArray(m.history)) renderHistory(m.history);
      if (m.ok && typeof m.reply === 'string') {
        // renderHistory() already rendered this reply as part of the resynced thread.
      } else {
        input.value = pendingChatText;
        // Distinct messages per background.ts's plainChat() `reason` -- do not collapse
        // "the backend process isn't running" and "the backend is up but Qwen isn't
        // responding" into the same "Qwen is unavailable" text; they need different fixes.
        addMsg('error', m.reason === 'backend-unreachable'
          ? "Can't reach the local server — is it running?"
          : m.reason === 'origin-rejected'
            ? 'Extension access rejected. Reload the rebuilt extension and restart the local server.'
            : m.reason === 'model-unavailable'
              ? 'Local Qwen is unavailable or busy. Try again shortly.'
              : typeof m.error === 'string' ? m.error : 'Local Qwen is unavailable or busy. Try again shortly.');
      }
      break;
    }
    case 'CHAT_HISTORY_RESULT': {
      const history = (m.history ?? []) as Turn[];
      if (!busy && JSON.stringify(history) !== sharedSignature) renderHistory(history);
      // else: leave the initial welcome message (added at load, before this reply lands) in
      // place -- an empty shared thread means nothing to resync FROM, not "clear the greeting".
      break;
    }
    case 'CHAT_HISTORY_ERROR': {
      addMsg('error', 'Cannot sync with the local server. Check that it is running.');
      break;
    }
    case 'AUTOFILL_CAPTURE': {
      // Local vision gate. The /plan-context path sends NO screenshot -- this is a liveness
      // check on the local perception stack, not a "screenshot is safe to send" check (there
      // is no screenshot on the wire either way). A missing capture (best-effort upstream)
      // still lets vision pass via a text-only analyzer probe.
      const capturedAt = performance.now();
      const shot = typeof m.screenshot === 'string' ? m.screenshot : null;
      if (pendingLoginSubmit && typeof m.pageUrl === 'string') pendingLoginPageUrl = m.pageUrl;
      void inspectCapture(shot).then(async scene => {
        send({ type: 'AUTOFILL_VISION', taskId: m.taskId, ok: scene != null });
        if (!draftProof) return;
        draftProof.pageTitle = typeof m.pageTitle === 'string' ? m.pageTitle : '';
        draftProof.pageUrl = typeof m.pageUrl === 'string' ? m.pageUrl : '';
        draftProof.originalScreenshot = shot;
        draftProof.ocrEngine = scene?.ocrEngine ?? null;
        draftProof.faceCount = scene?.faces.length ?? 0;
        draftProof.redactionCount = scene?.redactions.length ?? 0;
        draftProof.ocrLines = scene?.lines ?? [];
        draftProof.analyzerMs = Math.round(performance.now() - capturedAt);
        if (shot && scene?.redactions.length) {
          draftProof.redactedScreenshot = await redactImage(shot,
            scene.redactions.map(([x, y, width, height]) => ({ x, y, width, height }))).catch(() => null);
        } else {
          draftProof.redactedScreenshot = shot; // nothing flagged -- the analyzer's own verdict, not a guess
        }
      });
      break;
    }
    case 'AUTOFILL_INSTRUCTION_SCAN': {
      if (m.verdict === 'has-sensitive') {
        addMsg('system', 'Your message looked like it contained a value (email / number). It was NOT sent to the model — only the sanitized field summary was.');
      }
      break;
    }
    case 'AUTOFILL_SCHEMA_A': {
      activeAudit?.setSchemaA(m.context, m.reasoning ?? [], !!m.instruction);
      if (draftProof) {
        draftProof.schemaAContext = m.context ?? null;
        draftProof.disclosureReasoning = (m.reasoning ?? []) as AuditReason[];
        draftProof.instructionSent = !!m.instruction;
        draftProof.fieldBoxes = (m.fieldBoxes ?? []) as FieldBox[];
      }
      break;
    }
    case 'AUTOFILL_PAYLOAD': {
      // deterministic-mode protocol-3 payload -- the side panel only drives the vlm
      // /plan-context path, but if the backend is deterministic show it plainly.
      activeAudit?.setPlan([]);
      break;
    }
    case 'AUTOFILL_PLAN_B': {
      activeAudit?.setPlan(m.actions ?? []);
      break;
    }
    case 'AUTOFILL_REFUSALS': {
      pendingRefusals = (m.refusals ?? []) as Refusal[];
      break;
    }
    case 'AUTOFILL_RESULT': {
      setBusy(false);
      pendingChatId = null;
      if (m.reason === 'inspected') {
        activeAudit?.setVerdict(0, 0, []);
        addMsg('assistant', typeof m.detail === 'string' ? m.detail : 'The page inspection completed locally.');
      } else if (m.reason === 'success') {
        activeAudit?.setVerdict(m.filled ?? 0, m.planned ?? 0, pendingRefusals);
        // `detail` here (when present) is the "Skipped (no saved value): X, Y." note -- the
        // kinds this SAME scan found with no stored value, named specifically rather than
        // silently dropped. Never a value itself, just kind labels.
        const skipped = typeof m.detail === 'string' && m.detail ? ` ${m.detail}` : '';
        addMsg('assistant', ((m.filled ?? 0) > 0
          ? `Filled ${m.filled} field(s) on the page. See the card above for what the validator approved.`
          : `Nothing was filled — the validator refused every proposed action. See the card above for why.`) + skipped);
        // navigate -> fill -> click -> submit demo path (Part A/B): after a successful fill,
        // if the user opted into agent actions, follow up with a click+submit step against the
        // SAME page. This is a deterministic, code-defined continuation -- not planner-driven --
        // proving the validator/mode/audit mechanism end to end without requiring the Qwen
        // planner to understand click/submit yet (that is a separate, larger scope addition).
        const credentialsFilled = Array.isArray(m.filledValueRefs) &&
          ['USERNAME_1', 'PASSWORD_1'].every(ref => m.filledValueRefs.includes(ref));
        const wasLogin = pendingLoginSubmit;
        const submitLogin = pendingLoginSubmit && credentialsFilled;
        pendingLoginSubmit = false;
        if (submitLogin || (!wasLogin && agentActionsCheckbox.checked && (m.filled ?? 0) > 0))
          void runSubmitDemoStep();
        else if ((m.filled ?? 0) > 0 && !credentialsFilled)
          addMsg('system', 'The login form was only partly filled. Nothing was submitted.');
      } else if (m.reason === 'no-fields') {
        activeAudit?.fail('No actionable fields exist on this page.');
        addMsg('error', 'No actionable fields exist on this page.');
      } else if (m.reason === 'clickable-only' && typeof m.detail === 'string' && m.detail) {
        // Not a failure to read the page -- a real report: no fillable FORM field, but real
        // clickable targets (nav-bar links/buttons) exist. A follow-up like "click Login"
        // routes through the browser-agent chat path, which already executes clicks.
        activeAudit?.fail(m.detail);
        addMsg('assistant', m.detail);
      } else if (m.reason === 'nothing-to-fill' && typeof m.detail === 'string' && m.detail) {
        // A well-formed, complete sentence built from the ACTUAL scanned page's field kinds
        // (e.g. "No saved values match this page's fields: Username, Password.") -- shown
        // directly rather than wrapped in the generic "Could not act on the page:" framing,
        // since this isn't a scan/read failure, just a report of what's missing.
        activeAudit?.fail(m.detail);
        const username = detailInputs.find(el => el.dataset.ref === 'USERNAME_1');
        const password = detailInputs.find(el => el.dataset.ref === 'PASSWORD_1');
        // `pendingLoginSubmit` alone only covers instructions the client recognised as
        // login-shaped BEFORE the page was ever scanned. A plain "browse and download X" can
        // still land on a real login wall mid-task -- the scan result itself (this exact
        // detail text, built from the ACTUAL page's field kinds) is the structural proof that
        // this is a login form, regardless of how the user originally phrased the request.
        const reachedLoginForm = pendingLoginSubmit || /\bPassword\b/.test(m.detail);
        if (reachedLoginForm && (!username?.value.trim() || !password?.value.trim())) {
          pendingLoginResume = { text: pendingChatText,
            targetTabId: pendingLoginTargetTabId, windowId: pendingLoginWindowId };
          document.querySelector<HTMLDetailsElement>('.sp-details')!.open = true;
          addMsg('system', 'The extension scanned a login form. Add the missing username and password in Your details; I’ll resume automatically. Qwen receives only USERNAME_1 and PASSWORD_1 handles.');
          (!username?.value.trim() ? username : password)?.focus();
        } else addMsg('error', m.detail);
      } else if (m.reason === 'observation-failed') {
        const detail = typeof m.detail === 'string' && m.detail ? ` ${m.detail.slice(0, 200)}` : '';
        activeAudit?.fail(`The page could not be scanned.${detail}`);
        addMsg('error', `The page could not be scanned.${detail}`);
      } else {
        activeAudit?.fail(reasonText(m.reason));
        // `detail`, when present, is the real underlying error (from the content script or
        // chrome.scripting) -- diagnostic only, never a value -- appended so a failure that
        // collapses to a generic reason code is still debuggable from the chat transcript.
        const detail = typeof m.detail === 'string' && m.detail ? ` (${m.detail.slice(0, 200)})` : '';
        addMsg('error', `Could not act on the page: ${reasonText(m.reason)}.${detail}`);
      }
      if (m.reason !== 'success') pendingLoginSubmit = false;
      pendingRefusals = [];
      activeAudit = null;
      if (draftProof) {
        draftProof.finishedAt = performance.now();
        draftProof.filled = m.filled ?? 0;
        draftProof.planned = m.planned ?? 0;
        lastPrivacyProof = draftProof as PrivacyProof;
        draftProof = null;
      }
      break;
    }
    case 'AGENT_MODE_RESULT': {
      setAgentModeUi(m.mode ?? 'confirm');
      break;
    }
    case 'AGENT_CONFIRM_REQUEST': {
      void promptStepConfirm(m.step, m.reasons ?? []).then(approved => {
        send({ type: 'AGENT_CONFIRM_RESPONSE', confirmId: m.confirmId, approved });
      });
      break;
    }
    case 'AGENT_PLAN_RESULT': {
      setBusy(false);
      if (m.error) {
        agentAudit?.fail(m.error);
        addMsg('error', `Agent plan could not run: ${m.error}.`);
      } else {
        for (const r of (m.results ?? [])) agentAudit?.addStep(r);
        const executed = (m.results ?? []).filter((r: { executed: boolean }) => r.executed).length;
        addMsg('assistant', `Agent plan finished: ${executed} of ${(m.results ?? []).length} step(s) executed. See the audit card above.`);
        if (pendingContinuation && executed === (m.results ?? []).length && executed > 0) {
          const next = pendingContinuation;
          pendingContinuation = null;
          pendingChatId = crypto.randomUUID();
          pendingChatText = next.text;
          setBusy(true);
          void resumeAfterLoginNavigation(next.text, pendingChatId);
        } else if (executed !== (m.results ?? []).length) {
          pendingContinuation = null;
        }
      }
      agentAudit = null;
      break;
    }
    case 'AGENT_CLICKABLES_RESULT': {
      pendingClickablesResolve?.(m);
      pendingClickablesResolve = null;
      break;
    }
  }
}
let pendingRefusals: Refusal[] = [];
let pendingClickablesResolve: ((m: any) => void) | null = null;

async function resumeAfterLoginNavigation(text: string, chatId: string) {
  const tabId = pendingLoginTargetTabId;
  let landed = false;
  if (tabId !== undefined) {
    // A real SSO login is a multi-hop redirect chain (the submitted form's own POST -> an IDP
    // token exchange -> the final landing page), and the browser reports 'complete' after EACH
    // hop, not just the last one. Accepting the FIRST url change here fired the continuation
    // mid-chain -- its own fresh observe then started from an unfamiliar intermediate page and
    // re-did the navigation/login the credential pipeline had already just finished. Require
    // the URL to hold steady (unchanged, still 'complete') across a short settle window before
    // treating the redirect chain as actually done.
    const SETTLE_POLLS = 4;
    let settled = 0;
    let lastUrl: string | undefined;
    for (let attempt = 0; attempt < 80; attempt++) {
      if (pendingChatId !== chatId) return;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const past = tab?.url && tab.url !== pendingLoginPageUrl && tab.status === 'complete';
      if (past && tab!.url === lastUrl) {
        settled++;
        if (settled >= SETTLE_POLLS) { landed = true; break; }
      } else {
        settled = past ? 1 : 0;
        lastUrl = past ? tab!.url : undefined;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
  if (!landed) {
    setBusy(false);
    addMsg('error', 'Login was submitted, but the destination page did not finish loading. The remaining browser task was stopped.');
    return;
  }
  // This remains a browser instruction, bound to the signed-in tab after the SSO redirect.
  send({ type: 'AUTOMATED_TURN', chatId, text,
    targetTabId: tabId, windowId: pendingLoginWindowId,
    tabScope: { kind: 'user-active' } });
}

/** Deterministic click+submit demo continuation, run after a successful fill when the user
 *  has opted into "Allow navigate / click / submit". Discovers the page's clickable targets,
 *  picks the first submit-shaped one, and runs it through runAgentPlan -- Plan-approve mode
 *  gets its one up-front approval here (the "plan" for this demo path is just this one step);
 *  Confirm/Bypass are handled entirely by AGENT_CONFIRM_REQUEST/the mode's own policy. */
async function runSubmitDemoStep() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => [undefined]);
  const windowId = tab?.windowId;
  pendingClickablesResolve = null;
  const discovery = await new Promise<any>(resolve => {
    pendingClickablesResolve = resolve;
    send({ type: 'AGENT_DISCOVER_CLICKABLES', windowId });
  });
  if (discovery?.error) {
    addMsg('error', `Could not find a submit target on the page: ${discovery.error}.`);
    return;
  }
  const submitTarget = (discovery?.clickables ?? []).find((c: { isSubmit: boolean }) => c.isSubmit);
  if (!submitTarget) {
    addMsg('system', 'No submit button found on this page — skipping the submit step of the demo.');
    return;
  }
  const steps = [{ type: 'submit', ref: submitTarget.target, url: null, valueRef: null, rationale: 'submit the form just filled' }];

  if (currentAgentMode === 'plan-approve') {
    const approved = await promptPlanApprove(steps);
    if (!approved) { addMsg('system', 'Plan denied — nothing submitted.'); return; }
  }

  setBusy(true);
  agentAudit = addAuditCard('Agent action — submit (navigate/click/submit demo continuation)');
  send({
    type: 'AGENT_PLAN_RUN', windowId,
    scanId: discovery.scanId, observationId: discovery.observationId, steps,
  });
}

function reasonText(r: string): string {
  return ({
    'no-fields': 'this page has no fillable contact fields',
    'clickable-only': 'this page has no fillable form fields, but has clickable links/buttons',
    'nothing-to-fill': 'none of your stored details match a field here',
    'planner-rejected': 'the local planner returned an unusable or malformed plan',
    'vision-failed': 'the local vision / sanitization step did not pass',
    'stale': 'the page changed (or a different tab became active) before the plan could be applied',
    'navigated': 'the page navigated away',
    'wrong-tab': 'the active tab is not a normal web page',
    'permission-needed': 'the extension could not access the active tab',
    'file-access': 'enable “Allow access to file URLs” for this extension to use it on local files',
    'observation-failed': 'the page could not be read',
    'origin-changed': 'the page navigated to a different site (e.g. a login redirect) while scanning — try again once it has finished loading',
    'capture-failed': 'screen capture failed — wait a moment and retry',
    'timeout': 'the request timed out',
    'cancelled': 'cancelled',
  } as Record<string, string>)[r] ?? r;
}

// ---- send -------------------------------------------------------------------------------
function updateModeChip() {
  const page = actOnPage.checked;
  modeChip.dataset.mode = page ? 'page' : 'general';
  modeChip.textContent = page ? 'page mode · acts on the current tab' : 'browser agent · local Qwen';
  input.placeholder = page
    ? 'e.g. “fill my shipping address” — acts on whatever tab is active when you press Send'
    : 'Ask Qwen, or tick “Act on the current tab”…';
}
actOnPage.addEventListener('change', () => { updateModeChip(); void refreshTabHint(); });

async function refreshTabHint() {
  if (!actOnPage.checked) { tabHint.textContent = ''; return; }
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tabHint.textContent = tab?.url ? `→ ${new URL(tab.url).host}` : '';
  } catch { tabHint.textContent = ''; }
}

const IDENTITY_QUESTION = /\b(what|which)('?s| is| are)?\s+(this\s+)?(site|page|url|domain|website)\b|\bwhere\s+am\s+i\b|\bwhat\s+site\s+is\s+this\b/i;
const DIRECT_LOGIN_INSTRUCTION = /^\s*(?:first\s+)?(?:(?:please|can you|could you|can u)\s+)?(?:log\s*in|login|sign\s*in)(?:\s+(?:to|with)\b.*)?[.!]?\s*$/i;
const DIRECT_LOGIN_CONTINUATION = /^\s*(?:first\s+)?(?:(?:please|can you|could you|can u)\s+)?(?:log\s*in|login|sign\s*in)\b.*\b(?:then|after\s+that)\b/i;
const COMPOUND_LOGIN_INSTRUCTION = /\b(?:open|visit|go\s+to|navigate\s+to|browse\s+to|launch)\b.+\b(?:and|then)\s+(?:log\s*in|login|sign\s*in)\b/i;

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const text = input.value.trim();
  if (!text) return;

  const loginInstruction = DIRECT_LOGIN_INSTRUCTION.test(text) || DIRECT_LOGIN_CONTINUATION.test(text) || COMPOUND_LOGIN_INSTRUCTION.test(text);
  pendingLoginResume = null;

  if (PRIVACY_PROOF_COMMAND.test(text)) {
    input.value = '';
    autosize();
    void openPrivacyReport();
    return;
  }

  input.value = '';
  autosize();

  if (IDENTITY_QUESTION.test(text)) {
    setBusy(true); addMsg('user', text);
    let answer = "I can't tell — no page is active in this window.";
    try {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (tab?.url) { const url = new URL(tab.url); answer = `You're on ${url.host}${tab.title ? ` — "${tab.title}"` : ''}.`; }
    } catch { /* keep fallback */ }
    addMsg('assistant', answer); setBusy(false); return;
  }

  setBusy(true);
  addMsg('user', text);

  pendingChatId = crypto.randomUUID();
  pendingChatText = text;
  pendingLoginSubmit = loginInstruction;
  pendingLoginPageUrl = '';

  // ACT ON THE CURRENT TAB. Resolve the ACTIVE TAB *NOW* (send-time) and pin its id -- the
  // user may switch tabs during the ~5s cycle; the run stays bound to this one, and the
  // validator's reference-integrity check refuses a plan applied to any other DOM.
  let windowId: number | undefined;
  let targetTabId: number | undefined;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    targetTabId = tab?.id;
    windowId = tab?.windowId;
  } catch { /* fall through -- background resolves the tab too */ }
  pendingLoginTargetTabId = targetTabId;
  pendingLoginWindowId = windowId;
  // No local "you have no saved values" pre-check here anymore -- an empty (or partial)
  // "Your details" panel still triggers a real scan, so the background can report SPECIFICALLY
  // which field kinds on THIS page have no saved value (see autofill-run.ts), instead of a
  // blanket refusal before the page was ever read.
  const entries = detailInputs
    .map(el => [el.dataset.ref!, el.value.trim()] as [string, string])
    .filter(([, v]) => v !== '');

  pendingRefusals = [];
  send({
    type: 'AUTOMATED_TURN', chatId: pendingChatId, windowId, entries, text,
    targetTabId,
    tabScope: { kind: 'user-active' },
  });
});

// ---- misc UI --------------------------------------------------------------------------
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(130, input.scrollHeight) + 'px';
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
});
newBtn.addEventListener('click', () => {
  send({ type: 'BROWSER_CANCEL' });
  closeBrowserConfirmation();
  pendingLoginResume = null;
  pendingLoginSubmit = false;
  convo = [];
  thread.replaceChildren();
  addMsg('system', 'New conversation.');
  // Clears the SHARED thread -- the standalone window (if open) also starts fresh next time
  // it loads/resyncs, same as this panel does now. Not just a local reset.
  send({ type: 'CHAT_HISTORY_CLEAR' });
});

connect();
void loadProfile();
updateModeChip();
void refreshTabHint();
addMsg('system', 'Ask Qwen or give a browser command: open a site, read a page, search, or fill a form.');
(window as unknown as { __spReady?: boolean }).__spReady = true;

setInterval(() => { if (!busy && !document.hidden) send({ type: "CHAT_HISTORY_GET" }); }, 1500);

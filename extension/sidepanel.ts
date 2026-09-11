/**
 * Aegis chat side panel (chrome.sidePanel).
 *
 * Two modes on the SAME thread:
 *   - GENERAL CHAT (default): the typed message goes to local Qwen with NO page access, via
 *     the background's SIDEPANEL_CHAT -> /api/chat. Exactly today's standalone-chat behaviour.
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
import { analyzeScene } from './analyzer-io';

const modeChip = document.querySelector<HTMLElement>('#sp-mode')!;
const thread = document.querySelector<HTMLElement>('#sp-thread')!;
const form = document.querySelector<HTMLFormElement>('#sp-form')!;
const input = document.querySelector<HTMLTextAreaElement>('#sp-input')!;
const sendBtn = document.querySelector<HTMLButtonElement>('#sp-send')!;
const actOnPage = document.querySelector<HTMLInputElement>('#sp-act-on-page')!;
const tabHint = document.querySelector<HTMLElement>('#sp-tab-hint')!;
const newBtn = document.querySelector<HTMLButtonElement>('#sp-new')!;
const detailInputs = [...document.querySelectorAll<HTMLInputElement>('#sp-details-grid input[data-ref]')];

const STORE_KEY = 'aegis.sidepanel.profile';

// ---- stored contact profile (device-local) --------------------------------------------
async function loadProfile() {
  try {
    const got = await chrome.storage.local.get(STORE_KEY);
    const p = (got?.[STORE_KEY] ?? {}) as Record<string, string>;
    for (const el of detailInputs) if (typeof p[el.dataset.ref!] === 'string') el.value = p[el.dataset.ref!];
  } catch { /* storage unavailable -- fields just start empty */ }
}
function saveProfile() {
  const p: Record<string, string> = {};
  for (const el of detailInputs) if (el.value.trim()) p[el.dataset.ref!] = el.value.trim();
  try { void chrome.storage.local.set({ [STORE_KEY]: p }); } catch { /* ignore */ }
}
for (const el of detailInputs) el.addEventListener('change', saveProfile);

// ---- conversation convo (this panel session only) -----------------------------------
type Turn = { role: 'user' | 'assistant'; content: string };
let convo: Turn[] = [];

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
function addAuditCard(): {
  setSchemaA: (context: unknown, reasoning: AuditReason[], instructionSent: boolean) => void;
  setPlan: (actions: PlanAction[]) => void;
  setVerdict: (filled: number, planned: number, refusals: Refusal[]) => void;
  fail: (why: string) => void;
} {
  const card = document.createElement('details');
  card.className = 'sp-audit';
  card.open = true;
  const summary = document.createElement('summary');
  summary.textContent = 'How this was handled — scan · sanitized payload · plan · validator';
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
async function inspectCapture(screenshotDataUrl: string | null): Promise<boolean> {
  try {
    // A liveness probe: any analyzer response (image or text-only) counts as vision passing.
    // The /plan-context path never sends this data anywhere else -- it exists only to confirm
    // the local perception stack is up before proceeding.
    const scene = screenshotDataUrl
      ? await analyzeScene(screenshotDataUrl, [], 1)
      : await analyzeScene(undefined, ['liveness probe'], 1);
    return scene != null;
  } catch {
    return false;
  }
}

type AuditReason = { ref: string; kind: string; sensitivity: string; disclosure?: string };
type PlanAction = { type: string; ref: string; value_ref: string | null };
type Refusal = { check: string; ref: string; reason: string };

// ---- port to background --------------------------------------------------------------
let port: chrome.runtime.Port;
let busy = false;
let activeAudit: ReturnType<typeof addAuditCard> | null = null;
let pendingChatId: string | null = null;

function connect() {
  port = chrome.runtime.connect({ name: 'privacy-sidepanel' });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => { busy = false; setBusy(false); });
}
function setBusy(on: boolean) {
  busy = on;
  sendBtn.disabled = on;
  input.disabled = on;
}

function onMessage(m: any) {
  switch (m?.type) {
    case 'SIDEPANEL_CHAT_RESULT': {
      if (m.chatId !== pendingChatId) return;
      pendingChatId = null;
      setBusy(false);
      if (m.ok && typeof m.reply === 'string') {
        convo.push({ role: 'assistant', content: m.reply });
        addMsg('assistant', m.reply);
      } else {
        addMsg('error', 'Local Qwen is unavailable or busy. Try again shortly.');
      }
      break;
    }
    case 'AUTOFILL_CAPTURE': {
      // Local vision gate. The /plan-context path sends NO screenshot -- this is a liveness
      // check on the local perception stack, not a "screenshot is safe to send" check (there
      // is no screenshot on the wire either way). A missing capture (best-effort upstream)
      // still lets vision pass via a text-only analyzer probe.
      void inspectCapture(m.screenshot).then(ok => {
        port.postMessage({ type: 'AUTOFILL_VISION', taskId: m.taskId, ok });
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
      if (m.reason === 'success') {
        activeAudit?.setVerdict(m.filled ?? 0, m.planned ?? 0, pendingRefusals);
        addMsg('assistant', (m.filled ?? 0) > 0
          ? `Filled ${m.filled} field(s) on the page. See the card above for what the validator approved.`
          : `Nothing was filled — the validator refused every proposed action. See the card above for why.`);
      } else {
        activeAudit?.fail(reasonText(m.reason));
        addMsg('error', `Could not act on the page: ${reasonText(m.reason)}.`);
      }
      pendingRefusals = [];
      activeAudit = null;
      break;
    }
  }
}
let pendingRefusals: Refusal[] = [];

function reasonText(r: string): string {
  return ({
    'no-fields': 'this page has no fillable contact fields',
    'nothing-to-fill': 'none of your stored details match a field here',
    'planner-rejected': 'the local planner returned an unusable or malformed plan',
    'vision-failed': 'the local vision / sanitization step did not pass',
    'stale': 'the page changed (or a different tab became active) before the plan could be applied',
    'navigated': 'the page navigated away',
    'wrong-tab': 'the active tab is not a normal web page',
    'permission-needed': 'the extension could not access the active tab',
    'file-access': 'enable “Allow access to file URLs” for this extension to use it on local files',
    'observation-failed': 'the page could not be read',
    'capture-failed': 'screen capture failed — wait a moment and retry',
    'timeout': 'the request timed out',
    'cancelled': 'cancelled',
  } as Record<string, string>)[r] ?? r;
}

// ---- send -------------------------------------------------------------------------------
function updateModeChip() {
  const page = actOnPage.checked;
  modeChip.dataset.mode = page ? 'page' : 'general';
  modeChip.textContent = page ? 'page mode · acts on the current tab' : 'general chat · no page access';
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

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const text = input.value.trim();
  if (!text) return;

  input.value = '';
  autosize();
  convo.push({ role: 'user', content: text });
  addMsg('user', text);
  setBusy(true);

  if (!actOnPage.checked) {
    // GENERAL CHAT -- no page access.
    pendingChatId = crypto.randomUUID();
    port.postMessage({ type: 'SIDEPANEL_CHAT', chatId: pendingChatId, messages: convo.slice(-12) });
    return;
  }

  // ACT ON THE CURRENT TAB. Resolve the ACTIVE TAB *NOW* (send-time) and pin its id -- the
  // user may switch tabs during the ~5s cycle; the run stays bound to this one, and the
  // validator's reference-integrity check refuses a plan applied to any other DOM.
  let windowId: number | undefined;
  let targetTabId: number | undefined;
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    targetTabId = tab?.id;
    windowId = tab?.windowId;
    if (tab?.url) addMsg('system', `Scanning ${new URL(tab.url).host} (the tab active right now) locally…`);
  } catch { /* fall through -- background resolves the tab too */ }
  if (targetTabId === undefined) {
    setBusy(false);
    addMsg('error', 'No active web page to act on. Open a page in a tab and try again.');
    return;
  }

  const entries = detailInputs
    .map(el => [el.dataset.ref!, el.value.trim()] as [string, string])
    .filter(([, v]) => v !== '');
  if (!entries.length) {
    setBusy(false);
    addMsg('error', 'Add at least one value under “Your details” first — the planner only fills fields you have a value for.');
    return;
  }

  activeAudit = addAuditCard();
  pendingRefusals = [];
  port.postMessage({
    type: 'AUTOFILL_START', windowId, entries,
    instruction: text,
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
  convo = [];
  thread.replaceChildren();
  addMsg('system', 'New conversation.');
});

connect();
void loadProfile();
updateModeChip();
void refreshTabHint();
addMsg('system', 'Local chat with Qwen. Tick “Act on the current tab” to have it fill a form on the page you have open.');
(window as unknown as { __spReady?: boolean }).__spReady = true;

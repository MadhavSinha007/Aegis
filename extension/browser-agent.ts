import { ORIGIN } from './config';
import { observeBrowser, executeBrowserAction, needsBrowserConfirmation, describeBrowserAction,
  type BrowserAction, type BrowserSession } from './browser-tools';

type Run = {
  port: chrome.runtime.Port; chatId: string; controller: AbortController;
  confirm?: { id: string; resolve: (approved: boolean) => void };
};
export type BrowserRunOptions = {
  /** Invoked only after the current observation proves a visible login form exists. */
  onLoginForm?: (tabId: number) => Promise<void> | void;
  /** The tab the user selected when issuing the order, including from standalone chat. */
  targetTabId?: number;
};
let activeBrowserRun: Run | null = null;
/** Same purpose as autofill-run.ts's isAutofillBusy() -- lets extension/mcp-bridge.ts refuse
 *  an MCP-driven action while a chat-driven browser run already owns the tab. */
export function isBrowserChatBusy(): boolean { return activeBrowserRun !== null; }
// Mirrors server/browser_planner.py's direct_signin_order() -- an order actually ABOUT signing
// in, not just any instruction that happens to carry an onLoginForm handoff (which, since the
// navigate/act branches generalized that handoff to guard against an INVOLUNTARY SSO redirect,
// is now set for almost every instruction). Scopes the local "click the sole login_link"
// shortcut below to genuine login intents; a plain "open X" landing on a page that merely HAS a
// visible "Log in" nav link must not auto-click it -- confirmed live via a real regression
// where it opened an unapproved confirmation dialog no caller was expecting.
const DIRECT_SIGNIN_ORDER = /^\s*(?:(?:please|can you|could you|can u)\s+)?(?:log\s*in|login|sign\s*in)\b/i;

function post(run: Run, message: object) {
  try { run.port.postMessage({ ...message, chatId: run.chatId }); } catch { run.controller.abort(); }
}
export function answerBrowserConfirmation(port: chrome.runtime.Port, id: string, approved: boolean) {
  const run = activeBrowserRun;
  if (run?.port !== port || run.confirm?.id !== id) return;
  const pending = run.confirm;
  run.confirm = undefined;
  pending.resolve(approved === true);
}
export function cancelBrowserChat(port?: chrome.runtime.Port) {
  const run = activeBrowserRun;
  if (!run || (port && run.port !== port)) return;
  run.controller.abort();
  run.confirm?.resolve(false);
  run.confirm = undefined;
}
async function api(path: string, body: object, signal?: AbortSignal) {
  const response = await fetch(`${ORIGIN}/api/browser/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Aegis-Extension': chrome.runtime.id },
    body: JSON.stringify(body), signal: signal ?? AbortSignal.timeout(5000),
    redirect: 'error', credentials: 'omit', cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The local browser agent could not complete this request.');
  return result;
}
function confirm(run: Run, action: BrowserAction, session: BrowserSession): Promise<boolean> {
  return new Promise(resolve => {
    const id = crypto.randomUUID();
    run.confirm = { id, resolve };
    post(run, { type: 'BROWSER_CONFIRM_REQUEST', confirmId: id, description: describeBrowserAction(action, session) });
  });
}
/** One exclusive, bounded browser loop serves both chat surfaces. No model-generated code. */
export async function runBrowserChat(
  port: chrome.runtime.Port, chatId: string, text: string,
  fallback: () => Promise<void> | void,
  options: BrowserRunOptions = {},
): Promise<boolean> {
  const run: Run = { port, chatId, controller: new AbortController() };
  // excludeTabId exists to stop automation from hijacking the tab that HOSTS the automation UI
  // itself (the standalone chat page occupies a real tab) -- it must never also exclude the
  // tab we were just asked to act on. For the real side panel, "the tab the panel is attached
  // to" and options.targetTabId are typically the SAME tab (a side panel follows whichever tab
  // is active, it is not a tab itself), so excluding it unconditionally rejected exactly the
  // tab a compound "open X and log in" instruction had just navigated -- observing or acting
  // on it threw "Selected tab is unavailable or protected." right after the navigate succeeded.
  // Same fix as navigateThenFill's own excludeTabId, applied here too since this loop is what
  // that function hands off to for the login/fill half of the SAME compound instruction.
  const excludeTabId = port.sender?.tab?.id !== options.targetTabId ? port.sender?.tab?.id : undefined;
  if (activeBrowserRun) {
    post(run, { type: 'SIDEPANEL_CHAT_RESULT', ok: false, error: 'A browser task is already running. Stop it or wait for it to finish.' });
    return false;
  }
  activeBrowserRun = run;
  const deadline = setTimeout(() => cancelBrowserChat(port), 240000);
  let runId: string | undefined;
  let useChat = false;
  let loginHandoffTabId: number | undefined;
  let completedSuccessfully = false;
  const results: Array<{ action: BrowserAction; target: string; outcome: string }> = [];
  const session: BrowserSession = options.targetTabId !== undefined ? { tabId: options.targetTabId } : {};
  const targetFor = (action: BrowserAction) => {
    const observation = session.observation;
    if (action.ref) {
      const element = observation?.elements.find(item => item.ref === action.ref);
      return (element?.label || element?.tag || 'unavailable target').slice(0, 300);
    }
    if (action.url) return action.url.slice(0, 300);
    if (action.tabId !== undefined) {
      const tab = observation?.tabs.find(item => item.tabId === action.tabId);
      return (tab?.title || `tab ${action.tabId}`).slice(0, 300);
    }
    return (observation?.url || action.direction || action.kind).slice(0, 300);
  };
  // BUG FIX: this used to call describeBrowserAction(result.action, session) here, using the
  // CURRENT (by-then-advanced) session.observation to describe a PAST action -- observations
  // get a fresh ref generation on every observe, so an earlier action's ref almost never
  // matches the LATEST observation, and every historical line collapsed to "target:
  // unavailable target" even though the actual click/fill genuinely succeeded at the time
  // (`outcome` was captured correctly). `target` was already resolved correctly, at the
  // correct moment, when the result was recorded (targetFor(action), called before the
  // session moved on) -- reuse that instead of re-deriving it against stale state.
  const resultLines = () => results.map(result =>
    `${result.action.kind}${result.action.ref || result.action.url !== undefined || result.action.tabId !== undefined ? ` — target: ${result.target}` : ''}: ${result.outcome}`);
  try {
    if (!text.trim() || text.length > 4000) throw new Error('Enter a command under 4,000 characters.');
    const started = await api('start', { text }, run.controller.signal);
    runId = started.runId;
    let observation: unknown = {};
    let answer = '';
    for (let step = 0; step < 12; step++) {
      run.controller.signal.throwIfAborted();
      post(run, { type: 'BROWSER_PROGRESS', text: step ? 'Checking the next step…' : 'Understanding your request…' });
      const signInLinks = options.onLoginForm && DIRECT_SIGNIN_ORDER.test(text) &&
        session.observation?.pageRoles?.includes('login_form') !== true
        ? session.observation?.elements.filter(element => element.label === 'login_link') ?? [] : [];
      const clickedSignIn = results.some(result => result.action.kind === 'click' && result.target === 'login_link');
      // The public Chandrayaan page can show both Login/Signup and Browse and Download.
      // For an active sign-in task, the unique observed login control is the only
      // grounded next step. Do it locally so a slow/stale backend planner cannot send
      // the agent around the data menus or claim that navigation itself authenticated.
      const planned = signInLinks.length === 1 && !clickedSignIn
        ? { action: { kind: 'click' as const, ref: signInLinks[0].ref } }
        : await api('plan', { protocolVersion: 2, runId, observation, results }, run.controller.signal);
      const action: BrowserAction = planned.action;
      run.controller.signal.throwIfAborted();
      if (action.kind === 'chat') {
        if (results.length) throw new Error('The planner lost the browser task context. Completed steps are shown above.');
        useChat = true;
        break;
      }
      if (action.kind === 'done') {
        // Navigation/clicks never prove authentication on their own, so a genuinely
        // login-intent order (DIRECT_SIGNIN_ORDER) must actually reach a login form and
        // hand off to the credential pipeline -- it cannot claim "done" any other way. A
        // plain navigate/act order that merely carries onLoginForm as an involuntary-SSO-
        // redirect guard carries no such requirement: it completes normally unless it
        // actually DID land on a login form, in which case handing off is still correct
        // regardless of what the order literally said. Conflating the two made a plain
        // "download X" that finished cleanly (never touching a login form) get rejected
        // as an incomplete sign-in, confirmed live once a prior fix let such orders reach
        // their real 'done' step instead of silently looping past it.
        if (options.onLoginForm && session.tabId !== undefined && session.observation?.pageRoles?.includes('login_form')) {
          loginHandoffTabId = session.tabId;
          answer = 'Reached the login form. Continuing with your encrypted saved details.';
          break;
        }
        if (options.onLoginForm && DIRECT_SIGNIN_ORDER.test(text)) {
          throw new Error('Sign-in is not complete. The login form was not reached; no credentials were submitted.');
        }
        answer = action.answer || 'Finished checking the page.';
        break;
      }
      if (needsBrowserConfirmation(action)) {
        const approved = await confirm(run, action, session);
        run.controller.signal.throwIfAborted();
        if (!approved) { answer = 'Stopped: you declined the proposed action.'; break; }
      }
      run.controller.signal.throwIfAborted();
      post(run, { type: 'BROWSER_PROGRESS', text: describeBrowserAction(action, session) });
      if (action.kind === 'observe') {
        observation = await observeBrowser(session, excludeTabId);
        results.push({ action, target: targetFor(action), outcome: 'Read the current page and available browser tabs.' });
      } else {
        const description = describeBrowserAction(action, session);
        const target = targetFor(action);
        const outcome = await executeBrowserAction(action, session, excludeTabId, run.controller.signal);
        results.push({ action, target, outcome: outcome.slice(0, 1200) });
        post(run, { type: 'BROWSER_PROGRESS', text: outcome });
        run.controller.signal.throwIfAborted();
        // A click that navigates (an <a href>, a submit button) does not itself refresh
        // session.observation -- only an explicit 'observe' action does. The login-form
        // handoff below reads session.observation, so a login-tagged run must always get a
        // real re-scan here; otherwise a click straight off a login link is checked against
        // the PRE-click page and the handoff (or the next plan call) sees stale data.
        observation = options.onLoginForm ? await observeBrowser(session, excludeTabId) : session.observation ?? await observeBrowser(session, excludeTabId);
      }
      // Check the login-form handoff BEFORE completeAfterAction: a plain navigate can still
      // land on a login form via an involuntary SSO redirect, and that must hand off rather
      // than be reported as merely "opened." Only once that's ruled out does completeAfterAction
      // apply -- it must NOT be suppressed just because onLoginForm is set (that used to make
      // every login-tagged navigate loop one extra, unwanted step past its actual destination,
      // confirmed live: a plain "open PRADAN" kept running, hit the NEXT instruction's own
      // plan-call interception, and got misrouted into auto-clicking a login link that belonged
      // to a different, not-yet-sent chat turn).
      if (options.onLoginForm && session.tabId !== undefined && session.observation?.pageRoles?.includes('login_form')) {
        loginHandoffTabId = session.tabId;
        answer = 'Reached the login form. Continuing with your encrypted saved details.';
        break;
      }
      if (action.kind !== 'observe' && planned.completeAfterAction === true) {
        answer = 'Opened the requested page.';
        break;
      }
    }
    if (!useChat) {
      run.controller.signal.throwIfAborted();
      const reply = [answer || 'Stopped at the 12-step limit. Ask me to continue.',
        results.length ? '\nBrowser activity:\n' + resultLines().map(line => '• ' + line).join('\n') : ''].join('\n').slice(0, 4000);
      const finished = await api('finish', { runId, reply }, run.controller.signal);
      post(run, { type: 'SIDEPANEL_CHAT_RESULT', ok: true, ...finished });
      completedSuccessfully = true;
      runId = undefined;
    }
  } catch (error) {
    const message = run.controller.signal.aborted ? 'Browser task stopped. Actions already completed are not undone.'
      : error instanceof Error ? error.message : 'Browser action failed.';
    const summary = (message + (results.length ? '\nCompleted steps:\n' + resultLines().join('\n') : '')).slice(0, 4000);
    if (runId && results.length) {
      // Preserve partial work as shared context; cancellation/reset may already have
      // invalidated the lease, in which case do not resurrect the cleared conversation.
      const finished = await api('finish', { runId, reply: summary }).catch(() => null);
      if (finished) {
        post(run, { type: 'SIDEPANEL_CHAT_RESULT', ok: true, ...finished });
        runId = undefined;
        return false;
      }
    }
    post(run, { type: 'SIDEPANEL_CHAT_RESULT', ok: false,
      error: summary });
  } finally {
    clearTimeout(deadline);
    run.confirm?.resolve(false);
    post(run, { type: 'BROWSER_CONFIRM_CLOSED' });
    if (runId) await api('cancel', { runId }).catch(() => {});
    if (activeBrowserRun === run) activeBrowserRun = null;
  }
  if (loginHandoffTabId !== undefined) await options.onLoginForm?.(loginHandoffTabId);
  else if (useChat) await fallback();
  return completedSuccessfully || useChat;
}

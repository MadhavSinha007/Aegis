import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('../extension/browser-tools', () => ({
  observeBrowser: vi.fn(async () => ({ url: 'https://example.com', elements: [] })),
  executeBrowserAction: vi.fn(async () => 'Clicked Continue'),
  needsBrowserConfirmation: (a: any) => a.kind === 'click',
  describeBrowserAction: () => 'Click Continue on example.com',
}));
import { runBrowserChat, answerBrowserConfirmation, cancelBrowserChat } from '../extension/browser-agent';
import { executeBrowserAction, observeBrowser } from '../extension/browser-tools';
const calls: string[] = [];
let nextAction: any;
let completeAfterAction = false;
let observed: any;
beforeEach(() => {
  vi.clearAllMocks(); calls.length = 0; completeAfterAction = false;
  observed = { tabId: 2, url: 'https://example.com', elements: [], pageRoles: [] };
  vi.mocked(observeBrowser).mockImplementation(async (session: any) => {
    session.tabId = observed.tabId;
    session.observation = observed;
    return observed;
  });
  vi.stubGlobal('chrome', { runtime: { id: 'test-extension' } });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    const data = url.endsWith('/start') ? { runId: 'run' }
      : url.endsWith('/plan') ? { action: nextAction, completeAfterAction }
      : url.endsWith('/finish') ? { reply: 'Stopped', history: [], provider: 'qwen-local' } : {};
    return { ok: true, json: async () => data };
  }));
});

it('hands a structurally proven login form to the encrypted credential pipeline', async () => {
  nextAction = { kind: 'observe' };
  observed = { tabId: 7, url: '', elements: [], pageRoles: ['login_form'] };
  const handoff = vi.fn();
  await runBrowserChat({ sender: { tab: { id: 99 } }, postMessage: vi.fn() } as any,
    'chat', 'log in', vi.fn(), { onLoginForm: handoff });
  expect(handoff).toHaveBeenCalledWith(7);
  expect(executeBrowserAction).not.toHaveBeenCalled();
  expect(calls.filter(url => url.endsWith('/plan'))).toHaveLength(1);
});
it('RED TEAM (regression): does not exclude the very tab a compound instruction just navigated, when it is also the side panel\'s own tab', async () => {
  // navigateThenFill() hands off to runBrowserChat with options.targetTabId set to the tab it
  // just navigated -- for the real side panel that tab and port.sender.tab.id are typically the
  // SAME tab (a side panel is not a tab itself; it follows whichever tab is active). Excluding
  // it unconditionally here rejected the exact tab the navigate half had just succeeded on, so
  // the very next observe threw "Selected tab is unavailable or protected." right after a real
  // "open X and log in" compound instruction had visibly navigated there -- same bug class
  // navigateThenFill's own excludeTabId already guards against, missed on this second call site.
  nextAction = { kind: 'observe' };
  await runBrowserChat({ sender: { tab: { id: 42 } }, postMessage: vi.fn() } as any,
    'chat', 'log in', vi.fn(), { targetTabId: 42 });
  expect(vi.mocked(observeBrowser).mock.calls[0][1]).toBeUndefined();
});
it('still excludes the side panel\'s own tab when it is NOT the tab this run targets', async () => {
  nextAction = { kind: 'observe' };
  await runBrowserChat({ sender: { tab: { id: 42 } }, postMessage: vi.fn() } as any,
    'chat', 'log in', vi.fn(), { targetTabId: 7 });
  expect(vi.mocked(observeBrowser).mock.calls[0][1]).toBe(42);
});
it('does not claim sign-in completed when the planner says done on a public page', async () => {
  nextAction = { kind: 'done', answer: 'The task of logging in has been completed.' };
  const posts: any[] = [];
  const handoff = vi.fn();
  await runBrowserChat({ postMessage: (m: any) => posts.push(m) } as any,
    'chat', 'log in', vi.fn(), { onLoginForm: handoff });
  expect(handoff).not.toHaveBeenCalled();
  expect(posts.find(m => m.type === 'SIDEPANEL_CHAT_RESULT')?.error).toContain('Sign-in is not complete');
  expect(calls.some(url => url.endsWith('/finish'))).toBe(false);
});
it('finishes a single open after the redirected landing page without planning again', async () => {
  nextAction = { kind: 'open', url: 'https://chmapbrowse.issdc.gov.in/MapBrowse/' };
  completeAfterAction = true;
  vi.mocked(executeBrowserAction).mockResolvedValueOnce(
    'Page loaded: https://idp.issdc.gov.in/auth/realms/issdc/protocol/openid-connect/auth?client_id=ch2browse',
  );

  await runBrowserChat({ postMessage: vi.fn() } as any, 'chat',
    'open https://chmapbrowse.issdc.gov.in/MapBrowse/', vi.fn());

  expect(calls.filter(url => url.endsWith('/plan'))).toHaveLength(1);
  const finish = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/finish'));
  expect(finish).toBeDefined();
  const reply = JSON.parse(finish![1]!.body as string).reply;
  expect(reply).toContain('Opened the requested page.');
  expect(reply).toContain('idp.issdc.gov.in');
});
it('routes ordinary chat back to shared Qwen without observing the page', async () => {
  nextAction = { kind: 'chat' };
  const fallback = vi.fn();
  await runBrowserChat({ postMessage: vi.fn() } as any, 'chat', 'hi', fallback);
  expect(fallback).toHaveBeenCalledOnce();
  expect(executeBrowserAction).not.toHaveBeenCalled();
  expect(calls.some(u => u.endsWith('/cancel'))).toBe(true);
});
it('rejected confirmation never executes the proposed action', async () => {
  nextAction = { kind: 'click', ref: '1' };
  const port: any = { postMessage: (m: any) => {
    if (m.type === 'BROWSER_CONFIRM_REQUEST') answerBrowserConfirmation(port, m.confirmId, false);
  } };
  await runBrowserChat(port, 'chat', 'click continue', vi.fn());
  expect(executeBrowserAction).not.toHaveBeenCalled();
  expect(calls.some(u => u.endsWith('/finish'))).toBe(true);
});
it('cancels pending approval and releases the backend lease', async () => {
  nextAction = { kind: 'click', ref: '1' };
  const port: any = { postMessage: (m: any) => {
    if (m.type === 'BROWSER_CONFIRM_REQUEST') cancelBrowserChat(port);
  } };
  await runBrowserChat(port, 'chat', 'click continue', vi.fn());
  expect(executeBrowserAction).not.toHaveBeenCalled();
  expect(calls.some(u => u.endsWith('/cancel'))).toBe(true);
});
it('RED TEAM (regression): summary keeps a historical action\'s real target instead of re-deriving it against a later, stale observation', async () => {
  // Simulates the exact user-visible bug: click a ref that exists in observation gen1,
  // then observe again (gen2 refs are a fresh generation, so gen1's ref no longer resolves),
  // then finish. The final summary must still say "Login link", not "unavailable target".
  const gen1: any = { tabId: 2, url: 'https://example.com/one', title: '', text: '', tabs: [], elements: [{ ref: 'g1:1', label: 'Login link' }], pageRoles: [] };
  const gen2: any = { tabId: 2, url: 'https://example.com/two', title: '', text: '', tabs: [], elements: [{ ref: 'g2:1', label: 'Sign In button' }], pageRoles: [] };
  let observeCalls = 0;
  vi.mocked(observeBrowser).mockImplementation(async (session: any) => {
    observeCalls += 1;
    const next = observeCalls === 1 ? gen1 : gen2;
    session.tabId = next.tabId;
    session.observation = next;
    return next;
  });
  const plannedActions = [{ kind: 'observe' }, { kind: 'click', ref: 'g1:1' }, { kind: 'observe' }, { kind: 'done', answer: 'All done.' }];
  let planIndex = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    const data = url.endsWith('/start') ? { runId: 'run' }
      : url.endsWith('/plan') ? { action: plannedActions[planIndex++] }
      : url.endsWith('/finish') ? { reply: 'Stopped', history: [], provider: 'qwen-local' } : {};
    return { ok: true, json: async () => data };
  }));
  const port: any = { postMessage: (m: any) => {
    if (m.type === 'BROWSER_CONFIRM_REQUEST') answerBrowserConfirmation(port, m.confirmId, true);
  } };
  await runBrowserChat(port, 'chat', 'click the login link', vi.fn());
  const finish = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/finish'));
  expect(finish).toBeDefined();
  const reply = JSON.parse(finish![1]!.body as string).reply;
  expect(reply).toContain('target: Login link');
  expect(reply).not.toContain('unavailable target');
});
it('records completed actions in shared memory if a later step fails', async () => {
  nextAction = { kind: 'open', url: 'https://example.com' };
  vi.mocked(executeBrowserAction).mockImplementationOnce(async () => { nextAction = { kind: 'open', url: 'https://missing.test' }; return 'Page loaded: https://example.com'; });
  vi.mocked(executeBrowserAction).mockRejectedValueOnce(new Error('Second page failed to load'));
  await runBrowserChat({ postMessage: vi.fn() } as any, 'chat', 'open both sites', vi.fn());
  const finish = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/finish'));
  expect(finish).toBeDefined();
  const reply = JSON.parse(finish![1]!.body as string).reply;
  expect(reply).toContain('Second page failed');
  expect(reply).toContain('Page loaded: https://example.com');
});

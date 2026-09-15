import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { safeBrowserUrl, needsBrowserConfirmation, observeBrowser, observeDocument, executeBrowserAction, actOnDocument, describeBrowserAction, type BrowserSession } from '../extension/browser-tools';

function documentFixture() {
  class Control {
    tagName = 'BUTTON'; isConnected = true; id = ''; className = ''; innerText = 'Save'; type = 'text';
    attrs: Record<string, string> = {}; form: any = null;
    getAttribute(name: string) { return this.attrs[name] ?? null; }
    hasAttribute(name: string) { return name in this.attrs; }
    getBoundingClientRect() { return { width: 20, height: 20 }; }
    closest() { return null; }
    click = vi.fn(); focus = vi.fn(); dispatchEvent = vi.fn((_event: unknown) => true);
  }
  const node = new Control();
  const doc = { URL: 'https://example.com/account', querySelectorAll: () => [node], createTreeWalker: () => ({ nextNode: () => null }) };
  vi.stubGlobal('document', doc); vi.stubGlobal('HTMLElement', Control); vi.stubGlobal('HTMLInputElement', Control);
  vi.stubGlobal('HTMLTextAreaElement', class {}); vi.stubGlobal('HTMLSelectElement', class {});
  vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible' }));
  vi.stubGlobal('NodeFilter', { SHOW_TEXT: 4 });
  vi.stubGlobal('KeyboardEvent', class { constructor(public type: string, public options: any) {} });
  return { node, doc };
}

afterEach(() => vi.unstubAllGlobals());
describe('browser tool boundaries', () => {
  it.each(['label', 'href', 'type', 'form', 'url'])('rejects an observed node whose %s meaning changes', changed => {
    const { node, doc } = documentFixture();
    const ref = observeDocument().elements[0].ref;
    if (changed === 'label') node.innerText = 'Delete account';
    if (changed === 'href') node.attrs.href = '/delete';
    if (changed === 'type') node.attrs.type = 'submit';
    if (changed === 'form') node.form = { id: 'delete', action: '/delete', getAttribute: () => '/delete' };
    if (changed === 'url') doc.URL = 'https://example.com/delete';
    expect(() => actOnDocument({ kind: 'click', ref })).toThrow(/Stale/);
    expect(node.click).not.toHaveBeenCalled();
  });
  it('normalizes Space and activates buttons', () => {
    const { node } = documentFixture(); const ref = observeDocument().elements[0].ref;
    expect(actOnDocument({ kind: 'press', ref, text: 'Space' })).toContain('activated');
    expect(node.dispatchEvent.mock.calls[0][0]).toMatchObject({ options: { key: ' ' } });
    expect(node.click).toHaveBeenCalledOnce();
  });
  it.each([
    ['/ch2', '', 'chandrayaan_2'],
    ['/as1', '', 'astrosat'],
    ['/ch2/protected/payload.xhtml', 'Browse and Download', 'browse_download'],
    ['/auth/login', 'Login/Signup', 'login_link'],
    // RED TEAM (regression): the real PRADAN site's Login/Signup link points at the SAME
    // protected destination as Browse and Download (both are the same SSO-gated resource) --
    // the href alone can't disambiguate them, so the login TEXT must win over the href match.
    ['/ch2/protected/payload.xhtml', 'Login/Signup', 'login_link'],
  ])('maps PRADAN control %s (%s) to a safe semantic role', (href, text, expected) => {
    const { node } = documentFixture();
    // documentFixture() stubs HTMLInputElement as the SAME Control class used for every test
    // node (including this <a> tag), so `node instanceof HTMLInputElement` is spuriously true
    // and strips innerText out of the label unless overridden here -- these are anchors, never
    // inputs.
    vi.stubGlobal('HTMLInputElement', class {});
    node.tagName = 'A'; node.attrs.href = href; node.innerText = text;
    expect(observeDocument().elements[0].label).toBe(expected);
  });
  it('treats a public Login/Signup button as the sign-in route, not a form submit', () => {
    const { node } = documentFixture();
    vi.stubGlobal('HTMLInputElement', class {});
    node.tagName = 'BUTTON'; node.innerText = 'Login/Signup';
    expect(observeDocument().elements[0].label).toBe('login_link');
  });
  it("labels an icon-only PRADAN instrument button from its card's heading text", () => {
    // Each instrument card on the real "Browse and Download" page (CLASS, XSM, IIRS, ...) opens
    // via a folder-icon button with no accessible name of its own -- "CLASS" is a sibling
    // heading in the same card, not the button's own label. Without walking up to find it, the
    // model could never distinguish this button from any other instrument's identical button.
    const { node } = documentFixture();
    node.tagName = 'BUTTON'; node.innerText = '';
    const card = { querySelectorAll: (sel: string) => sel.includes('h1') ? [{ textContent: 'CLASS' }] : [], parentElement: null };
    (node as any).parentElement = card;
    expect(observeDocument().elements[0].label).toBe('instrument_class');
  });
  it("RED TEAM (regression): finds the instrument heading through the real PRADAN page's deep table layout", () => {
    // Confirmed via the real page's devtools tree: the button sits inside a table/tbody/tr/td
    // layout INSIDE the panel's content div, while the heading lives in a SIBLING titlebar div
    // one level above that whole content div -- button -> td -> tr -> tbody -> table ->
    // ui-panel-content -> ui-panel, 6 levels up, with the heading a child of ui-panel. A depth
    // cap of 4 never reached it at all, so nothing on the real page ever got an instrument role.
    const { node } = documentFixture();
    vi.stubGlobal('HTMLInputElement', class {});
    node.tagName = 'BUTTON'; node.innerText = '';
    // The outermost (6th) ancestor is the panel itself, holding the sibling titlebar heading;
    // everything closer to the button (td, tr, tbody, table, content div) has no heading of
    // its own.
    let ancestor: any = { querySelectorAll: (sel: string) => sel.includes('h1') ? [{ textContent: 'CLASS' }] : [], parentElement: null };
    for (let i = 0; i < 5; i++) ancestor = { querySelectorAll: () => [], parentElement: ancestor };
    (node as any).parentElement = ancestor;
    expect(observeDocument().elements[0].label).toBe('instrument_class');
  });
  it("RED TEAM (regression): never guesses a heading once it escapes into a container spanning multiple cards", () => {
    // The real page is a GRID of instrument cards -- escalating past the correct per-card
    // container reaches a shared row/grid ancestor whose subtree contains EVERY card's
    // heading. Blindly taking querySelector's first match there silently mislabeled every
    // instrument's button as the SAME (first) instrument, which made the planner's own
    // "don't repeat a completed action" check treat genuinely different buttons as duplicates
    // of each other and loop forever. Ambiguous (>1 candidate) must fall back to a generic
    // role, never guess.
    const { node } = documentFixture();
    vi.stubGlobal('HTMLInputElement', class {});
    node.tagName = 'BUTTON'; node.innerText = '';
    // depth 0: no heading in this immediate wrapper -- escalate.
    const cardBody = { querySelectorAll: () => [], parentElement: null as any };
    // depth 1: the shared grid ancestor -- contains every card's heading (ambiguous).
    const grid = { querySelectorAll: (sel: string) => sel.includes('h1') ? [{ textContent: 'CLASS' }, { textContent: 'XSM' }] : [], parentElement: null };
    cardBody.parentElement = grid;
    (node as any).parentElement = cardBody;
    expect(observeDocument().elements[0].label).toBe('button');
  });
  it('reports only a structural login-form role and never exposes a password ref', () => {
    const { node } = documentFixture();
    node.tagName = 'INPUT'; node.attrs.name = 'username'; node.attrs.type = 'text';
    const password = Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      attrs: { name: 'password', type: 'password' }, click: vi.fn(), focus: vi.fn(), dispatchEvent: vi.fn(() => true),
    });
    const submit = Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      tagName: 'BUTTON', innerText: 'Sign In', attrs: { type: 'submit' }, click: vi.fn(), focus: vi.fn(), dispatchEvent: vi.fn(() => true),
    });
    vi.stubGlobal('document', { ...document, URL: 'https://example.com/login', querySelectorAll: () => [node, password, submit] });
    const result = observeDocument();
    expect(result.pageRoles).toEqual(['login_form']);
    expect(result.elements).toHaveLength(1);
    expect(result.elements.every(element => element.tag !== 'input')).toBe(true);
  });
  it('recognizes an ISSDC-style SSO form whose username input has a generic id, without exposing credential refs', () => {
    const { node } = documentFixture();
    node.tagName = 'INPUT'; node.id = 'principal'; node.attrs.type = 'text';
    const password = Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      id: 'secret', attrs: { type: 'password' }, click: vi.fn(), dispatchEvent: vi.fn(() => true),
    });
    const submit = Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      tagName: 'BUTTON', innerText: 'Sign In', attrs: { type: 'submit' }, click: vi.fn(), dispatchEvent: vi.fn(() => true),
    });
    vi.stubGlobal('document', { ...document, URL: 'https://idp.issdc.gov.in/auth/realms/issdc/protocol/openid-connect/auth',
      querySelectorAll: () => [node, password, submit] });
    const result = observeDocument();
    expect(result.pageRoles).toEqual(['login_form']);
    expect(result.elements.every(element => element.tag !== 'input')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('principal');
  });
  it('RED TEAM (regression): recognizes a multi-step SSO identifier screen (username field, "Next" button, NO password field present yet) as a login form -- reproduces a real idp.issdc.gov.in-shaped failure where the first screen was previously left fillable', () => {
    // Keycloak/Google-style SSO: the username/email screen and the password screen are TWO
    // separate observations -- password does not exist in the DOM at all on this first one.
    // Before this fix, hasPasswordField was required for 'login_form' to fire at all, so this
    // exact screen's identifier field stayed a normal, fillable target -- and the model
    // fabricated a plausible-looking value for it instead of deferring to the secure vault.
    const { node } = documentFixture();
    node.tagName = 'INPUT'; node.attrs.name = 'username'; node.attrs.placeholder = 'Username or email'; node.attrs.type = 'text';
    const next = Object.assign(Object.create(Object.getPrototypeOf(node)), node, {
      tagName: 'BUTTON', innerText: 'Next', attrs: { type: 'submit' }, click: vi.fn(), focus: vi.fn(), dispatchEvent: vi.fn(() => true),
    });
    vi.stubGlobal('document', { ...document, URL: 'https://idp.issdc.gov.in/auth/realms/issdc/protocol/openid-connect/auth',
      querySelectorAll: () => [node, next] });
    const result = observeDocument();
    expect(result.pageRoles).toEqual(['login_form']);
    expect(result.elements.every(element => element.tag !== 'input')).toBe(true);
    expect(JSON.stringify(result)).not.toContain('username or email');
  });
  it('submits form inputs on Enter unless the page cancels keydown', () => {
    const { node } = documentFixture(); node.tagName = 'INPUT';
    const requestSubmit = vi.fn(); node.form = { id: 'search', action: '/search', getAttribute: () => null, requestSubmit };
    const ref = observeDocument().elements[0].ref;
    expect(actOnDocument({ kind: 'press', ref, text: 'Enter' })).toContain('submission');
    expect(requestSubmit).toHaveBeenCalledOnce();
    node.dispatchEvent.mockReturnValue(false);
    expect(actOnDocument({ kind: 'press', ref, text: 'Enter' })).toContain('canceled');
    expect(requestSubmit).toHaveBeenCalledOnce();
  });
  it('bounds total serialized observation with large escaped content', async () => {
    const tabs = Array.from({ length: 20 }, (_, id) => ({ id, title: '\\"'.repeat(1000), url: `https://example.com/${'a'.repeat(4000)}` }));
    vi.stubGlobal('chrome', { tabs: { query: vi.fn().mockResolvedValue(tabs), get: vi.fn().mockResolvedValue(tabs[0]) }, scripting: { executeScript: vi.fn().mockResolvedValue([{ result: { text: '\\"'.repeat(5000), elements: Array.from({ length: 80 }, (_, i) => ({ ref: `ref:${i}`, tag: 'input', type: 'text', label: '\\"'.repeat(500) })) } }]) } });
    expect(JSON.stringify(await observeBrowser({ tabId: 0 })).length).toBeLessThanOrEqual(14000);
  });
  it('shows the destination, element and supplied text in confirmation', () => {
    const description = describeBrowserAction({ kind: 'fill', ref: 'r1', text: 'Alice' }, { observation: { title: 'Account', url: 'https://example.com/account', text: '', tabs: [], elements: [{ ref: 'r1', tag: 'input', type: 'text', label: 'Full name' }] } });
    expect(description).toContain('https://example.com/account'); expect(description).toContain('Full name'); expect(description).toContain('Alice');
  });
  it('identifies the tab title and destination when closing', () => {
    const description = describeBrowserAction({ kind: 'close_tab' }, { tabId: 7, observation: { title: 'Billing', url: 'https://example.com/billing', text: '', elements: [], tabs: [{ tabId: 7, title: 'Billing', url: 'https://example.com/billing' }] } });
    expect(description).toContain('tab 7: Billing'); expect(description).toContain('https://example.com/billing');
  });
  it.each(['close_tab', 'switch_tab', 'reload', 'click'])('does not mutate %s after lookup cancellation', async kind => {
    const controller = new AbortController(); const mutation = vi.fn();
    vi.stubGlobal('chrome', { tabs: { get: vi.fn(async () => { controller.abort(); return { id: 2, url: 'https://example.com' }; }), update: mutation, remove: mutation, reload: mutation }, scripting: { executeScript: mutation } });
    await expect(executeBrowserAction({ kind, tabId: 2, ref: 'r1' }, { tabId: 2 }, undefined, controller.signal)).rejects.toThrow(/canceled/);
    expect(mutation).not.toHaveBeenCalled();
  });
  it('does not dispatch navigation after cancellation during tab lookup', async () => {
    const controller = new AbortController(); const update = vi.fn();
    vi.stubGlobal('chrome', { tabs: { get: vi.fn(async () => { controller.abort(); return { id: 2, url: 'https://example.com' }; }), update } });
    await expect(executeBrowserAction({ kind: 'navigate', url: 'https://example.org' }, { tabId: 2 }, undefined, controller.signal)).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });
  it.each(['javascript:alert(1)', 'chrome://settings', 'file:///tmp/a', 'https://u:p@example.com', 'https://chromewebstore.google.com/detail/a', 'https://chrome.google.com/webstore/a'])('rejects unsafe URL %s', url => {
    expect(() => safeBrowserUrl(url)).toThrow();
  });
  it('allows ordinary HTTP pages', () => expect(safeBrowserUrl('https://example.com')).toBe('https://example.com/'));
  it('requires confirmation for every DOM mutation, close, and download', () => {
    for (const kind of ['click', 'fill', 'select', 'press', 'close_tab', 'download']) expect(needsBrowserConfirmation({ kind })).toBe(true);
    for (const kind of ['observe', 'open', 'scroll', 'navigate']) expect(needsBrowserConfirmation({ kind })).toBe(false);
  });
  it('describes a download with filename, type, and source -- before it runs', () => {
    const description = describeBrowserAction({ kind: 'download', ref: 'r1' }, {
      observation: {
        title: '', url: '', text: '', tabs: [],
        elements: [{ ref: 'r1', tag: 'a', type: '', label: 'link', downloadName: 'chandrayaan2_map.csv', downloadType: 'CSV file', downloadHref: 'https://pradan.example/files/chandrayaan2_map.csv' }],
      },
    });
    expect(description).toContain('chandrayaan2_map.csv');
    expect(description).toContain('CSV file');
    expect(description).toContain('pradan.example');
  });
  it('recognizes a real PRADAN Chandrayaan-II FITS data product as a confirmed download target', () => {
    const { node } = documentFixture();
    node.tagName = 'A';
    node.attrs.href = 'https://pradan.issdc.gov.in/ch2/protected/downloadData/POST_OD/isda_archive/ch2_bundle/cho_bundle/nop/cla_collection/cla/data/calibrated/2026/07/30/ch2_cla_l1_20260730T144823882_20260730T144827322.fits?class';
    Object.assign(node, { href: node.attrs.href });
    node.innerText = 'ch2_cla_l1_20260730T144823882_20260730T144827322.fits';
    const element = observeDocument().elements[0];
    expect(element.downloadName).toBe('ch2_cla_l1_20260730T144823882_20260730T144827322.fits');
    expect(element.downloadType).toBe('FITS file');
    expect(element.downloadHref).toContain('pradan.issdc.gov.in/ch2/protected/downloadData/');
    expect(describeBrowserAction({ kind: 'download', ref: element.ref }, {
      observation: { title: 'Chandrayaan-II', url: 'https://pradan.issdc.gov.in/ch2/protected/browse.xhtml?id=class', text: '', tabs: [], elements: [element] },
    })).toContain('FITS file');
  });
  it('navigates successfully starting from a brand-new about:blank tab (a fresh tab is not "unavailable or protected")', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    // After navigate, the tab's URL has moved on -- the SAME mock get() reflects that for
    // both the pre-navigate allowedTab() check and the post-navigate waitLoaded()/
    // observeBrowser() calls inside executeBrowserAction, in call order.
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 5, url: 'about:blank' })
      .mockResolvedValue({ id: 5, url: 'https://example.com', status: 'complete' });
    vi.stubGlobal('chrome', {
      tabs: {
        get, update,
        query: vi.fn().mockResolvedValue([{ id: 5, active: true, url: 'https://example.com' }]),
      },
      scripting: { executeScript: vi.fn().mockResolvedValue([{ result: { text: '', elements: [] } }]) },
    });
    const session = { tabId: 5 };
    const outcome = await executeBrowserAction({ kind: 'navigate', url: 'https://example.com' }, session);
    expect(outcome).toBe('Page loaded.');
    expect(update).toHaveBeenCalledWith(5, { url: 'https://example.com/' });
  });
  it('excludes chat and pins the selected web tab', async () => {
    const session = {};
    vi.stubGlobal('chrome', { tabs: { query: vi.fn().mockResolvedValue([{ id: 1, active: true, url: 'http://localhost:8171/' }, { id: 2, url: 'https://example.com', title: 'Example' }]), get: vi.fn().mockResolvedValue({ id: 2, url: 'https://example.com', title: 'Example' }) }, scripting: { executeScript: vi.fn().mockResolvedValue([{ result: { text: 'Hello', elements: [] } }]) } });
    expect((await observeBrowser(session)).tabId).toBe(2);
    expect(session).toHaveProperty('tabId', 2);
  });
  it('rejects unobserved element refs before invoking scripting', async () => {
    const script = vi.fn();
    vi.stubGlobal('chrome', { tabs: { get: vi.fn().mockResolvedValue({ id: 2, url: 'https://example.com' }) }, scripting: { executeScript: script } });
    await expect(executeBrowserAction({ kind: 'click', ref: 'made-up' }, { tabId: 2 })).rejects.toThrow(/reference/i);
    expect(script).not.toHaveBeenCalled();
  });
  it('RED TEAM (regression): surfaces actOnDocument\'s real thrown reason instead of a generic "did not return a result"', async () => {
    // chrome.scripting.executeScript does not reject its outer promise when the injected
    // function throws -- it reports the error per-frame instead. The old code only checked
    // whether result[0].result was a string and, if not, threw a useless generic message,
    // discarding exactly why the click/fill genuinely failed (stale element, no longer
    // visible, protected control, etc.) -- the one piece of information anyone debugging a
    // failed action actually needs.
    const script = vi.fn().mockResolvedValue([{ error: new Error('Element is no longer visible.') }]);
    vi.stubGlobal('chrome', { tabs: { get: vi.fn().mockResolvedValue({ id: 2, url: 'https://example.com' }) }, scripting: { executeScript: script } });
    const session = { tabId: 2, observation: { url: '', title: '', text: '', tabs: [], elements: [{ ref: 'r1', tag: 'a', type: '', label: 'link' }] } };
    await expect(executeBrowserAction({ kind: 'click', ref: 'r1' }, session))
      .rejects.toThrow(/Element is no longer visible/);
  });
  it('RED TEAM (regression): a click that navigates the page (empty executeScript result, not an error) is treated as a soft success, not a failure', async () => {
    // A click on a navigating link (<a href>, a submit button) can tear the target frame down
    // before chrome.scripting.executeScript's IPC relays actOnDocument's return value back --
    // `result` comes back as an EMPTY array (no per-frame entry, no error) precisely BECAUSE the
    // click worked and the page was already leaving. The old code treated this identically to a
    // genuine failure ("Browser action did not return a result."), even though every safety
    // check (staleness/visibility/protected-control) already passed before the click dispatched.
    // First executeScript call is the click itself (empty result -- the frame it ran in is
    // gone); the second is executeBrowserAction's own trailing observeBrowser() re-scan of
    // whatever page the browser landed on, which must succeed normally.
    const script = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ result: { text: '', elements: [] } }]);
    const get = vi.fn().mockResolvedValue({ id: 2, url: 'https://example.com', status: 'complete' });
    const query = vi.fn().mockResolvedValue([{ id: 2, active: true, url: 'https://example.com' }]);
    vi.stubGlobal('chrome', { tabs: { get, query }, scripting: { executeScript: script } });
    const session = { tabId: 2, observation: { url: '', title: '', text: '', tabs: [], elements: [{ ref: 'r1', tag: 'a', type: '', label: 'Log in' }] } };
    await expect(executeBrowserAction({ kind: 'click', ref: 'r1' }, session))
      .resolves.toBe('Click dispatched; inspect the next observation for its result.');
  });
  it('RED TEAM (regression): a click with a present-but-unusable result entry (no error, no string) is ALSO a soft success, not just a fully empty array', async () => {
    // Same underlying race as above, different observed shape: some frame-teardown timings
    // leave a per-frame entry in the array (e.g. {documentId: ...}) with no .result and no
    // .error at all, rather than an empty array. Both are "the click's outcome could not be
    // relayed back" -- neither is a reported failure, so both must resolve the same way.
    const script = vi.fn()
      .mockResolvedValueOnce([{ documentId: 'gone' }])
      .mockResolvedValue([{ result: { text: '', elements: [] } }]);
    const get = vi.fn().mockResolvedValue({ id: 2, url: 'https://example.com', status: 'complete' });
    const query = vi.fn().mockResolvedValue([{ id: 2, active: true, url: 'https://example.com' }]);
    vi.stubGlobal('chrome', { tabs: { get, query }, scripting: { executeScript: script } });
    const session = { tabId: 2, observation: { url: '', title: '', text: '', tabs: [], elements: [{ ref: 'r1', tag: 'a', type: '', label: 'Sign In' }] } };
    await expect(executeBrowserAction({ kind: 'click', ref: 'r1' }, session))
      .resolves.toBe('Click dispatched; inspect the next observation for its result.');
  });
  it('a click with a REAL reported error is still a hard failure even with the navigation-race tolerance in place', async () => {
    // The broadened tolerance above must never swallow a genuine failure -- only the specific
    // "no usable result came back at all" case.
    const script = vi.fn().mockResolvedValue([{ error: new Error('Protected or disabled control requires user takeover.') }]);
    vi.stubGlobal('chrome', { tabs: { get: vi.fn().mockResolvedValue({ id: 2, url: 'https://example.com' }) }, scripting: { executeScript: script } });
    const session = { tabId: 2, observation: { url: '', title: '', text: '', tabs: [], elements: [{ ref: 'r1', tag: 'a', type: '', label: 'link' }] } };
    await expect(executeBrowserAction({ kind: 'click', ref: 'r1' }, session))
      .rejects.toThrow(/Protected or disabled control/);
  });
  it('rejects stale references from a replaced document', () => {
    vi.stubGlobal('document', {});
    vi.stubGlobal('__aegisBrowserRefs', { document: {}, refs: new Map([['r1', { isConnected: true }]]) });
    expect(() => actOnDocument({ kind: 'click', ref: 'r1' })).toThrow(/Stale/);
  });
  it.each(['password', 'file', 'hidden'])('refuses protected %s controls even if a reference exists', type => {
    const doc = {}; vi.stubGlobal('document', doc);
    vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible' }));
    const node = { isConnected: true, getBoundingClientRect: () => ({ width: 20, height: 20 }), closest: () => null, getAttribute: () => type };
    vi.stubGlobal('__aegisBrowserRefs', { document: doc, refs: new Map([['r1', node]]) });
    expect(() => actOnDocument({ kind: 'fill', ref: 'r1', text: 'secret' })).toThrow(/Protected/);
  });
  it('rejects invisible references before acting', () => {
    const doc = {}; vi.stubGlobal('document', doc);
    vi.stubGlobal('getComputedStyle', () => ({ display: 'none', visibility: 'visible' }));
    vi.stubGlobal('__aegisBrowserRefs', { document: doc, refs: new Map([['r1', { isConnected: true, getBoundingClientRect: () => ({ width: 0, height: 0 }) }]]) });
    expect(() => actOnDocument({ kind: 'click', ref: 'r1' })).toThrow(/visible/);
  });

  describe('download action (Part D: single confirmed download)', () => {
    const downloadElement = { ref: 'dl1', tag: 'a', type: '', label: 'link', downloadName: 'chandrayaan2_terrain.csv', downloadType: 'CSV file', downloadHref: 'https://catalog.example/files/chandrayaan2_terrain.csv' };
    function stubForDownload(searchResult: Array<{ id: number; filename: string; startTime: string; state?: string }>) {
      const cancel = vi.fn().mockResolvedValue(undefined);
      const search = vi.fn().mockResolvedValue(searchResult);
      const download = vi.fn().mockResolvedValue(9);
      vi.stubGlobal('chrome', {
        tabs: { get: vi.fn().mockResolvedValue({ id: 2, url: 'https://catalog.example/browse' }), query: vi.fn().mockResolvedValue([{ id: 2, active: true, url: 'https://catalog.example/browse' }]) },
        scripting: {
          executeScript: vi.fn()
            .mockResolvedValueOnce([{ result: downloadElement.downloadHref }])
            .mockResolvedValueOnce([{ result: { text: '', elements: [downloadElement] } }]),
        },
        downloads: { search, cancel, download },
      });
      return { search, cancel, download };
    }
    const session = (): BrowserSession => ({ tabId: 2, observation: { title: '', url: '', text: '', tabs: [], elements: [downloadElement] } });

    it('RED TEAM (regression): an unusable executeScript result for a download is a real, honest failure -- never silently treated as "Download triggered."', async () => {
      // actOnDocument's download branch never navigates and never throws out of its own
      // try/catch -- it always returns a real string (the href, or a VALIDATION_REFUSAL:
      // message), precisely so an unusable executeScript result here can only mean Chrome
      // itself failed to relay it, not that the download quietly started. chrome.downloads
      // .download() has not been called at this point -- nothing was silently triggered, so
      // this must surface as a plain failure (the earlier click/download navigation-race
      // tolerance must NOT extend to download; that was a real regression this test guards).
      const download = vi.fn();
      vi.stubGlobal('chrome', {
        tabs: { get: vi.fn().mockResolvedValue({ id: 2, url: 'https://catalog.example/browse' }) },
        scripting: { executeScript: vi.fn().mockResolvedValue([]) },
        downloads: { download },
      });
      await expect(executeBrowserAction({ kind: 'download', ref: 'dl1' }, session()))
        .rejects.toThrow(/did not return a result/i);
      expect(download).not.toHaveBeenCalled();
    });
    it('rejects an element the observation never flagged as a downloadable file link', async () => {
      const notDownloadable = { ref: 'x1', tag: 'a', type: '', label: 'link' };
      vi.stubGlobal('chrome', { tabs: { get: vi.fn().mockResolvedValue({ id: 2, url: 'https://catalog.example/browse' }) } });
      await expect(executeBrowserAction({ kind: 'download', ref: 'x1' },
        { tabId: 2, observation: { title: '', url: '', text: '', tabs: [], elements: [notDownloadable] } },
      )).rejects.toThrow(/not a recognised downloadable/i);
    });

    it('accepts a download whose actual filename matches what was confirmed', async () => {
      const now = new Date().toISOString();
      const { search, download } = stubForDownload([{ id: 9, filename: 'C:\\Users\\demo\\Downloads\\chandrayaan2_terrain.csv', startTime: now, state: 'complete' }]);
      const outcome = await executeBrowserAction({ kind: 'download', ref: 'dl1' }, session());
      expect(outcome).toContain('chandrayaan2_terrain.csv');
      expect(search).toHaveBeenCalled();
      expect(download).toHaveBeenCalledWith({ url: downloadElement.downloadHref,
        filename: 'chandrayaan2_terrain.csv' });
    });

    it('rebinds one overwritten ref only when the approved download source and file are identical', async () => {
      const now = new Date().toISOString();
      const { download } = stubForDownload([{ id: 9, filename: 'chandrayaan2_terrain.csv', startTime: now, state: 'complete' }]);
      const script = (globalThis as any).chrome.scripting.executeScript as ReturnType<typeof vi.fn>;
      const replacement = { ...downloadElement, ref: 'dl2' };
      script.mockReset()
        .mockResolvedValueOnce([{ result: 'VALIDATION_REFUSAL:Stale element reference.' }])
        .mockResolvedValueOnce([{ result: { text: '', elements: [replacement] } }])
        .mockResolvedValueOnce([{ result: replacement.downloadHref }])
        .mockResolvedValueOnce([{ result: { text: '', elements: [replacement] } }]);
      await executeBrowserAction({ kind: 'download', ref: 'dl1' }, session());
      expect(download).toHaveBeenCalledOnce();
      expect(script.mock.calls[2][0].args[0].ref).toBe('dl2');
    });

    it('refuses an overwritten download ref when the replacement points to a different file', async () => {
      stubForDownload([]);
      const script = (globalThis as any).chrome.scripting.executeScript as ReturnType<typeof vi.fn>;
      script.mockReset()
        .mockResolvedValueOnce([{ result: 'VALIDATION_REFUSAL:Stale element reference.' }])
        .mockResolvedValueOnce([{ result: { text: '', elements: [{ ...downloadElement,
          ref: 'dl2', downloadHref: 'https://catalog.example/files/other.zip' }] } }]);
      await expect(executeBrowserAction({ kind: 'download', ref: 'dl1' }, session()))
        .rejects.toThrow(/link changed/i);
      expect((globalThis as any).chrome.downloads.download).not.toHaveBeenCalled();
    });

    it('RED TEAM: refuses and cancels a download whose actual filename does NOT match the confirmed one (a disguised/relabeled trigger)', async () => {
      const now = new Date().toISOString();
      const { cancel } = stubForDownload([{ id: 9, filename: 'C:\\Users\\demo\\Downloads\\unrelated_other_mission.zip', startTime: now, state: 'complete' }]);
      await expect(executeBrowserAction({ kind: 'download', ref: 'dl1' }, session())).rejects.toThrow(/Refused.*does not match/i);
      expect(cancel).toHaveBeenCalledWith(9);
    });

    it('RED TEAM (fingerprint): a download trigger whose href/label changed since it was observed and confirmed is refused as stale, before any click happens', () => {
      const node = {
        tagName: 'A', isConnected: true, id: '', className: '', innerText: 'Chandrayaan-2 Elevation Data',
        attrs: { href: '/fixture/pradan-mock/download/chandrayaan2_elevation.csv' } as Record<string, string>,
        form: null as null,
        getAttribute(name: string) { return this.attrs[name] ?? null; },
        hasAttribute(name: string) { return name in this.attrs; },
        getBoundingClientRect() { return { width: 20, height: 20 }; },
        closest() { return null; },
        click: vi.fn(), focus: vi.fn(), dispatchEvent: vi.fn(() => true),
      };
      const doc = { URL: 'https://catalog.example/browse', querySelectorAll: () => [node], createTreeWalker: () => ({ nextNode: () => null }) };
      vi.stubGlobal('document', doc); vi.stubGlobal('HTMLElement', class {}); vi.stubGlobal('HTMLInputElement', class {});
      vi.stubGlobal('HTMLTextAreaElement', class {}); vi.stubGlobal('HTMLSelectElement', class {});
      vi.stubGlobal('getComputedStyle', () => ({ display: 'block', visibility: 'visible' }));
      const ref = observeDocument().elements[0].ref;
      // The page swaps the SAME element's destination after it was observed/confirmed --
      // exactly the "disguised/relabeled trigger" scenario, at the DOM level.
      node.attrs.href = '/fixture/pradan-mock/download/other_mission_confidential.zip';
      expect(actOnDocument({ kind: 'download', ref })).toMatch(/VALIDATION_REFUSAL:Stale/);
      expect(node.click).not.toHaveBeenCalled();
    });

    it('allows exactly ONE download per session -- a second attempt is refused before any click happens', async () => {
      const now = new Date().toISOString();
      stubForDownload([{ id: 9, filename: 'chandrayaan2_terrain.csv', startTime: now, state: 'complete' }]);
      const s = session();
      await executeBrowserAction({ kind: 'download', ref: 'dl1' }, s);
      expect(s.downloadsUsed).toBe(1);
      const script = (globalThis as any).chrome.scripting.executeScript as ReturnType<typeof vi.fn>;
      script.mockClear();
      await expect(executeBrowserAction({ kind: 'download', ref: 'dl1' }, s)).rejects.toThrow(/only one download/i);
      expect(script).not.toHaveBeenCalled();
    });

    it('never CALLS chrome.downloads.open anywhere -- a completed download is never auto-opened (documentation mentioning it, without parentheses, does not count)', () => {
      const path = fileURLToPath(new URL('../extension/browser-tools.ts', import.meta.url));
      const source = readFileSync(path, 'utf8');
      expect(source).not.toMatch(/downloads\.open\(/);
    });
  });
});

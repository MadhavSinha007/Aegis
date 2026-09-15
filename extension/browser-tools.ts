import { ORIGIN } from './config';

export type BrowserAction = { kind: string; url?: string; ref?: string; text?: string; tabId?: number; direction?: 'up' | 'down'; answer?: string };
export type BrowserObservation = {
  tabId?: number; title: string; url: string; text: string;
  /** Structural signal only: no password value, label, or ref leaves the page. */
  pageRoles?: string[];
  // `downloadName`/`downloadType` are populated ONLY for an element observeDocument() already
  // recognises as a file-download trigger (a bounded, narrow pattern -- see observeDocument) --
  // every other element's URL/href stays absent, same as before. This is the one, deliberate
  // exception the download confirmation needs (Part D: "show filename, source URL, file type
  // before it starts"); it does not widen what any OTHER action discloses.
  elements: { ref: string; tag: string; type: string; label: string; downloadName?: string; downloadType?: string; downloadHref?: string }[];
  tabs: { tabId: number; title: string; url: string }[];
};
export type BrowserSession = {
  tabId?: number; observation?: BrowserObservation;
  /** Exactly one download per instruction (Part D.2) -- incremented on every completed
   *  download this session, checked before the next one is even attempted. */
  downloadsUsed?: number;
};

export function safeBrowserUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.hostname === 'chromewebstore.google.com' || (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore')) ||
      url.hostname === 'microsoftedge.microsoft.com' && url.pathname.startsWith('/addons') || url.hostname === 'addons.mozilla.org') throw new Error('Unsupported browser URL; use an ordinary HTTP(S) page.');
  return url.href;
}
export function needsBrowserConfirmation(action: BrowserAction): boolean { return ['click', 'fill', 'select', 'press', 'close_tab', 'download'].includes(action.kind); }
// Internal role tokens (observeDocument's semanticRole) are snake_case identifiers meant for
// the model, not a person -- showing "target: browse_download" verbatim in the approval
// dialog a real user has to read and trust is confusing. Purely a display translation: the
// underlying click still targets the element by its opaque ref, never by this text.
const FRIENDLY_ROLE: Record<string, string> = {
  browse_download: 'Browse and Download', chandrayaan_2: 'Chandrayaan-2', astrosat: 'Astrosat',
  login_link: 'Login/Sign in', search: 'Search', submit: 'Submit/Continue', email: 'Email field',
  phone: 'Phone field', coordinate: 'Coordinate field', select: 'Dropdown', text_input: 'Text field',
  link: 'Link', button: 'Button', instrument_class: 'CLASS', instrument_xsm: 'XSM', instrument_iirs: 'IIRS',
  instrument_chace2: 'CHACE-2', instrument_dfrs: 'DFRS', instrument_sar: 'SAR', instrument_tmc2: 'TMC-2',
  instrument_ohrc: 'OHRC', instrument_spice: 'SPICE',
};
export function describeBrowserAction(action: BrowserAction, session?: BrowserSession): string {
  const observation = session?.observation;
  const element = observation?.elements.find(item => item.ref === action.ref);
  const tab = observation?.tabs.find(item => item.tabId === (action.tabId ?? session?.tabId));
  if (action.kind === 'download') {
    return [
      'download', `file: ${element?.downloadName || 'unknown filename'}`,
      `type: ${element?.downloadType || 'unknown'}`, `source: ${element?.downloadHref || 'unknown source'}`,
    ].join(' — ');
  }
  const targetLabel = element?.label ? (FRIENDLY_ROLE[element.label] ?? element.label) : element?.tag;
  return [action.kind, action.ref ? `target: ${targetLabel || 'unavailable target'}` : '',
    ['close_tab', 'switch_tab'].includes(action.kind) ? `tab ${action.tabId ?? session?.tabId}: ${tab?.title || observation?.title || ''}` : '',
    action.url || tab?.url || observation?.url || '', action.text !== undefined ? `value/key: ${JSON.stringify(action.text)}` : ''].filter(Boolean).join(' — ');
}
// Whether the CURRENT tab is acceptable to act on / navigate away from. Deliberately more
// permissive than safeBrowserUrl (which validates NAVIGATION TARGETS, e.g. "don't navigate TO
// chrome://settings"): a brand-new tab's default about:blank has nothing on it to protect, and
// is the single most common starting point for "open X" -- rejecting it as "unavailable or
// protected" (the same message a genuinely restricted chrome:// tab gets) was a real bug, not
// a safety feature. Every OTHER scheme still goes through the full safeBrowserUrl check.
function allowedTab(tab: chrome.tabs.Tab, exclude?: number): boolean {
  if (tab.id === undefined || tab.id === exclude) return false;
  const raw = tab.url || '';
  if (raw === 'about:blank' || raw === '') return true;
  try { const url = new URL(safeBrowserUrl(raw)); return !(url.origin === ORIGIN && url.pathname === '/'); } catch { return false; }
}

// These functions are serialized by Chrome. They must remain self-contained and
// execute only our fixed operations, never code or selectors supplied by a planner.
export function observeDocument() {
  const visible = (node: Element) => { const rect = node.getBoundingClientRect(); const style = getComputedStyle(node); return node.isConnected && rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
  // Convert a local accessible label into a closed semantic role. The raw label is useful for
  // fingerprinting and classification inside the content script, but never leaves it.
  const semanticRole = (node: Element, raw: string) => {
    const s = `${raw} ${node.getAttribute('name') || ''} ${node.getAttribute('type') || ''} ${node.getAttribute('href') || ''}`.toLowerCase();
    // Checked BEFORE the href-based patterns below: a real "Login/Signup" control on an
    // SSO-gated site can point at the SAME protected destination URL as "Browse and
    // Download" (both are just the same protected resource, one via the auth redirect) --
    // confirmed live on the real PRADAN site, where Login/Signup's href was literally
    // "/ch2/protected/payload.xhtml". Matching payload.xhtml first made the login control
    // permanently indistinguishable from Browse and Download; the visible "Login/Signup"
    // TEXT is the more specific, reliable signal and must win.
    if (/sign.?in|log.?in/.test(s) &&
        (node.tagName === 'A' || ((node.tagName === 'BUTTON' || node.getAttribute('role') === 'button') &&
          !node.closest('form')))) return 'login_link';
    if (/browse\s*(?:and|&)\s*download|payload\.xhtml/.test(s)) return 'browse_download';
    if (/chandrayaan[-_\s]?2|\/ch2(?:\/|$)/.test(s)) return 'chandrayaan_2';
    if (/astrosat|\/as1(?:\/|$)/.test(s)) return 'astrosat';
    // PRADAN's per-mission "Browse and Download" page lists one card per instrument, each with
    // its own icon-only open/download button -- the button itself carries no accessible text,
    // so the nearby card-heading fallback below is what actually makes these regexes match.
    // Bounded to the instrument short names visible on the real site, same as chandrayaan_2/
    // astrosat above -- never a raw arbitrary label, so the "bounded roles only" guarantee holds.
    if (/\bclass\b/i.test(s)) return 'instrument_class';
    if (/\bxsm\b/i.test(s)) return 'instrument_xsm';
    if (/\biirs\b/i.test(s)) return 'instrument_iirs';
    if (/\bchace[-_\s]?2\b/i.test(s)) return 'instrument_chace2';
    if (/\bdfrs\b/i.test(s)) return 'instrument_dfrs';
    if (/\bsar\b/i.test(s)) return 'instrument_sar';
    if (/\btmc[-_\s]?2\b/i.test(s)) return 'instrument_tmc2';
    if (/\bohrc\b/i.test(s)) return 'instrument_ohrc';
    if (/\bspice\b/i.test(s)) return 'instrument_spice';
    if (/search|query/.test(s)) return 'search';
    if (/submit|continue|next|sign.?in|log.?in/.test(s)) return 'submit';
    if (/email/.test(s)) return 'email';
    if (/phone|mobile|tel/.test(s)) return 'phone';
    if (/coordinate|latitude|longitude|gps/.test(s)) return 'coordinate';
    if (node instanceof HTMLSelectElement) return 'select';
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node.hasAttribute('contenteditable')) return 'text_input';
    if (node.tagName === 'A') return 'link';
    return 'button';
  };
  const refs = new Map<string, Element>();
  const fingerprints = new Map<string, string>();
  const fingerprint = (node: Element) => {
    const control = node as HTMLInputElement;
    const form = control.form || node.closest('form');
    return JSON.stringify([node.tagName, node.getAttribute('type'), node.getAttribute('role'), node.getAttribute('aria-label'), node.getAttribute('placeholder'), node.getAttribute('name'),
      (node as HTMLElement).innerText, Array.from(control.labels || []).map(label => label.textContent), node.getAttribute('href'), (node as HTMLAnchorElement).href,
      node.getAttribute('form'), node.getAttribute('formaction'), node.getAttribute('formmethod'), form?.id, form?.getAttribute('action'), form?.getAttribute('method'), (form as HTMLFormElement | null)?.action]);
  };
  // A precise login-identifier signal (mirrors field-signals.ts's LOGIN_ID_PHRASE) -- NOT a
  // bare "email" match, which is too broad (a newsletter signup field is not a login form).
  // observeDocument() is serialized by chrome.scripting.executeScript and runs with no access
  // to this extension's other modules, so the pattern is inlined rather than imported.
  const LOGIN_ID = /\b(user[\s_-]?name|user[\s_-]?id|login[\s_-]?(id|name)?|net[\s_-]?id|sign[\s_-]?in[\s_-]?(id|name)|screen[\s_-]?name|handle|account[\s_-]?(id|name)|username\s*or\s*email)\b/i;
  const generation = crypto.randomUUID();
  const elements: BrowserObservation['elements'] = [];
  let hasPasswordField = false;
  let hasUsernameField = false;
  let hasIdentifierCandidate = false;
  let hasSubmitControl = false;
  for (const node of document.querySelectorAll('a[href],button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]')) {
    if (elements.length >= 80) break;
    if (!visible(node) || /captcha/i.test(`${node.id} ${node.className} ${node.getAttribute('name')} ${node.getAttribute('aria-label')}`)) continue;
    const inputType = node.getAttribute('type') || '';
    const label = node.getAttribute('aria-label') || Array.from((node as HTMLInputElement).labels || []).map(l => l.textContent || '').join(' ').trim() || node.getAttribute('placeholder') || (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement || node.hasAttribute('contenteditable') ? '' : (node as HTMLElement).innerText || '');
    const identity = `${node.id} ${node.getAttribute('name') || ''} ${node.getAttribute('autocomplete') || ''} ${label} ${node.getAttribute('placeholder') || ''}`.toLowerCase();
    if (/^password$/i.test(inputType)) { hasPasswordField = true; continue; }
    if (/^(hidden|file)$/i.test(inputType)) continue;
    if (node instanceof HTMLInputElement && /^(text|email)$/i.test(inputType || node.type || 'text')) hasIdentifierCandidate = true;
    if (node instanceof HTMLInputElement && LOGIN_ID.test(identity)) hasUsernameField = true;
    const ref = `${generation}:${elements.length + 1}`;
    refs.set(ref, node);
    fingerprints.set(ref, fingerprint(node));
    // A narrow, bounded exception (Part D): a plain <a href> whose target looks like a
    // downloadable file (a `download` attribute, or a common data-file extension) carries its
    // filename/type/href through -- nothing else does. This is what lets the download
    // confirmation show "file / type / source" BEFORE the click, per the demo's requirement.
    let download: { downloadName?: string; downloadType?: string; downloadHref?: string } = {};
    if (node.tagName === 'A') {
      const href = (node as HTMLAnchorElement).href;
      const attr = node.getAttribute('download');
      let pathname = '';
      try { pathname = new URL(href, document.baseURI).pathname; } catch { /* not a real URL */ }
      const ext = /\.([a-z0-9]{2,5})$/i.exec(attr || pathname)?.[1]?.toLowerCase();
      const DOWNLOADABLE = new Set(['csv', 'zip', 'pdf', 'txt', 'json', 'xlsx', 'xls', 'docx', 'doc', 'geojson', 'tif', 'tiff', 'fits', 'fit', 'fts']);
      if (attr !== null || (ext && DOWNLOADABLE.has(ext))) {
        download = {
          downloadName: (attr || pathname.split('/').pop() || 'download').slice(0, 120),
          downloadType: ext ? `${ext.toUpperCase()} file` : 'unknown',
          downloadHref: href.slice(0, 300),
        };
      }
    }
    // An icon-only control (a folder/download glyph with no accessible name of its own) carries
    // no text for semanticRole() to match against -- its identifying text is a sibling heading
    // inside the same card, not the control itself. Only used to REACH a curated, bounded role
    // above (an instrument short name); it is never exposed to the model as raw text.
    //
    // BUG FIX: escalating to an ancestor and grabbing querySelector()'s FIRST heading match
    // silently mislabeled every card in a grid once the walk reached a shared row/grid
    // container -- EVERY instrument's icon button then reported the SAME (first) card's
    // heading, so the planner's own "don't repeat a completed action" check treated distinct
    // buttons as duplicates of each other and looped indefinitely. Only accept a heading when
    // exactly ONE candidate exists at that ancestor level (high-confidence: this card's own
    // title, not a container spanning multiple cards); stop without guessing the moment more
    // than one shows up, rather than silently picking the wrong one.
    // The real PRADAN page's cards are PrimeFaces panels: the button sits inside a
    // table/tbody/tr/td layout INSIDE the panel's content div, while the heading lives in a
    // SIBLING titlebar div one level above that whole content div (e.g. button -> td -> tr ->
    // tbody -> table -> ui-panel-content -> ui-panel, with the heading a child of ui-panel,
    // not of ui-panel-content) -- 5+ levels from the button, confirmed via the real element's
    // devtools tree. depth<4 never reached it at all, so nothing ever got labeled. Deeper is
    // still safe: the exactly-one-heading check above guards against ever guessing wrong.
    let cardLabel = label;
    if (!cardLabel.trim() && (node.tagName === 'A' || node.tagName === 'BUTTON' || node.getAttribute('role') === 'button')) {
      let container = node.parentElement;
      for (let depth = 0; depth < 10 && container && !cardLabel.trim(); depth++, container = container.parentElement) {
        const headings = container.querySelectorAll('h1,h2,h3,h4,h5,h6,[class*="title" i],[class*="header" i]');
        if (headings.length === 1) cardLabel = headings[0].textContent?.trim() || '';
        else if (headings.length > 1) break;
      }
    }
    const role = semanticRole(node, cardLabel);
    if (role === 'submit') hasSubmitControl = true;
    elements.push({ ref, tag: node.tagName.toLowerCase(), type: inputType.slice(0, 40), label: role, ...download });
  }
  (globalThis as any).__aegisBrowserRefs = { document, url: document.URL, refs, fingerprints, fingerprint };
  // SSO pages often give the identifier control a generic id/name. A visible text/email
  // control beside a password and submit control is enough STRUCTURAL evidence to hand a
  // requested sign-in to the extension vault. Do not issue either credential field ref to
  // the general browser planner: literal model fills must never target the login form.
  // ALSO: a multi-step SSO flow (Keycloak/Google-style -- username on one screen, password
  // only after "Next") shows no password field on THIS screen at all. Without this second
  // condition, that first screen's identifier field was a normal, fillable target here, and
  // the model would fabricate a plausible-looking value for it rather than deferring to the
  // secure vault -- observed directly against a real IdP login page.
  const pageRoles = (hasPasswordField && (hasUsernameField || hasIdentifierCandidate) && hasSubmitControl) ||
    (hasUsernameField && hasSubmitControl) ? ['login_form'] : [];
  const publicElements = pageRoles.length
    ? elements.filter(element => element.tag !== 'input' && element.tag !== 'textarea')
    : elements;
  return { text: '', elements: publicElements, pageRoles };
}

export function actOnDocument(action: BrowserAction): string {
  if (action.kind === 'scroll') { window.scrollBy({ top: (action.direction === 'up' ? -1 : 1) * Math.max(300, innerHeight * 0.8), behavior: 'instant' }); return 'Scrolled page.'; }
  if (action.kind === 'download') {
    try {
      const issued = (globalThis as any).__aegisBrowserRefs as { document: Document; url: string; refs: Map<string, Element>; fingerprints: Map<string, string>; fingerprint: (node: Element) => string } | undefined;
      const link = issued?.refs.get(action.ref || '');
      if (!link || issued?.document !== document || !link.isConnected) throw new Error('Stale element reference.');
      const rect = link.getBoundingClientRect(); const style = getComputedStyle(link);
      if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') throw new Error('Download link is no longer visible.');
      if (link.closest('[disabled],[aria-disabled="true"],[inert]')) throw new Error('Download link is disabled.');
      if (issued.url !== document.URL || issued.fingerprints.get(action.ref || '') !== issued.fingerprint(link))
        throw new Error('Stale element meaning.');
      if (!(link instanceof HTMLAnchorElement) || !link.href) throw new Error('Download target is no longer a file link.');
      return link.href;
    } catch (error) {
      // chrome.scripting.executeScript can turn a thrown per-frame error into a null
      // result. Return a refusal marker so the background can report the precise failure.
      return `VALIDATION_REFUSAL:${error instanceof Error ? error.message : 'Download validation failed.'}`;
    }
  }
  const state = (globalThis as any).__aegisBrowserRefs as { document: Document; url: string; refs: Map<string, Element>; fingerprints: Map<string, string>; fingerprint: (node: Element) => string } | undefined;
  const node = state?.refs.get(action.ref || '');
  if (!node || state?.document !== document || !node.isConnected) throw new Error('Stale element reference. Observe the page again.');
  const rect = node.getBoundingClientRect(); const style = getComputedStyle(node);
  if (!rect.width || !rect.height || style.display === 'none' || style.visibility === 'hidden') throw new Error('Element is no longer visible.');
  if (node.closest('[disabled],[aria-disabled="true"],[inert]') || /^(password|hidden|file)$/i.test(node.getAttribute('type') || '') || /captcha/i.test(`${node.id} ${node.className} ${node.getAttribute('name')} ${node.getAttribute('aria-label')} ${node.closest('[class*="captcha"],[id*="captcha"]') || ''}`)) throw new Error('Protected or disabled control requires user takeover.');
  if (state?.url !== document.URL || !state?.fingerprint || state.fingerprints.get(action.ref || '') !== state.fingerprint(node)) throw new Error('Stale element meaning. Observe the page again.');
  if (!(node instanceof HTMLElement)) throw new Error('Unsupported element.');
  if (action.kind === 'click') { node.click(); return 'Click dispatched; inspect the next observation for its result.'; }
  if (action.kind === 'fill') {
    if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) || (node instanceof HTMLInputElement && !['text', 'email', 'tel', 'url', 'search', 'number'].includes(node.type)) || node.readOnly) throw new Error('This control cannot be filled.');
    const text = action.text || ''; if (text.length > 4000) throw new Error('Fill text exceeds limit.');
    Object.getOwnPropertyDescriptor(node instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, 'value')!.set!.call(node, text);
    node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true }));
    if (node.value !== text) throw new Error('Page did not retain the supplied value.');
    return 'Field value updated.';
  }
  if (action.kind === 'select') {
    if (!(node instanceof HTMLSelectElement)) throw new Error('Reference is not a select control.');
    const option = Array.from(node.options).find(o => !o.disabled && (o.value === action.text || o.text === action.text));
    if (!option) throw new Error('Select option was not found.');
    node.value = option.value; node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true }));
    if (node.value !== option.value) throw new Error('Page did not retain selected option.'); return 'Option selected.';
  }
  if (action.kind === 'press') {
    const key = action.text === 'Space' ? ' ' : action.text || ''; if (!['Enter', 'Escape', 'Tab', 'ArrowDown', 'ArrowUp', ' '].includes(key)) throw new Error('Unsupported key.');
    node.focus(); const proceed = node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); node.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
    if (!proceed) return 'Keydown canceled by page; no default action performed.';
    if ((key === 'Enter' || key === ' ') && (node.tagName === 'BUTTON' || node instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(node.type))) { node.click(); return 'Button activated; inspect the next observation for its result.'; }
    if (key === 'Enter' && node instanceof HTMLInputElement && node.form) { node.form.requestSubmit(); return 'Form submission requested; inspect the next observation for its result.'; }
    return 'Synthetic key events dispatched; native browser default actions are not guaranteed.';
  }
  throw new Error('Unsupported DOM action.');
}

async function tabFor(session: BrowserSession, exclude?: number) {
  if (session.tabId === undefined) throw new Error('No browser tab selected. Observe or open a page first.');
  const tab = await chrome.tabs.get(session.tabId);
  if (!allowedTab(tab, exclude)) throw new Error('Selected tab is unavailable or protected.'); return tab;
}
async function waitLoaded(tabId: number) {
  for (let attempt = 0; attempt < 40; attempt++) { const tab = await chrome.tabs.get(tabId); if (tab.status === 'complete') return tab; await new Promise(resolve => setTimeout(resolve, 250)); }
  throw new Error('Page loading did not complete within 10 seconds.');
}
function boundedObservation(observation: BrowserObservation): BrowserObservation {
  // The planner receives structural roles and opaque refs only. Tab titles, destinations and
  // page text remain extension-local; explicit navigation targets already exist in the user's
  // own instruction and do not need to be redisclosed from the page.
  observation.title = ''; observation.url = ''; observation.text = '';
  observation.tabs = observation.tabs.slice(0, 20).map(tab => ({ ...tab, title: '', url: '' }));
  observation.pageRoles = (observation.pageRoles || []).filter(role => role === 'login_form').slice(0, 4);
  observation.elements = observation.elements.slice(0, 80).map(element => ({ ...element, label: element.label.slice(0, 120), type: element.type.slice(0, 40), tag: element.tag.slice(0, 30) }));
  while (JSON.stringify(observation).length > 14000) {
    if (observation.elements.length) observation.elements.pop();
    else if (observation.tabs.length) observation.tabs.pop();
    else observation.text = observation.text.slice(0, Math.floor(observation.text.length / 2));
  }
  return observation;
}
export async function observeBrowser(session: BrowserSession, excludeTabId?: number): Promise<BrowserObservation> {
  const tabs = (await chrome.tabs.query({})).filter(tab => allowedTab(tab, excludeTabId));
  if (session.tabId === undefined) session.tabId = (tabs.find(tab => tab.active) || tabs[0])?.id;
  const list = tabs.slice(0, 20).map(tab => ({ tabId: tab.id!, title: (tab.title || '').slice(0, 200), url: tab.url || '' }));
  if (session.tabId === undefined) return session.observation = boundedObservation({ title: '', url: '', text: 'No available web tab. Open a URL first.', elements: [], tabs: list });
  const tab = await tabFor(session, excludeTabId);
  const result = await chrome.scripting.executeScript({ target: { tabId: session.tabId }, world: 'ISOLATED', func: observeDocument });
  if (!result[0]?.result) throw new Error('Could not observe this page.');
  return session.observation = boundedObservation({ tabId: session.tabId, title: (tab.title || '').slice(0, 200), url: tab.url || '', ...result[0].result, tabs: list });
}
export async function executeBrowserAction(action: BrowserAction, session: BrowserSession, excludeTabId?: number, signal?: AbortSignal): Promise<string> {
  const checkAbort = () => { if (signal?.aborted) throw new Error('Browser action canceled.'); };
  checkAbort();
  let message: string;
  if (action.kind === 'observe') { await observeBrowser(session, excludeTabId); return 'Page observed.'; }
  if (['open', 'navigate', 'search'].includes(action.kind)) {
    const url = safeBrowserUrl(action.kind === 'search' ? `https://www.google.com/search?q=${encodeURIComponent((action.text || '').slice(0, 2000))}` : action.url || '');
    if (action.kind === 'open' || session.tabId === undefined) {
      checkAbort();
      // Reuse the user's active fresh tab. This is the expected meaning of "open X" from
      // about:blank and avoids leaving a useless blank tab behind. Nonblank pages still get a
      // new tab for an explicit open action.
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (action.kind === 'open' && active?.id !== undefined && active.id !== excludeTabId &&
          (active.url === 'about:blank' || !active.url)) {
        session.tabId = active.id;
        await chrome.tabs.update(active.id, { url, active: true });
      } else {
        const tab = await chrome.tabs.create({ url, active: true });
        if (tab.id === undefined) throw new Error('Browser did not create a tab.');
        session.tabId = tab.id;
      }
    }
    else { await tabFor(session, excludeTabId); checkAbort(); await chrome.tabs.update(session.tabId, { url }); }
    const loaded = await waitLoaded(session.tabId!); safeBrowserUrl(loaded.url || '');
    message = 'Page loaded.';
  } else if (action.kind === 'switch_tab') {
    if (!Number.isInteger(action.tabId)) throw new Error('A tab ID is required.');
    const target = await tabFor({ tabId: action.tabId }, excludeTabId); checkAbort(); await chrome.tabs.update(target.id!, { active: true }); session.tabId = target.id; message = 'Tab selected.';
  } else {
    const tab = await tabFor(session, excludeTabId); const id = tab.id!; checkAbort();
    if (action.kind === 'close_tab') { if (action.tabId !== undefined && action.tabId !== id) throw new Error('Select the target tab before closing it.'); await chrome.tabs.remove(id); session.tabId = undefined; session.observation = undefined; return 'Selected tab closed.'; }
    if (['back', 'forward', 'reload'].includes(action.kind)) { if (action.kind === 'back') await chrome.tabs.goBack(id); else if (action.kind === 'forward') await chrome.tabs.goForward(id); else await chrome.tabs.reload(id); await waitLoaded(id); message = `${action.kind} completed.`; }
    else {
      if (!['scroll', 'click', 'fill', 'select', 'press', 'download'].includes(action.kind)) throw new Error('Unknown browser action.');
      if (action.kind !== 'scroll' && !session.observation?.elements.some(element => element.ref === action.ref)) throw new Error('Unknown element reference. Observe the page first.');
      // Part D.2: exactly one download per instruction -- checked BEFORE the click, not after.
      if (action.kind === 'download' && (session.downloadsUsed ?? 0) >= 1) {
        throw new Error('Only one download is allowed per instruction; a download already completed this run.');
      }
      let expected = action.kind === 'download' ? session.observation?.elements.find(el => el.ref === action.ref) : undefined;
      if (action.kind === 'download' && !expected?.downloadHref) throw new Error('This element is not a recognised downloadable file link.');
      const result = await chrome.scripting.executeScript({ target: { tabId: id }, world: 'ISOLATED', func: actOnDocument, args: [action] });
      if (typeof result[0]?.result !== 'string') {
        // actOnDocument() throws real, actionable messages ("Stale element reference.",
        // "Element is no longer visible.", etc.) -- chrome.scripting.executeScript does not
        // reject the outer promise for those, it reports them per-frame instead. Surface that
        // when it's actually present.
        const thrown = (result[0] as { error?: unknown } | undefined)?.error;
        const detail = thrown instanceof Error ? thrown.message
          : typeof thrown === 'string' ? thrown
            : thrown && typeof thrown === 'object' && 'message' in thrown && typeof (thrown as { message: unknown }).message === 'string'
              ? (thrown as { message: string }).message : undefined;
        // A click that navigates the page (an <a href>, a submit button) can tear the target
        // frame down, or otherwise leave chrome.scripting.executeScript unable to relay
        // actOnDocument's return value, before that happens -- an unusable result here (empty
        // array, or an entry with no real error attached) means the click most likely WORKED
        // and the page moved on, not that it failed. All the safety checks (staleness,
        // visibility, protected-control) already ran BEFORE node.click() was dispatched, so
        // treat this the same as actOnDocument's own soft-success text for a click, UNLESS a
        // genuine error message came back with it -- that always means a real, reported
        // failure and must still surface as one.
        //
        // 'download' is deliberately EXCLUDED from this tolerance: actOnDocument's download
        // branch never navigates and never throws out of its own try/catch -- it always
        // returns a real string (the href, or a VALIDATION_REFUSAL: message), specifically so
        // an unusable result here can only mean chrome.scripting.executeScript itself failed
        // to relay it, not that the download quietly succeeded. chrome.downloads.download()
        // has not been called yet at this point, so nothing was silently started -- reporting
        // this honestly (and letting the caller retry) is always safe here.
        if (action.kind === 'click' && !detail) {
          message = 'Click dispatched; inspect the next observation for its result.';
        } else {
          throw new Error(detail ? `Browser action failed: ${detail.slice(0, 300)}` : 'Browser action did not return a result.');
        }
      } else {
        message = result[0].result;
      }
      if (action.kind === 'download') {
        let verifiedHref = result[0]?.result;
        if (verifiedHref == null || (typeof verifiedHref === 'string' &&
            verifiedHref.startsWith('VALIDATION_REFUSAL:Stale element reference'))) {
          // Another legitimate observation on the same page can replace the ephemeral ref
          // map while the user is reviewing the download. Re-issue a ref once, but only
          // for the exact filename/type/source they already approved.
          const fresh = await observeBrowser(session, excludeTabId);
          const matches = fresh.elements.filter(el => el.downloadHref === expected!.downloadHref &&
            el.downloadName === expected!.downloadName && el.downloadType === expected!.downloadType);
          if (matches.length !== 1) throw new Error('Confirmed download link changed before execution.');
          expected = matches[0];
          const retry = await chrome.scripting.executeScript({ target: { tabId: id }, world: 'ISOLATED',
            func: actOnDocument, args: [{ ...action, ref: expected.ref }] });
          verifiedHref = retry[0]?.result;
        }
        const issuedHref = expected!.downloadHref!;
        if (typeof verifiedHref === 'string' && verifiedHref.startsWith('VALIDATION_REFUSAL:'))
          throw new Error(verifiedHref.slice('VALIDATION_REFUSAL:'.length, 300));
        if (typeof verifiedHref !== 'string' || !(issuedHref.length === 300
          ? verifiedHref.startsWith(issuedHref) : verifiedHref === issuedHref))
          throw new Error('Download source changed since observation.');
        const url = safeBrowserUrl(verifiedHref);
        checkAbort();
        expected!.downloadHref = url;
        const filename = (expected!.downloadName || '').split(/[\\/]/).pop()!
          .replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 120);
        await chrome.downloads.download(filename ? { url, filename } : { url });
        message = await verifyAndCapDownload(session, expected!);
      }
      else await waitLoaded(id);
    }
  }
  await observeBrowser(session, excludeTabId); return message;
}

/** Part D: after the click, confirm what ACTUALLY started downloading matches the filename
 *  shown at confirmation time -- a relabeled/swapped trigger that survives the DOM fingerprint
 *  check (or a page redirecting the download elsewhere) is caught here and the download is
 *  cancelled rather than silently kept. Never calls chrome.downloads.open -- a completed
 *  download is left exactly as Chrome saved it, never auto-opened or executed. */
async function verifyAndCapDownload(
  session: BrowserSession, expected: { downloadName?: string; downloadHref?: string },
): Promise<string> {
  // Chrome assigns a download a TEMPORARY (often GUID-shaped) filename while it is still being
  // determined/written, and only settles on the real name once the item reaches a terminal
  // state -- comparing too early would refuse every real download as "mismatched". Poll until
  // 'complete'/'interrupted', falling back to whatever is known if the deadline passes first
  // (still checked, just less certain).
  const deadline = Date.now() + 10000;
  let item: chrome.downloads.DownloadItem | undefined;
  while (Date.now() < deadline) {
    const recent = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 5 });
    item = recent.find(d => Date.now() - Date.parse(d.startTime) < 15000);
    if (item && (item.state === 'complete' || item.state === 'interrupted')) break;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  if (!item) throw new Error('No download started -- the click may not have triggered a file download.');
  if (item.state === 'interrupted') throw new Error('Download was interrupted before it completed.');
  // Prefer the SOURCE URL when we have one to compare -- a local save path/filename can be
  // renamed or reassigned by the browser/OS (a de-duplication suffix, or a test harness
  // virtualizing the download path) without that meaning anything went wrong, but the URL the
  // bytes actually came from does not drift that way. Fall back to the filename only when a
  // URL to compare against isn't available on one side or the other.
  const actualUrl = item.finalUrl || item.url || '';
  const expectedHref = expected.downloadHref || '';
  const actualName = (item.filename.split(/[\\/]/).pop() || '').toLowerCase();
  const expectedName = (expected.downloadName || '').toLowerCase();
  let mismatch: string | null = null;
  if (expectedHref && actualUrl) {
    if (actualUrl !== expectedHref) mismatch = `the file that started downloading came from "${actualUrl}", not the confirmed source "${expectedHref}"`;
  } else if (expectedName && actualName && actualName !== expectedName) {
    mismatch = `the file that started downloading ("${actualName}") does not match what was confirmed ("${expectedName}")`;
  }
  if (mismatch) {
    await chrome.downloads.cancel(item.id).catch(() => {});
    throw new Error(`Refused: ${mismatch}.`);
  }
  session.downloadsUsed = (session.downloadsUsed ?? 0) + 1;
  return `Download started: ${actualName || expectedName}.`;
}

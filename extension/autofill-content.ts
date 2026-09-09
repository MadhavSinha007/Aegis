// Injected content script for multi-field autofill. Runs in Chrome's isolated world, reads
// the DOM, and fills values the background hands back. It never calls the network. Separate
// from content.ts (the single shipping-address flow) so that tested path is untouched.
import { classifyField, type FieldSignals } from './autofill-discover';
import type { FieldKind } from './autofill-protocol';

(() => {
  const world = globalThis as typeof globalThis & { __afContentInstalled?: boolean };
  if (world.__afContentInstalled) return;
  world.__afContentInstalled = true;

  type Field = { target: string; fieldKind: FieldKind; node: HTMLInputElement | HTMLTextAreaElement };
  const documentId = crypto.randomUUID();
  let version = 0;
  let observation: { observationId: string; href: string; version: number; fields: Field[] } | undefined;

  const bump = () => { version++; };
  new MutationObserver(bump).observe(document, { subtree: true, childList: true, attributes: true });
  for (const ev of ['input', 'change', 'scroll', 'resize', 'pagehide']) addEventListener(ev, bump, true);

  const labelText = (el: Element): string => {
    const id = (el as HTMLElement).id;
    const parts: string[] = [];
    if (id) {
      const forLabel = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (forLabel?.textContent) parts.push(forLabel.textContent);
    }
    const wrap = el.closest('label');
    if (wrap?.textContent) parts.push(wrap.textContent);
    const aria = el.getAttribute('aria-label');
    if (aria) parts.push(aria);
    return parts.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
  };

  const rendered = (el: HTMLElement): boolean => {
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  function discover(): Field[] {
    const out: Field[] = [];
    const seen = new Set<Element>();
    for (const el of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.disabled || el.readOnly) continue;
      if (!rendered(el)) continue;
      const signals: FieldSignals = {
        tag: el.tagName.toLowerCase() as FieldSignals['tag'],
        type: (el.getAttribute('type') || '').toLowerCase(),
        autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
        name: `${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase(),
        label: labelText(el),
      };
      const fieldKind = classifyField(signals);
      if (!fieldKind) continue;
      out.push({ target: crypto.randomUUID(), fieldKind, node: el });
      if (out.length >= 40) break;
    }
    return out;
  }

  const stateOf = (n: HTMLInputElement | HTMLTextAreaElement) => (n.value === '' ? 'empty' : 'filled') as 'empty' | 'filled';

  function setValue(node: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
    setter.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    try {
      if (message.type === 'AF_OBSERVE') {
        if (!['http:', 'https:'].includes(location.protocol)) throw new Error('Unsupported page');
        const fields = discover();
        if (!fields.length) { respond({ ok: false, reason: 'no-fields' }); return; }
        observation = { observationId: message.observationId, href: location.href, version, fields };
        respond({
          ok: true, documentId, origin: location.origin, version,
          pageKind: document.querySelector('form') ? 'form' : 'unknown',
          controls: fields.map(f => ({ target: f.target, fieldKind: f.fieldKind, state: stateOf(f.node) })),
        });
      } else if (message.type === 'AF_CHECK') {
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        respond({ ok: true, version, origin: location.origin });
      } else if (message.type === 'AF_FILL') {
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        const byTarget = new Map(observation.fields.map(f => [f.target, f]));
        let filled = 0;
        for (const item of message.fills as Array<{ target: string; value: string }>) {
          const field = byTarget.get(item.target);
          if (!field || !field.node.isConnected) continue;
          if (typeof item.value !== 'string' || item.value.length > 400) continue;
          if (field.node.value !== '') continue;                // never overwrite
          setValue(field.node, item.value);
          filled++;
        }
        observation = undefined;                                 // one-use observation
        respond({ ok: true, filled });
      } else if (message.type === 'AF_CANCEL') {
        observation = undefined;
        respond({ ok: true });
      }
    } catch (e) {
      observation = undefined;
      respond({ ok: false, reason: (e as Error)?.message === 'Unsupported page' ? 'unsupported-page' : 'stale' });
    }
  });
})();

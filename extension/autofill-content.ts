// Injected content script for multi-field autofill. Runs in Chrome's isolated world, reads
// the DOM, and fills values the background hands back. It never calls the network. Separate
// from content.ts (the single shipping-address flow) so that tested path is untouched.
import { classifyField, type FieldSignals } from './autofill-discover';
import type { FieldKind } from './autofill-protocol';

(() => {
  const world = globalThis as typeof globalThis & { __afContentInstalled?: boolean };
  if (world.__afContentInstalled) return;
  world.__afContentInstalled = true;

  type Fillable = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  type Field = { target: string; fieldKind: FieldKind; node: Fillable };
  const documentId = crypto.randomUUID();
  let version = 0;
  let observation: { observationId: string; href: string; version: number; fields: Field[] } | undefined;

  const bump = () => { version++; };
  new MutationObserver(bump).observe(document, { subtree: true, childList: true, attributes: true });
  for (const ev of ['input', 'change', 'scroll', 'resize', 'pagehide']) addEventListener(ev, bump, true);

  const idRefText = (ids: string | null): string =>
    (ids || '').split(/\s+/).filter(Boolean)
      .map(id => document.getElementById(id)?.textContent || '').join(' ');

  /** As much human-readable context for a field as the DOM cheaply offers: <label for>,
   *  wrapping <label>, aria-label, aria-labelledby, a nearby heading/legend, and the field's
   *  own preceding text. Covers real forms (and Google Forms view mode) that ship no
   *  autocomplete tokens. */
  const labelText = (el: Element): string => {
    const parts: string[] = [];
    const id = (el as HTMLElement).id;
    if (id) {
      const forLabel = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (forLabel?.textContent) parts.push(forLabel.textContent);
    }
    parts.push(el.closest('label')?.textContent || '');
    parts.push(el.getAttribute('aria-label') || '');
    parts.push(idRefText(el.getAttribute('aria-labelledby')));
    parts.push(idRefText(el.getAttribute('aria-describedby')));

    // Very common real-world pattern: the label sits as a sibling element right before the
    // field (or before the field's wrapper), with no `for=` and not wrapping it. Walk up a
    // couple of ancestors and take the nearest preceding sibling that looks like a label --
    // short text, and NOT itself a container for another form control.
    const looksLikeLabel = (e: Element): boolean => {
      if (e.querySelector('input, select, textarea, button')) return false; // a sibling field, not our label
      const t = (e.textContent || '').trim();
      return t.length > 0 && t.length <= 80;
    };
    let node: Element | null = el;
    let foundSibling = false;
    for (let hop = 0; node && !foundSibling && hop < 3; hop++, node = node.parentElement) {
      let prev = node.previousElementSibling;
      for (let back = 0; prev && back < 3; back++, prev = prev.previousElementSibling) {
        if (looksLikeLabel(prev)) { parts.push((prev.textContent || '').trim()); foundSibling = true; break; }
      }
    }

    // Nearest labelling context: a fieldset legend, or a heading/label inside the closest
    // group-ish container -- list item, form row, question block, table cell/row, and the
    // Bootstrap/Tailwind grid wrappers real forms are built from.
    const group = el.closest(
      'fieldset, li, tr, [role="group"], [role="listitem"], .form-group, .form-field, ' +
      '.field, .form-row, .input-group, .form-control, .mb-3, .question, .row',
    );
    if (group) {
      for (const lbl of group.querySelectorAll('legend, h1, h2, h3, h4, h5, h6, [role="heading"], label, .label, .field-label, .control-label')) {
        const t = (lbl.textContent || '').trim();
        if (t && t.length <= 80) { parts.push(t); break; }
      }
    }

    // Table layout: `<tr><td>Mobile Number</td><td><input></td></tr>`. Walk from the field's
    // own cell to preceding cells in the same row and take the first with plain text.
    const cell = el.closest('td, th');
    if (cell) {
      for (let sib = cell.previousElementSibling, n = 0; sib && n < 3; sib = sib.previousElementSibling, n++) {
        if (sib.querySelector('input, select, textarea')) continue;
        const t = (sib.textContent || '').trim();
        if (t && t.length <= 80) { parts.push(t); break; }
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 400);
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
    for (const el of document.querySelectorAll<Fillable>('input, textarea, select')) {
      if (seen.has(el)) continue;
      seen.add(el);
      if (el.disabled || (el as HTMLInputElement).readOnly) continue;
      if (el instanceof HTMLSelectElement && el.multiple) continue;
      if (!rendered(el)) continue;
      const signals: FieldSignals = {
        tag: el.tagName.toLowerCase() as FieldSignals['tag'],
        type: (el.getAttribute('type') || '').toLowerCase(),
        autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
        name: `${el.getAttribute('name') || ''} ${el.id || ''}`.toLowerCase(),
        label: labelText(el),
        placeholder: `${el.getAttribute('placeholder') || ''} ${el.getAttribute('title') || ''}`.toLowerCase(),
      };
      const fieldKind = classifyField(signals);
      if (!fieldKind) continue;
      out.push({ target: crypto.randomUUID(), fieldKind, node: el });
      if (out.length >= 40) break;
    }
    return out;
  }

  const isEmpty = (n: Fillable): boolean => {
    if (n instanceof HTMLSelectElement) return n.selectedIndex <= 0 || n.value === '';
    return n.value === '';
  };
  const stateOf = (n: Fillable) => (isEmpty(n) ? 'empty' : 'filled') as 'empty' | 'filled';

  function setValue(node: Fillable, value: string): boolean {
    if (node instanceof HTMLSelectElement) {
      const want = value.trim().toLowerCase();
      const option = [...node.options].find(o =>
        o.value.toLowerCase() === want || o.text.trim().toLowerCase() === want ||
        o.text.trim().toLowerCase().startsWith(want) || want.startsWith(o.text.trim().toLowerCase()));
      if (!option) return false;
      node.value = option.value;
      node.dispatchEvent(new Event('input', { bubbles: true }));
      node.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }
    const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
    setter.call(node, value);
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return;
    try {
      if (message.type === 'AF_OBSERVE') {
        if (!['http:', 'https:', 'file:'].includes(location.protocol)) throw new Error('Unsupported page');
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
          if (!isEmpty(field.node)) continue;                   // never overwrite
          if (setValue(field.node, item.value)) filled++;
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

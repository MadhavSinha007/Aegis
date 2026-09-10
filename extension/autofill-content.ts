// Injected content script for multi-field autofill. Runs in Chrome's isolated world, reads
// the DOM, and fills values the background hands back. It never calls the network. Separate
// from content.ts (the single shipping-address flow) so that tested path is untouched.
import { classifyField, type FieldSignals } from './autofill-discover';
import { REF_FOR_KIND, type FieldKind } from './autofill-protocol';
import { fingerprintElement, visibilityReport, formActionOrigin } from './field-fingerprint';
import { validateActionPlan, type FieldFingerprint, type ValidationContext } from './local-validator';
import type { SensitivityKind } from './field-signals';
import { buildSchemaAFromAutofill, type DiscoveredField } from './schema-a-from-autofill';

(() => {
  const world = globalThis as typeof globalThis & { __afContentInstalled?: boolean };
  if (world.__afContentInstalled) return;
  world.__afContentInstalled = true;

  type Fillable = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  type Field = { target: string; fieldKind: FieldKind; node: Fillable; fingerprint: FieldFingerprint };
  const documentId = crypto.randomUUID();
  let version = 0;
  let observation: { observationId: string; scanId: string; href: string; version: number; fields: Field[] } | undefined;

  // ValueRef -> the kind it stands for. The validator uses this to enforce kind-match; an
  // identity handle must never enter a field that resolved to an incompatible kind.
  const KIND_FOR_REF: Record<string, SensitivityKind> = Object.fromEntries(
    Object.entries(REF_FOR_KIND).map(([k, v]) => [v, k as SensitivityKind]),
  );
  // Extra handles the single-field flow / a future planner may use, mapped to their kind.
  const EXTRA_REF_KIND: Record<string, SensitivityKind> = {
    ADDRESS_1: 'address-line1', AADHAAR_1: 'aadhaar', PAN_1: 'pan', PASSPORT_1: 'passport',
    CARD_1: 'card-number', CVV_1: 'cvv', PASSWORD_1: 'password', OTP_1: 'otp',
  };
  const valueRefKind = (vr: string): SensitivityKind | 'unknown' =>
    KIND_FOR_REF[vr] ?? EXTRA_REF_KIND[vr] ?? 'unknown';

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
      const target = crypto.randomUUID();
      out.push({ target, fieldKind, node: el, fingerprint: fingerprintElement(el, target) });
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
        observation = { observationId: message.observationId, scanId: message.observationId, href: location.href, version, fields };
        respond({
          ok: true, documentId, origin: location.origin, version,
          pageKind: document.querySelector('form') ? 'form' : 'unknown',
          controls: fields.map(f => ({ target: f.target, fieldKind: f.fieldKind, state: stateOf(f.node) })),
        });
      } else if (message.type === 'AF_CHECK') {
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        respond({ ok: true, version, origin: location.origin });
      } else if (message.type === 'AF_SCHEMA_A') {
        // Build the contract Schema A SanitizedContext from the CURRENT observation, keyed by
        // the same `target` refs the fingerprint map uses -- so a Schema B action's `ref`
        // resolves to a real element at AF_FILL time. availableKinds says which kinds have a
        // stored value (has_local_value); it never carries the value.
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        const have = new Set<string>(message.availableKinds ?? []);
        const targetForm = observation.fields[0]?.node.closest('form') ?? null;
        const vh = innerHeight, vw = innerWidth;
        const discovered: DiscoveredField[] = observation.fields.map(f => {
          const r = f.node.getBoundingClientRect();
          return {
            ref: f.target,
            kind: f.fieldKind,
            state: stateOf(f.node),
            hasLocalValue: have.has(f.fieldKind),
            inTargetForm: !!(targetForm && targetForm.contains(f.node)) || (!targetForm && !!f.node.closest('form')),
            inViewport: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw,
          };
        });
        const built = buildSchemaAFromAutofill(
          discovered, message.observationId, document.querySelector('form') ? 'same_origin_form' : 'unknown',
        );
        respond({ ok: true, context: built.context, reasoning: built.reasoning });
      } else if (message.type === 'AF_FILL') {
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        const obs = observation;
        const byTarget = new Map(obs.fields.map(f => [f.target, f]));
        const fills = message.fills as Array<{ target: string; valueRef: string; value: string }>;

        // --- LOCAL VALIDATOR: every proposed fill passes this on-device gate before any
        // DOM write. It does not trust the plan; refs, fingerprints, visibility, form
        // destination, kind and sensitivity are all re-checked here.
        const fingerprints: Record<string, FieldFingerprint> = {};
        const live: Record<string, FieldFingerprint | null> = {};
        const visibility: Record<string, ReturnType<typeof visibilityReport>> = {};
        const formActionOriginByRef: Record<string, string | null> = {};
        for (const item of fills) {
          const field = byTarget.get(item.target);
          fingerprints[item.target] = field?.fingerprint ?? {
            ref: item.target, tag: '', type: '', nameAttr: '', formPath: '', rect: [0, 0, 0, 0],
            kind: 'unknown', sensitivity: 'high',
          };
          if (field && field.node.isConnected) {
            live[item.target] = fingerprintElement(field.node, item.target);
            visibility[item.target] = visibilityReport(field.node);
            formActionOriginByRef[item.target] = formActionOrigin(field.node);
          } else {
            live[item.target] = null;
          }
        }
        const vctx: ValidationContext = {
          scanId: message.scanId ?? obs.scanId,
          pageOrigin: location.origin,
          fingerprints, live, visibility, formActionOrigin: formActionOriginByRef,
          valueRefKind,
          // In the AUTOFILL flow the user typed each value into the popup and clicked
          // "Fill this page" -- that IS the per-field confirmation for HIGH and CRITICAL.
          // (The single-field /plan flow is different -- there the popup owns this set.)
          confirmedHighOrigins: new Set<string>([location.origin, ...(message.confirmedHighOrigins ?? [])]),
        };
        const plan = {
          schema_version: '1.2.1' as const,
          actions: fills.map(f => ({ type: 'fill' as const, ref: f.target, value_ref: f.valueRef, rationale: '' })),
        };
        const verdict = validateActionPlan(plan, vctx.scanId, vctx);
        // Allowed outright, OR refused ONLY by a confirmation gate (the user already confirmed
        // by typing the value + clicking Fill). A hard refusal -- visibility, kind-mismatch,
        // reference-integrity, scope-binding, never-autofill, cross-origin-high -- still blocks.
        const CONFIRM_GATES = new Set(['sensitivity-ceiling', 'critical-confirm']);
        const fillable = new Set(verdict.allow.map(a => a.ref));
        for (const r of verdict.refuse) {
          if (r.refusals.every(x => CONFIRM_GATES.has(x.check))) fillable.add(r.action.ref);
        }

        let filled = 0;
        for (const item of fills) {
          if (!fillable.has(item.target)) continue;
          const field = byTarget.get(item.target);
          if (!field || !field.node.isConnected) continue;
          if (typeof item.value !== 'string' || item.value.length > 400) continue;
          if (!isEmpty(field.node)) continue;                   // never overwrite
          if (setValue(field.node, item.value)) filled++;
        }
        observation = undefined;                                 // one-use observation
        // Only surface refusals that ACTUALLY blocked a fill (hard refusals), not the
        // confirmation gates the user already satisfied.
        const blocking = verdict.refuse
          .filter(r => !r.refusals.every(x => CONFIRM_GATES.has(x.check)))
          .flatMap(r => r.refusals);
        respond({ ok: true, filled, refusals: blocking });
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

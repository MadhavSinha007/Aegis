// Injected content script for multi-field autofill. Runs in Chrome's isolated world, reads
// the DOM, and fills values the background hands back. It never calls the network. Separate
// from content.ts (the single shipping-address flow) so that tested path is untouched.
import { classifyField, type FieldSignals } from './autofill-discover';
import { REF_FOR_KIND, type FieldKind } from './autofill-protocol';
import { fingerprintElement, visibilityReport, formActionOrigin } from './field-fingerprint';
import { validateActionPlan, type FieldFingerprint, type ValidationContext } from './local-validator';
import { resolveFieldKind, type SensitivityKind } from './field-signals';
import { buildSchemaAFromAutofill, type DiscoveredField } from './schema-a-from-autofill';
import { matchOrgText, normalizeOrgPolicy, removedContentPolicy, type OrgPolicy, type OrgSeverity } from './org-policy';

(() => {
  const world = globalThis as typeof globalThis & { __afContentInstalled?: boolean };
  if (world.__afContentInstalled) return;
  world.__afContentInstalled = true;

  type Fillable = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  // Password/username are deliberately the ONLY two cascade-only kinds promoted to a real,
  // fillable Field entry (see discover() below) -- the login-credential exception documented
  // in schema-a-from-autofill.ts. No other CRITICAL kind (Aadhaar, card number, etc.) is
  // discovered by this classifier.
  type Field = { target: string; fieldKind: FieldKind | 'password' | 'username'; node: Fillable; fingerprint: FieldFingerprint };
  type Exclusions = { embeddedImagesRemoved: number; categories: Array<{ category: string; policy: 'remove'; severity: OrgSeverity }> };
  // A clickable target (button / submit input / link / role=button) -- NOT a FieldKind (a
  // click target isn't "a kind of value field"), so it's a separate discovery list sharing
  // only the fingerprint/target-ref mechanism fields already use.
  type Clickable = { target: string; node: Element; fingerprint: FieldFingerprint; isSubmit: boolean };
  const documentId = crypto.randomUUID();
  let version = 0;
  let observation: {
    observationId: string; scanId: string; href: string; version: number;
    fields: Field[]; clickables: Clickable[]; exclusions: Exclusions;
  } | undefined;

  // ValueRef -> the kind it stands for. The validator uses this to enforce kind-match; an
  // identity handle must never enter a field that resolved to an incompatible kind.
  const KIND_FOR_REF: Record<string, SensitivityKind> = Object.fromEntries(
    Object.entries(REF_FOR_KIND).map(([k, v]) => [v, k as SensitivityKind]),
  );
  // Extra handles the single-field flow / a future planner may use, mapped to their kind.
  const EXTRA_REF_KIND: Record<string, SensitivityKind> = {
    ADDRESS_1: 'address-line1', AADHAAR_1: 'aadhaar', PAN_1: 'pan', PASSPORT_1: 'passport',
    CARD_1: 'card-number', CVV_1: 'cvv', PASSWORD_1: 'password', OTP_1: 'otp',
    USERNAME_1: 'username',
  };
  const valueRefKind = (vr: string): SensitivityKind | 'unknown' =>
    KIND_FOR_REF[vr] ?? EXTRA_REF_KIND[vr] ?? 'unknown';

  const bump = () => { version++; };
  // SSO pages update timers, telemetry and other DOM outside the login form while the
  // local vision/planner runs. Only mutations that can change an issued field/click ref
  // invalidate it. Ancestor attribute changes still count (visibility or form scope may
  // change), as do changes inside a form containing an issued ref.
  new MutationObserver(records => {
    const issued = observation ? [...observation.fields.map(f => f.node), ...observation.clickables.map(c => c.node)] : [];
    if (!issued.length) return;
    for (const record of records) {
      const target = record.target as Node;
      const relevant = issued.some(node => {
        const form = node.closest('form');
        if (record.type === 'attributes') return target === node || target.contains(node) || node.contains(target) || !!form?.contains(target);
        if (node.contains(target) || !!form?.contains(target)) return true;
        // A childList mutation on <body>/<html> only matters if the changed subtree
        // actually contained an issued ref/form; unrelated page widgets are ignored.
        return [...record.addedNodes, ...record.removedNodes].some(changed =>
          changed === node || changed.contains(node) || !!(form && changed.contains(form)));
      });
      if (relevant) { bump(); return; }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true });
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

  /** `fields`: what this vault-based flow can actually fill (the narrow personal-data
   *  FieldKind taxonomy). `unfillableEmptyKinds`: broader kinds the SAME cascade used
   *  elsewhere (field-signals.ts's resolveFieldKind -- password/username/otp/etc, and
   *  whatever an org-defined category later adds) recognises on an EMPTY control this
   *  taxonomy rejects -- reporting only, so a "what's missing" message can name a detected
   *  password/username field instead of pretending the page has no fields at all. */
  function discover(policy: OrgPolicy): { fields: Field[]; unfillableEmptyKinds: string[]; exclusions: Exclusions } {
    const out: Field[] = [];
    const extraKinds = new Set<string>();
    const seen = new Set<Element>();
    for (const el of document.querySelectorAll<Fillable>('input, textarea, select')) {
      if (seen.has(el)) continue;
      seen.add(el);
      // One misbehaving element (unusual ARIA nesting, a form/label structure the accessible-
      // name walk doesn't expect, etc.) must not abort the ENTIRE scan -- a real page with 50
      // ordinary fields and one exotic one should still yield the 50, not zero. Observed in
      // practice: a single throwing element turned "no fields matched" into "the page could
      // not be read" for the whole page. Skip just that element, keep going.
      try {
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
        // Organization regexes inspect this bounded string only inside the content script.
        // The candidate value helps detect coordinates in unlabeled fields, but is never
        // copied into controls, Schema A, audit output, or a network request.
        const orgMatch = matchOrgText(`${signals.name} ${signals.label} ${signals.placeholder} ${el.value}`, policy);
        const fieldKind = orgMatch ? (orgMatch.id === 'coordinates' ? 'coordinate' : 'org-defined') : classifyField(signals);
        if (fieldKind) {
          const target = crypto.randomUUID();
          const sensitivity = orgMatch?.severity === 'critical' ? 'critical' : orgMatch?.severity === 'low' ? 'low' : 'high';
          out.push({ target, fieldKind, node: el, fingerprint: fingerprintElement(el, target,
            orgMatch ? { kind: fieldKind, sensitivity } : undefined) });
          if (out.length >= 40) break;
          continue;
        }
        // Not fillable through the narrow personal-data taxonomy (otp/aadhaar/card-number/etc
        // are deliberately excluded above -- this vault has no slot for them). The broader
        // cascade (the SAME resolveFieldKind fingerprintElement() already uses) may still
        // recognise this element.
        const cascade = resolveFieldKind({
          tag: signals.tag, type: signals.type, autocomplete: signals.autocomplete,
          nameId: signals.name, accessibleName: signals.label, accessibleNameCrossedBoundary: false,
          placeholder: signals.placeholder, visualLabel: '', authorMarked: false,
        }).kind;
        if (cascade === 'password' || cascade === 'username') {
          // The one deliberate exception: a login credential IS a real, fillable Schema-A
          // candidate for the reference-resolved login flow -- never a raw value, only ever
          // the enum kind + has_local_value + (at fill time) a value_ref handle the on-device
          // validator resolves. Every other CRITICAL/cascade-only kind stays report-only below.
          const target = crypto.randomUUID();
          out.push({ target, fieldKind: cascade, node: el, fingerprint: fingerprintElement(el, target) });
          if (out.length >= 40) break;
          continue;
        }
        // Still worth NAMING in a "what's missing" report if it is empty and the cascade
        // recognised SOME kind that just isn't one this vault can ever fill (e.g. an OTP box).
        if (isEmpty(el as Fillable) && cascade !== 'unknown') extraKinds.add(cascade);
      } catch { /* skip this one element; the scan continues */ }
    }
    const imagePolicy = removedContentPolicy('image/*', policy);
    let embeddedImagesRemoved = 0;
    if (imagePolicy) {
      for (const image of document.querySelectorAll<HTMLElement>('img, input[type="image"], svg image')) {
        const rect = image.getBoundingClientRect();
        const uiChrome = image.getAttribute('aria-hidden') === 'true' || image.getAttribute('role') === 'presentation' ||
          image.hasAttribute('data-aegis-ui-chrome') || (rect.width > 0 && rect.height > 0 && rect.width <= 32 && rect.height <= 32);
        if (!uiChrome) embeddedImagesRemoved++;
      }
    }
    return {
      fields: out, unfillableEmptyKinds: [...extraKinds],
      exclusions: { embeddedImagesRemoved, categories: imagePolicy && embeddedImagesRemoved ? [imagePolicy] : [] },
    };
  }

  const SUBMIT_SELECTOR = 'button[type="submit"], input[type="submit"], form button:not([type]), form input[type="image"]';
  const CLICKABLE_SELECTOR = `${SUBMIT_SELECTOR}, button, a[href], [role="button"]`;

  /** Discovers clickable targets (buttons, submit controls, links, role=button) the SAME way
   *  discover() finds fields -- one opaque ref + fingerprint per element, capped, visible-only.
   *  `isSubmit` marks the subset that actually triggers form submission (a real <button
   *  type=submit>/<input type=submit>, or a submit-shaped unlabeled button inside a form) --
   *  that subset alone is eligible for the `submit` action type; every clickable is eligible
   *  for `click`. A submit control is BOTH clickable and a submit target -- the planner picks
   *  which action type to propose, and the validator's submit-confirm gate (#8) applies only
   *  when the action's own type is 'submit'. */
  function discoverClickables(): Clickable[] {
    const out: Clickable[] = [];
    const seen = new Set<Element>();
    const submitEls = new Set(document.querySelectorAll(SUBMIT_SELECTOR));
    for (const el of document.querySelectorAll(CLICKABLE_SELECTOR)) {
      if (seen.has(el)) continue;
      seen.add(el);
      // Same reasoning as discover() above: one throwing element must not blank the whole scan.
      try {
        if ((el as HTMLButtonElement).disabled) continue;
        if (!(el instanceof HTMLElement) || !rendered(el)) continue;
        const target = crypto.randomUUID();
        out.push({ target, node: el, fingerprint: fingerprintElement(el, target), isSubmit: submitEls.has(el) });
        if (out.length >= 40) break;
      } catch { /* skip this one element; the scan continues */ }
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
        const policy = normalizeOrgPolicy(message.orgPolicy);
        const { fields, unfillableEmptyKinds, exclusions } = discover(policy);
        const clickables = discoverClickables();
        if (!fields.length && !clickables.length &&
            !(message.intent === 'inspect' && exclusions.embeddedImagesRemoved > 0)) {
          respond({ ok: false, reason: 'no-fields' }); return;
        }
        observation = { observationId: message.observationId, scanId: message.observationId, href: location.href, version, fields, clickables, exclusions };
        respond({
          ok: true, documentId, origin: location.origin, version,
          pageKind: document.querySelector('form') ? 'form' : 'unknown',
          controls: fields.map(f => ({ target: f.target, fieldKind: f.fieldKind, state: stateOf(f.node) })),
          clickables: clickables.map(c => ({ target: c.target, isSubmit: c.isSubmit, label: (c.node.textContent || '').trim().slice(0, 80) })),
          unfillableEmptyKinds,
          exclusions,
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
        // Local-display-only positions, never part of the SanitizedContext/planner boundary:
        // each field's already-computed getBoundingClientRect() (read for inViewport just
        // below either way), expressed as a fraction of the viewport so the "Privacy proof"
        // report can draw an overlay on the captured screenshot without a device-pixel-ratio
        // conversion (the screenshot covers the same visible area, so percentage-of-viewport
        // lines up with percentage-of-image regardless of DPR).
        const fieldBoxes: Array<{ ref: string; kind: string; sensitivity: string;
          box: { xPct: number; yPct: number; wPct: number; hPct: number } }> = [];
        const discovered: DiscoveredField[] = observation.fields.map(f => {
          const r = f.node.getBoundingClientRect();
          fieldBoxes.push({ ref: f.target, kind: f.fieldKind, sensitivity: f.fingerprint.sensitivity,
            box: { xPct: r.left / vw, yPct: r.top / vh, wPct: r.width / vw, hPct: r.height / vh } });
          return {
            ref: f.target,
            kind: f.fieldKind,
            state: stateOf(f.node),
            hasLocalValue: have.has(f.fieldKind),
            sensitivity: f.fingerprint.sensitivity,
            inTargetForm: !!(targetForm && targetForm.contains(f.node)) || (!targetForm && !!f.node.closest('form')),
            inViewport: r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw,
          };
        });
        const built = buildSchemaAFromAutofill(
          discovered, message.observationId, document.querySelector('form') ? 'same_origin_form' : 'unknown',
        );
        respond({ ok: true, context: built.context, reasoning: built.reasoning, exclusions: observation.exclusions, fieldBoxes });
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
            live[item.target] = fingerprintElement(field.node, item.target, {
              kind: field.fingerprint.kind, sensitivity: field.fingerprint.sensitivity,
            });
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
          // AF_FILL never carries navigate/submit actions (those are AF_CLICK/AF_SUBMIT/the
          // background's navigate handling) -- these three are always empty here.
          confirmedNavigationUrls: new Set<string>(),
          allowlistedNavigationUrls: new Set<string>(),
          confirmedSubmitRefs: new Set<string>(),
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
        const filledValueRefs: string[] = [];
        for (const item of fills) {
          if (!fillable.has(item.target)) continue;
          const field = byTarget.get(item.target);
          if (!field || !field.node.isConnected) continue;
          if (typeof item.value !== 'string' || item.value.length > 400) continue;
          if (!isEmpty(field.node)) continue;                   // never overwrite
          if (setValue(field.node, item.value)) { filled++; filledValueRefs.push(item.valueRef); }
        }
        observation = undefined;                                 // one-use observation
        // Only surface refusals that ACTUALLY blocked a fill (hard refusals), not the
        // confirmation gates the user already satisfied.
        const blocking = verdict.refuse
          .filter(r => !r.refusals.every(x => CONFIRM_GATES.has(x.check)))
          .flatMap(r => r.refusals);
        respond({ ok: true, filled, filledValueRefs, refusals: blocking });
      } else if (message.type === 'AF_CLICK' || message.type === 'AF_SUBMIT') {
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        const obs = observation;
        const target = message.target as string;
        const clickable = obs.clickables.find(c => c.target === target);
        const isSubmitAction = message.type === 'AF_SUBMIT';

        const fingerprints: Record<string, FieldFingerprint> = {
          [target]: clickable?.fingerprint ?? {
            ref: target, tag: '', type: '', nameAttr: '', formPath: '', rect: [0, 0, 0, 0],
            kind: 'unknown', sensitivity: 'high',
          },
        };
        const live: Record<string, FieldFingerprint | null> = {};
        const visibility: Record<string, ReturnType<typeof visibilityReport>> = {};
        const formActionOriginByRef: Record<string, string | null> = {};
        if (clickable && clickable.node.isConnected) {
          live[target] = fingerprintElement(clickable.node, target);
          visibility[target] = visibilityReport(clickable.node);
          formActionOriginByRef[target] = formActionOrigin(clickable.node);
        } else {
          live[target] = null;
        }
        const vctx: ValidationContext = {
          scanId: message.scanId ?? obs.scanId,
          pageOrigin: location.origin,
          fingerprints, live, visibility, formActionOrigin: formActionOriginByRef,
          valueRefKind,
          confirmedHighOrigins: new Set<string>(message.confirmedHighOrigins ?? []),
          confirmedNavigationUrls: new Set<string>(),
          allowlistedNavigationUrls: new Set<string>(),
          // A caller who already showed the user this SPECIFIC click/submit's confirmation
          // dialog (Confirm mode every time; Plan-approve/Bypass only when the validator's own
          // checks demanded one, e.g. this being a submit-confirm gate) passes the target ref
          // here. An unconfirmed target hits check #8 (submit) or simply proceeds (click has
          // no confirmation gate of its own beyond the shared ones fill targets also face).
          confirmedSubmitRefs: new Set<string>(message.confirmedSubmit ? [target] : []),
        };
        const actionType: 'submit' | 'click' = isSubmitAction ? 'submit' : 'click';
        const plan = {
          schema_version: '1.2.1' as const,
          actions: [{ type: actionType, ref: target, value_ref: null, rationale: '' }],
        };
        const verdict = validateActionPlan(plan, vctx.scanId, vctx);

        if (verdict.refuse.length) {
          respond({ ok: true, executed: false, refusals: verdict.refuse.flatMap(r => r.refusals) });
          return;
        }
        if (!clickable || !clickable.node.isConnected) {
          respond({ ok: true, executed: false, refusals: [{ check: 'reference-integrity', ref: target, reason: 'click target is gone' }] });
          return;
        }
        if (isSubmitAction) {
          const form = (clickable.node as HTMLElement).closest('form') ?? (clickable.node as HTMLButtonElement).form;
          if (form && typeof form.requestSubmit === 'function') form.requestSubmit(clickable.node as HTMLElement as HTMLButtonElement);
          else if (form) form.submit();
          else (clickable.node as HTMLElement).click();
        } else {
          (clickable.node as HTMLElement).click();
        }
        respond({ ok: true, executed: true, refusals: [] });
      } else if (message.type === 'AF_VALIDATE') {
        // Validate-only: an MCP-connected agent's "propose_action" tool needs to know whether
        // a fill/click/submit plan WOULD be allowed before anything executes, without consuming
        // the one-use observation (unlike AF_FILL/AF_CLICK, this never writes to the DOM and
        // never clears `observation` -- a later AF_FILL/AF_CLICK/AF_VALIDATE call against the
        // same observationId still works). Reuses validateActionPlan() -- the exact same
        // function AF_FILL and AF_CLICK already call -- completely unchanged: an MCP caller is
        // validated by the identical on-device gate Qwen's proposals already go through, with
        // zero additional trust. Navigate actions are not included here (they carry no DOM ref
        // to fingerprint) -- agent-actions.ts's runAgentPlan applies the same
        // destination-bound-navigation check for those, exactly as it already does for chat.
        if (!observation || observation.observationId !== message.observationId ||
            observation.href !== location.href || observation.version !== version) throw new Error('Stale observation');
        const obs = observation;
        const byTarget = new Map(obs.fields.map(f => [f.target, f]));
        const byClickable = new Map(obs.clickables.map(c => [c.target, c]));
        const actions = message.actions as Array<{ type: 'fill' | 'click' | 'submit'; ref: string; value_ref: string | null; rationale: string }>;

        const fingerprints: Record<string, FieldFingerprint> = {};
        const live: Record<string, FieldFingerprint | null> = {};
        const visibility: Record<string, ReturnType<typeof visibilityReport>> = {};
        const formActionOriginByRef: Record<string, string | null> = {};
        for (const a of actions) {
          const field = byTarget.get(a.ref);
          const clickable = byClickable.get(a.ref);
          const node = field?.node ?? clickable?.node;
          fingerprints[a.ref] = field?.fingerprint ?? clickable?.fingerprint ?? {
            ref: a.ref, tag: '', type: '', nameAttr: '', formPath: '', rect: [0, 0, 0, 0],
            kind: 'unknown', sensitivity: 'high',
          };
          if (node && node.isConnected) {
            live[a.ref] = fingerprintElement(node, a.ref, field ? { kind: field.fingerprint.kind, sensitivity: field.fingerprint.sensitivity } : undefined);
            visibility[a.ref] = visibilityReport(node);
            formActionOriginByRef[a.ref] = formActionOrigin(node);
          } else {
            live[a.ref] = null;
          }
        }
        const vctx: ValidationContext = {
          scanId: message.scanId ?? obs.scanId,
          pageOrigin: location.origin,
          fingerprints, live, visibility, formActionOrigin: formActionOriginByRef,
          valueRefKind,
          confirmedHighOrigins: new Set<string>(message.confirmedHighOrigins ?? []),
          confirmedNavigationUrls: new Set<string>(),
          allowlistedNavigationUrls: new Set<string>(),
          confirmedSubmitRefs: new Set<string>(message.confirmedSubmitRefs ?? []),
        };
        const plan = { schema_version: '1.2.1' as const, actions };
        const verdict = validateActionPlan(plan, vctx.scanId, vctx);
        respond({
          ok: true,
          allow: verdict.allow.map(a => a.ref),
          refuse: verdict.refuse.map(r => ({ ref: r.action.ref, refusals: r.refusals })),
        });
      } else if (message.type === 'AF_CANCEL') {
        observation = undefined;
        respond({ ok: true });
      }
    } catch (e) {
      observation = undefined;
      // Diagnostic aid: the background/UI layer folds every non-'no-fields' AF_OBSERVE failure
      // into one generic "the page could not be read" message -- `detail` carries the real
      // thrown error message through so it is visible in the UI and in this page's own
      // DevTools console, instead of only the opaque reason code.
      const msg = (e as Error)?.message || String(e);
      // Staleness is an expected, fail-closed response to a changing page. Logging it as an
      // unhandled content-script error makes Chrome's extension Errors page light up even
      // though the background retries or stops safely.
      if (msg !== 'Stale observation') console.error('[Aegis] content-script handler failed:', e);
      respond({ ok: false, reason: msg === 'Unsupported page' ? 'unsupported-page' : 'stale', detail: msg });
    }
  });
})();

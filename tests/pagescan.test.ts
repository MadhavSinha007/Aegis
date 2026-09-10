import { describe, expect, it } from 'vitest';
import { clampRect, pixelBudgetPct, r2, sensitivityOf, cap, toScanSummary } from '../extension/pagescan-core';
import { envelope, ok, fail, OP, PROTOCOL_VERSION, type PageSnapshot } from '../extension/agent-protocol';

describe('pagescan-core', () => {
  it('r2 rounds to two decimals', () => {
    expect(r2(1.23456)).toBe(1.23);
    expect(r2(10)).toBe(10);
  });

  it('clampRect keeps a rect inside the viewport', () => {
    expect(clampRect({ x: -10, y: -5, w: 100, h: 50 }, 200, 200)).toEqual({ x: 0, y: 0, w: 90, h: 45 });
    expect(clampRect({ x: 150, y: 150, w: 100, h: 100 }, 200, 200)).toEqual({ x: 150, y: 150, w: 50, h: 50 });
    const off = clampRect({ x: 500, y: 500, w: 20, h: 20 }, 200, 200);
    expect(off.w).toBe(0);
    expect(off.h).toBe(0);
  });

  it('pixelBudgetPct is a clamped percentage', () => {
    expect(pixelBudgetPct(0, 1000)).toBe(0);
    expect(pixelBudgetPct(50, 1000)).toBe(5);
    expect(pixelBudgetPct(5000, 1000)).toBe(100);
    expect(pixelBudgetPct(10, 0)).toBe(0);
  });

  it('cap trims whitespace and truncates with an ellipsis', () => {
    expect(cap('  hello   world  ')).toBe('hello world');
    expect(cap('abcdef', 3)).toBe('abc…');
  });

  describe('sensitivityOf (layered engine)', () => {
    const base = { tag: 'input', type: 'text', autocomplete: '', nameAttr: '', label: '', placeholder: '', authorMarked: false };

    it('flags password inputs CRITICAL', () => {
      const d = sensitivityOf({ ...base, type: 'password' });
      expect(d.level).toBe('critical');
      expect(d.decision.kind.kind).toBe('password');
    });

    it('flags payment autocomplete and credential name attrs CRITICAL', () => {
      expect(sensitivityOf({ ...base, autocomplete: 'cc-number' }).level).toBe('critical');
      expect(sensitivityOf({ ...base, nameAttr: 'user_otp' }).level).toBe('critical');
      // author-marked forces HIGH minimum (not necessarily critical)
      expect(['high', 'critical']).toContain(sensitivityOf({ ...base, authorMarked: true }).level);
    });

    it('address autocomplete resolves via Tier 1; address parts are HIGH', () => {
      const s = sensitivityOf({ ...base, autocomplete: 'street-address' });
      expect(s.level).toBe('high');
      expect(s.decision.kind.tier).toBe(1);
      expect(s.decision.kind.source).toBe('autocomplete');
      expect(sensitivityOf({ ...base, type: 'email' }).level).toBe('high');
    });

    it('identifying PII fields (email/mobile/name/DOB/city) are HIGH by label', () => {
      expect(sensitivityOf({ ...base, label: 'email address' }).level).toBe('high');
      expect(sensitivityOf({ ...base, placeholder: 'name@mail.com' }).level).toBe('high');
      expect(sensitivityOf({ ...base, label: 'mobile number', placeholder: '10-digit number' }).level).toBe('high');
      expect(sensitivityOf({ ...base, label: "father's name" }).level).toBe('high');
      expect(sensitivityOf({ ...base, label: 'date of birth' }).level).toBe('high');
      expect(sensitivityOf({ ...base, nameAttr: 'txtcity' }).level).toBe('high');
    });

    it('identity numbers are CRITICAL by label (English + regional)', () => {
      expect(sensitivityOf({ ...base, label: 'Aadhaar number' }).level).toBe('critical');
      expect(sensitivityOf({ ...base, label: 'PAN Card' }).level).toBe('critical');
      expect(sensitivityOf({ ...base, placeholder: 'Passport No.' }).level).toBe('critical');
      expect(sensitivityOf({ ...base, label: 'आधार संख्या' }).level).toBe('critical');
      expect(sensitivityOf({ ...base, label: 'ஆதார்' }).level).toBe('critical');       // Tamil
      expect(sensitivityOf({ ...base, label: 'আধার নম্বর' }).level).toBe('critical');   // Bengali
    });

    it('an UNRESOLVED field defaults to HIGH (fail-safe) with a floor contributor', () => {
      const d = sensitivityOf(base);
      expect(d.level).toBe('high');
      expect(d.decision.kind.kind).toBe('unknown');
      expect(d.decision.contributors.some(c => c.signal === 'floor')).toBe(true);
    });

    it('a recognised benign field (search / captcha / quantity) is NONE, not HIGH by floor', () => {
      // Regression guard for the "everything defaults to HIGH" bug: these resolve to a
      // benign kind at tier 2, so the unknown/low-confidence floor never fires.
      expect(sensitivityOf({ ...base, label: 'Search' }).level).toBe('none');
      expect(sensitivityOf({ ...base, label: 'Enter CAPTCHA' }).level).toBe('none');
      expect(sensitivityOf({ ...base, label: 'Quantity' }).decision.kind.kind).toBe('quantity');
    });

    it('a genuinely opaque field floors to HIGH but is marked UNSCORED, not confirmed HIGH', () => {
      const d = sensitivityOf({ ...base, nameAttr: 'ctl00 tb7' });
      expect(d.decision.kind.kind).toBe('unknown');
      expect(d.level).toBe('high');
      expect(d.decision.contributors.some(c => c.signal === 'floor')).toBe(true);
      // the HIGH is floor-only -> unscored: a retry/confirm state, distinct from evidence HIGH
      expect(d.unscored).toBe(true);
    });

    it('an evidence-backed CRITICAL (aadhaar label) is NOT unscored', () => {
      const d = sensitivityOf({ ...base, label: 'Aadhaar Number' });
      expect(d.level).toBe('critical');
      expect(d.unscored).toBe(false);
    });

    it('content-driven CRITICAL on an unknown-kind field is NOT unscored', () => {
      const d = sensitivityOf({
        ...base, nameAttr: 'ref1',
        content: { entityType: 'IN_AADHAAR', score: 1, checksumPassed: true },
      });
      expect(d.level).toBe('critical');
      expect(d.unscored).toBe(false);
    });

    it('content evidence CRITICAL overrides an ambiguous/none kind — never averaged down', () => {
      const d = sensitivityOf({
        ...base, label: 'Reference number',
        content: { entityType: 'IN_AADHAAR', score: 1, checksumPassed: true },
      });
      expect(d.level).toBe('critical');
      expect(d.decision.contributors.some(c => c.signal === 'content' && c.level === 'critical')).toBe(true);
    });

    it('a card-number field via shadow/iframe boundary is Tier 3 and CRITICAL', () => {
      const d = sensitivityOf({ ...base, label: 'Card number', crossedBoundary: true });
      expect(d.decision.kind.tier).toBe(3);
      expect(d.decision.kind.source).toBe('accessible_name');
      expect(d.level).toBe('critical');
    });

    it('a "confirm email" / "re-enter mobile" field classifies as its primary counterpart', () => {
      expect(sensitivityOf({ ...base, label: 'Confirm Email Address' }).decision.kind.kind).toBe('email');
      expect(sensitivityOf({ ...base, label: 'Re-enter mobile number' }).decision.kind.kind).toBe('tel');
      expect(sensitivityOf({ ...base, label: 'Verify full name' }).decision.kind.kind).toBe('name');
    });

    it('a split "country code" field is its own HIGH kind, not inherited from an address block', () => {
      const d = sensitivityOf({ ...base, label: 'Country code' });
      expect(d.decision.kind.kind).toBe('tel-country-code');
      expect(d.level).toBe('high');
    });

    it('a bare "pincode" is HIGH (postal-code), NOT critical -- no inheritance from an adjacent Aadhaar', () => {
      const d = sensitivityOf({ ...base, label: 'PIN code' });
      expect(d.decision.kind.kind).toBe('postal-code');
      expect(d.level).toBe('high');
    });

    it('every decision carries source-attributed contributors', () => {
      const d = sensitivityOf({ ...base, autocomplete: 'email' });
      expect(d.decision.contributors.length).toBeGreaterThan(0);
      for (const c of d.decision.contributors) expect(c.why.length).toBeGreaterThan(0);
    });
  });
});

describe('toScanSummary', () => {
  const snapshot = {
    url: 'https://example.test/checkout?token=secret',
    origin: 'https://example.test',
    title: 'Checkout — secret order',
    elements: [{ name: 'Card number' }],
    textRuns: [{ text: 'Ada Lovelace, 12 Real Street' }],
    stats: {
      elements: 14, opaqueRegions: 3, opaquePixels: 4200, viewportPixels: 800000,
      textRuns: 22, textChars: 900, sensitiveHigh: 2, sensitiveLow: 1, crossOriginFrames: 1,
    },
  } as unknown as PageSnapshot;

  it('carries counts only — no url, title, names, or text', () => {
    const summary = toScanSummary(snapshot);
    expect(summary).toEqual({
      protocol: 1, elements: 14, opaqueRegions: 3, sensitiveHigh: 2, sensitiveLow: 1,
      textRuns: 22, crossOriginFrames: 1, opaquePixels: 4200, viewportPixels: 800000,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toMatch(/secret|Ada Lovelace|Real Street|example\.test|Card number/);
  });

  it('floors non-finite / negative counts and never lets viewportPixels reach 0', () => {
    const bad = { stats: { elements: -3, opaqueRegions: NaN, opaquePixels: 1.9, viewportPixels: 0,
      sensitiveHigh: 0, sensitiveLow: 0, textRuns: 0, crossOriginFrames: 0 } } as unknown as PageSnapshot;
    const s = toScanSummary(bad);
    expect(s.elements).toBe(0);
    expect(s.opaqueRegions).toBe(0);
    expect(s.opaquePixels).toBe(1);
    expect(s.viewportPixels).toBe(1);
  });
});

describe('agent-protocol envelope', () => {
  it('stamps a versioned REQ envelope', () => {
    const e = envelope(OP.PAGE_SNAPSHOT, { overlay: true });
    expect(e.v).toBe(PROTOCOL_VERSION);
    expect(e.kind).toBe('REQ');
    expect(e.op).toBe('page.snapshot');
    expect(e.payload).toEqual({ overlay: true });
    expect(typeof e.id).toBe('string');
  });

  it('ok() echoes id and op as a RES', () => {
    const req = envelope(OP.PAGE_PING);
    const res = ok(req, { alive: true });
    expect(res).toMatchObject({ v: 1, id: req.id, kind: 'RES', op: 'page.ping', payload: { alive: true } });
  });

  it('fail() carries a code/detail and tolerates a missing request', () => {
    expect(fail(undefined, 'inject_failed', 'nope')).toMatchObject({
      kind: 'RES', id: 'unknown', op: 'unknown', error: { code: 'inject_failed', detail: 'nope' },
    });
  });
});

import { describe, expect, it } from 'vitest';
import { clampRect, pixelBudgetPct, r2, sensitivityOf, cap } from '../extension/pagescan-core';
import { envelope, ok, fail, OP, PROTOCOL_VERSION } from '../extension/agent-protocol';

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

  describe('sensitivityOf', () => {
    const base = { tag: 'input', type: 'text', autocomplete: '', nameAttr: '', authorMarked: false };

    it('flags password inputs HIGH at zero inference cost', () => {
      expect(sensitivityOf({ ...base, type: 'password' })).toEqual({
        level: 'high', reasons: ['input_type_password'],
      });
    });

    it('flags payment autocomplete and credential name attrs HIGH', () => {
      expect(sensitivityOf({ ...base, autocomplete: 'cc-number' }).level).toBe('high');
      expect(sensitivityOf({ ...base, nameAttr: 'user_otp' }).level).toBe('high');
      expect(sensitivityOf({ ...base, authorMarked: true }).reasons).toContain('author_marked');
    });

    it('flags contact/address autocomplete LOW', () => {
      const s = sensitivityOf({ ...base, autocomplete: 'street-address' });
      expect(s.level).toBe('low');
      expect(s.reasons[0]).toBe('autocomplete_street-address');
      expect(sensitivityOf({ ...base, type: 'email' }).level).toBe('low');
    });

    it('leaves a plain text input unflagged', () => {
      expect(sensitivityOf(base)).toEqual({ level: 'none', reasons: [] });
    });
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

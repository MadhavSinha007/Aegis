import { describe, expect, it } from 'vitest';
import {
  scoreNecessity, decideDisclosure,
  type NecessitySignals,
} from '../extension/disclosure-policy';

const nsig = (o: Partial<NecessitySignals>): NecessitySignals =>
  ({ inTargetForm: true, inViewport: true, kindservesTaskGoal: true, ...o });

describe('scoreNecessity — deterministic, rule-based', () => {
  it('in target form + on screen + kind serves the goal => HIGH', () => {
    const r = scoreNecessity(nsig({}));
    expect(r.level).toBe('high');
    expect(r.score).toBeGreaterThan(0.5);
  });

  it('in target form but kind not needed for the goal => LOW', () => {
    expect(scoreNecessity(nsig({ kindservesTaskGoal: false })).level).toBe('low');
  });

  it('outside the target form => LOW (lowest score)', () => {
    const r = scoreNecessity(nsig({ inTargetForm: false }));
    expect(r.level).toBe('low');
    expect(r.score).toBeLessThan(0.2);
  });

  it('not in the viewport => LOW', () => {
    expect(scoreNecessity(nsig({ inViewport: false })).level).toBe('low');
  });

  it('every result carries a why', () => {
    for (const s of [nsig({}), nsig({ kindservesTaskGoal: false }), nsig({ inTargetForm: false }), nsig({ inViewport: false })]) {
      expect(scoreNecessity(s).why.length).toBeGreaterThan(0);
    }
  });
});

describe('decideDisclosure — the MINIM combine', () => {
  it('NONE sensitivity => KEEP regardless of necessity', () => {
    expect(decideDisclosure('none', 'high').policy).toBe('keep');
    expect(decideDisclosure('none', 'low').policy).toBe('keep');
  });

  it('LOW sensitivity => KEEP regardless of necessity', () => {
    expect(decideDisclosure('low', 'high').policy).toBe('keep');
    expect(decideDisclosure('low', 'low').policy).toBe('keep');
  });

  it('HIGH sensitivity + HIGH necessity => ABSTRACT (structure, no value)', () => {
    expect(decideDisclosure('high', 'high').policy).toBe('abstract');
  });

  it('HIGH sensitivity + LOW necessity => REMOVE (dropped entirely)', () => {
    expect(decideDisclosure('high', 'low').policy).toBe('remove');
  });

  it('CRITICAL sensitivity behaves like HIGH for disclosure -- ABSTRACT when necessary, REMOVE otherwise', () => {
    expect(decideDisclosure('critical', 'high').policy).toBe('abstract');
    expect(decideDisclosure('critical', 'low').policy).toBe('remove');
  });

  it('never averages a HIGH or CRITICAL field down to KEEP', () => {
    for (const s of ['high', 'critical'] as const) {
      expect(decideDisclosure(s, 'high').policy).not.toBe('keep');
      expect(decideDisclosure(s, 'low').policy).not.toBe('keep');
    }
  });

  it('every decision carries a why', () => {
    for (const [s, n] of [['none', 'high'], ['low', 'low'], ['high', 'high'], ['high', 'low']] as const) {
      expect(decideDisclosure(s, n).why.length).toBeGreaterThan(0);
    }
  });
});

describe('end-to-end: the shipping-address task example from the spec', () => {
  it('an unrelated OTP visible elsewhere on the page => REMOVE', () => {
    const nec = scoreNecessity(nsig({ inTargetForm: false }));       // OTP banner, not the address form
    const d = decideDisclosure('high', nec.level);
    expect(d.policy).toBe('remove');
  });

  it('the shipping street-address field itself => ABSTRACT when sensitive, KEEP when not', () => {
    const nec = scoreNecessity(nsig({}));                             // in the form, on screen, address kind
    expect(nec.level).toBe('high');
    expect(decideDisclosure('high', nec.level).policy).toBe('abstract');
    expect(decideDisclosure('low', nec.level).policy).toBe('keep');
  });

  it('a name field in the same form but not needed for an address-only goal => REMOVE if sensitive', () => {
    const nec = scoreNecessity(nsig({ kindservesTaskGoal: false }));
    expect(decideDisclosure('high', nec.level).policy).toBe('remove');
    expect(decideDisclosure('low', nec.level).policy).toBe('keep');
  });
});

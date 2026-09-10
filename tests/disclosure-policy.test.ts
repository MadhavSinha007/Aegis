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

  it('autofill: a GOAL kind we hold a value for => HIGH (its kind serves the goal AND we can fill it)', () => {
    const r = scoreNecessity(nsig({ kindservesTaskGoal: true, hasLocalValueForKind: true }));
    expect(r.level).toBe('high');
    expect(r.why).toMatch(/value to fill it/);
  });

  it('autofill: a stored value does NOT rescue a kind the goal does not need (Aadhaar in a shipping form)', () => {
    // hasLocalValueForKind is a refinement, never an escape hatch.
    expect(scoreNecessity(nsig({ kindservesTaskGoal: false, hasLocalValueForKind: true })).level).toBe('low');
  });

  it('autofill: a GOAL kind we have NO value for => LOW (relevant in principle, nothing to disclose)', () => {
    const r = scoreNecessity(nsig({ kindservesTaskGoal: true, hasLocalValueForKind: false }));
    expect(r.level).toBe('low');
    expect(r.why).toMatch(/no value to fill/);
  });

  it('a stored value does not rescue a field that is outside the target form', () => {
    expect(scoreNecessity(nsig({ inTargetForm: false, kindservesTaskGoal: true, hasLocalValueForKind: true })).level).toBe('low');
  });

  it('non-autofill goals ignore hasLocalValueForKind entirely (undefined) — goal kind alone drives it', () => {
    expect(scoreNecessity(nsig({ kindservesTaskGoal: true })).level).toBe('high');
    expect(scoreNecessity(nsig({ kindservesTaskGoal: false })).level).toBe('low');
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

  describe('unscored fields follow the HIGH branch but carry the flag through', () => {
    it('unscored + necessary => ABSTRACT, unscored:true', () => {
      const d = decideDisclosure('high', 'high', true);
      expect(d.policy).toBe('abstract');
      expect(d.unscored).toBe(true);
    });

    it('unscored + not necessary => REMOVE, unscored:true', () => {
      const d = decideDisclosure('high', 'low', true);
      expect(d.policy).toBe('remove');
      expect(d.unscored).toBe(true);
    });

    it('an unscored field is NEVER kept, even when its raw sensitivity reads NONE/LOW', () => {
      // The floor means the classifier could not decide; treat like HIGH regardless of the
      // nominal tier it carried.
      expect(decideDisclosure('none', 'high', true).policy).toBe('abstract');
      expect(decideDisclosure('low', 'low', true).policy).toBe('remove');
    });

    it('an evidence-backed field carries unscored:false', () => {
      expect(decideDisclosure('high', 'high', false).unscored).toBe(false);
      expect(decideDisclosure('low', 'high').unscored).toBe(false);
    });

    it('its why names it UNSCORED, not HIGH', () => {
      expect(decideDisclosure('high', 'high', true).why).toMatch(/UNSCORED/);
    });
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

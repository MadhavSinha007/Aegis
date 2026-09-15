import { describe, expect, it } from 'vitest';
import { requiresPromptInMode, DEFAULT_AGENT_MODE } from '../extension/agent-mode';
import type { Refusal } from '../extension/local-validator';

const gate = (check: Refusal['check'], needsConfirmation = true): Refusal =>
  ({ check, ref: 'x', reason: 'x', needsConfirmation });

describe('agent-mode defaults', () => {
  it('defaults to confirm', () => {
    expect(DEFAULT_AGENT_MODE).toBe('confirm');
  });
});

describe('Confirm mode — asks every time', () => {
  it('prompts for a HIGH-tier confirmation gate', () => {
    expect(requiresPromptInMode(gate('sensitivity-ceiling'), 'confirm')).toBe(true);
  });
  it('prompts for a CRITICAL-tier confirmation gate', () => {
    expect(requiresPromptInMode(gate('critical-confirm'), 'confirm')).toBe(true);
  });
  it('prompts for a submit-confirm gate', () => {
    expect(requiresPromptInMode(gate('submit-confirm'), 'confirm')).toBe(true);
  });
  it('prompts for a destination-bound-navigation gate', () => {
    expect(requiresPromptInMode(gate('destination-bound-navigation'), 'confirm')).toBe(true);
  });
});

describe('Plan-approve mode — the plan is rendered once, but individual confirmation gates still ask', () => {
  // Plan-approve's "one confirmation for the whole plan" is a UI-level behavior (the caller
  // shows the full plan once, gets one approval) -- requiresPromptInMode still says "yes,
  // prompt" for every confirmable gate in this mode, same as Confirm. The orchestrator
  // (agent-actions.ts) is what actually turns "the plan was approved once" into "don't
  // re-render a full dialog per step" -- this module's job is only the per-check policy.
  it('still reports true for every confirmable gate (same as confirm)', () => {
    expect(requiresPromptInMode(gate('sensitivity-ceiling'), 'plan-approve')).toBe(true);
    expect(requiresPromptInMode(gate('critical-confirm'), 'plan-approve')).toBe(true);
    expect(requiresPromptInMode(gate('submit-confirm'), 'plan-approve')).toBe(true);
    expect(requiresPromptInMode(gate('destination-bound-navigation'), 'plan-approve')).toBe(true);
  });
});

describe('Bypass mode — does not ask for HIGH/LOW/NONE, but DOES ask for the hard-excluded set', () => {
  it('does NOT prompt for a HIGH-tier sensitivity-ceiling gate', () => {
    expect(requiresPromptInMode(gate('sensitivity-ceiling'), 'bypass')).toBe(false);
  });

  it('RED TEAM: DOES still prompt for a CRITICAL-tier confirmation gate', () => {
    expect(requiresPromptInMode(gate('critical-confirm'), 'bypass')).toBe(true);
  });

  it('RED TEAM: DOES still prompt for destination-bound-navigation (no allowlist/confirm match)', () => {
    expect(requiresPromptInMode(gate('destination-bound-navigation'), 'bypass')).toBe(true);
  });

  it('RED TEAM: DOES still prompt for cross-origin-high (exfiltration protection)', () => {
    expect(requiresPromptInMode(gate('cross-origin-high'), 'bypass')).toBe(true);
  });

  it('RED TEAM: DOES still prompt for submit-confirm (point of no return)', () => {
    expect(requiresPromptInMode(gate('submit-confirm'), 'bypass')).toBe(true);
  });

  it('a refusal not marked needsConfirmation is never prompted regardless of mode (it is a hard refuse)', () => {
    expect(requiresPromptInMode(gate('visibility', false), 'bypass')).toBe(false);
    expect(requiresPromptInMode(gate('visibility', false), 'confirm')).toBe(false);
  });
});

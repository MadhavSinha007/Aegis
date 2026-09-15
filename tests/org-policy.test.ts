import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ORG_POLICY, loadOrgPolicy, matchOrgText, normalizeOrgPolicy,
  removedContentPolicy, saveOrgPolicy,
} from '../extension/org-policy';

describe('organization sensitivity policy', () => {
  beforeEach(() => {
    const store: Record<string, unknown> = {};
    vi.stubGlobal('chrome', { storage: { local: {
      get: vi.fn(async (key: string) => ({ [key]: store[key] })),
      set: vi.fn(async (value: Record<string, unknown>) => Object.assign(store, value)),
    } } });
  });

  it('ships coordinate HIGH and image REMOVE defaults', () => {
    expect(DEFAULT_ORG_POLICY.categories.some(c => c.id === 'coordinates' && c.severity === 'high')).toBe(true);
    expect(removedContentPolicy('image/png', DEFAULT_ORG_POLICY)).toEqual({
      category: 'images', policy: 'remove', severity: 'high',
    });
  });

  it('accepts bounded admin regex rules and matches them locally', () => {
    const policy = normalizeOrgPolicy({ version: 1, categories: [{
      id: 'mission-code', name: 'Mission code', severity: 'critical',
      matcher: { type: 'regex', pattern: '\\bCH-[0-9]{4}\\b', flags: 'i' },
    }] });
    expect(matchOrgText('Payload CH-2047', policy)?.id).toBe('mission-code');
    expect(matchOrgText('ordinary public copy', policy)).toBeNull();
  });

  it.each([
    '12.9715987, 77.594566',
    '-33.868820; 151.209290',
    `28°36'50.4"N 77°12'32.1"E`,
  ])('detects real coordinate evidence as HIGH: %s', value => {
    const match = matchOrgText(value, DEFAULT_ORG_POLICY);
    expect(match?.id).toBe('coordinates');
    expect(match?.severity).toBe('high');
  });

  it.each(['₹1,299.00', '+91 98765 43210', '2026-09-13', 'Order 12, item 77'])
    ('does not mistake ordinary values for coordinates: %s', value => {
      expect(matchOrgText(value, DEFAULT_ORG_POLICY)?.id).not.toBe('coordinates');
    });

  it('drops malformed, executable-looking, or unbounded rules instead of weakening defaults', () => {
    const policy = normalizeOrgPolicy({ version: 1, categories: [
      { id: '../bad', name: 'Bad', severity: 'none', matcher: { type: 'regex', pattern: '(a+)+$' } },
      { id: 'too-long', name: 'Long', severity: 'high', matcher: { type: 'regex', pattern: 'x'.repeat(300) } },
    ] });
    expect(policy).toEqual(DEFAULT_ORG_POLICY);
  });

  it('persists only a normalized policy in extension-local storage', async () => {
    await saveOrgPolicy({ version: 1, categories: [{
      id: 'project', name: 'Project', severity: 'high',
      matcher: { type: 'regex', pattern: 'PROJECT-[A-Z]+' },
    }] });
    const loaded = await loadOrgPolicy();
    expect(loaded.categories.map(c => c.id)).toContain('project');
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('mixed privacy demo trace', () => {
  it('contains structural evidence and none of the fixture literals or image material', () => {
    const text = readFileSync('fixtures/org-policy/results/full-loop-trace.json', 'utf8');
    const trace = JSON.parse(text);
    expect(trace.extension_scan.removed_content[0]).toMatchObject({ category: 'images', policy: 'remove', count: 1 });
    expect(trace.planner_input.fields.find((field: { kind: string }) => field.kind === 'coordinate'))
      .toMatchObject({ sensitivity: 'HIGH', has_local_value: true });
    expect(trace.planner_invoked).toBe(false);
    expect(trace.completion.state).toBe('inspected');
    expect(text).not.toContain('mission.control@example.test');
    expect(text).not.toContain('12.9715987');
    expect(text).not.toMatch(/data:image|private mission map|<img|src=/i);
  });
});

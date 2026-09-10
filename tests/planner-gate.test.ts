import { describe, expect, it, vi, beforeEach } from 'vitest';

// planner-gate pulls in analyzer-io (fetch) and redact-canvas (DOM canvas). Both are mocked:
// the gate's own logic -- fail-closed on every analyzer problem, contract-valid output -- is
// what these tests exercise.
const analyzeScene = vi.fn();
const redactImage = vi.fn();
vi.mock('../extension/analyzer-io', () => ({ analyzeScene: (...a: unknown[]) => analyzeScene(...a) }));
vi.mock('../extension/redact-canvas', () => ({ redactImage: (...a: unknown[]) => redactImage(...a) }));

const { toPlannerInput, PlannerBlocked } = await import('../extension/planner-gate');
const { assertSanitizedContext } = await import('../extension/contract');

const UUID = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`.slice(0, 36);

const baseInput = () => ({
  pageId: UUID(1),
  originClass: 'cross_origin_form' as const,
  constraints: ['fill' as const],
  fields: [{
    ref: UUID(2), kind: 'email' as const, sensitivity: 'LOW' as const,
    hasLocalValue: true, confidence: 0.9, resolutionSource: 'accessible_name' as const,
    boxes: [{ x: 10, y: 20, width: 100, height: 14 }],
  }],
  screenshotDataUrl: 'data:image/png;base64,AAAA',
  domText: ['some run of page text'],
  devicePixelRatio: 2,
});

const scene = (over: Partial<Record<string, unknown>> = {}) => ({
  ocrEngine: 'rapidocr-ppocrv4',
  lines: [{ box: [10, 20, 120, 14], pii: ['EMAIL_ADDRESS'], secrets: [], redact: true }],
  textFindings: [{ index: 0, pii: ['PERSON'], secrets: [] }],
  redactions: [[10, 20, 120, 14]],
  ...over,
});

beforeEach(() => {
  analyzeScene.mockReset();
  redactImage.mockReset();
  redactImage.mockResolvedValue('data:image/png;base64,REDACTED');
});

describe('toPlannerInput — fail closed', () => {
  it('throws when the analyzer is unreachable (null)', async () => {
    analyzeScene.mockResolvedValue(null);
    await expect(toPlannerInput(baseInput())).rejects.toThrow(PlannerBlocked);
    expect(redactImage).not.toHaveBeenCalled();
  });

  it('throws when the analyzer throws', async () => {
    analyzeScene.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(toPlannerInput(baseInput())).rejects.toBeInstanceOf(PlannerBlocked);
  });

  it('throws analyzer-empty when the scene has no findings at all', async () => {
    analyzeScene.mockResolvedValue(scene({ lines: [], textFindings: [], redactions: [] }));
    await expect(toPlannerInput(baseInput())).rejects.toMatchObject({ reason: 'analyzer-empty' });
    expect(redactImage).not.toHaveBeenCalled();
  });

  it('throws analyzer-malformed when a required array is missing', async () => {
    analyzeScene.mockResolvedValue(scene({ redactions: undefined }));
    await expect(toPlannerInput(baseInput())).rejects.toMatchObject({ reason: 'analyzer-malformed' });
  });

  it('throws redaction-failed when the canvas step throws', async () => {
    analyzeScene.mockResolvedValue(scene());
    redactImage.mockRejectedValue(new Error('no 2d context'));
    await expect(toPlannerInput(baseInput())).rejects.toMatchObject({ reason: 'redaction-failed' });
  });
});

describe('toPlannerInput — success path', () => {
  it('returns a contract-valid SanitizedContext, the redacted screenshot, and audit info', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(baseInput());

    expect(() => assertSanitizedContext(out.context)).not.toThrow();
    expect(out.context.schema_version).toBe('1.0.0');
    expect(out.context.page_id).toBe(UUID(1));
    expect(out.context.fields).toHaveLength(1);
    expect(out.context.fields[0].kind).toBe('email');
    expect(out.redactedScreenshotDataUrl).toBe('data:image/png;base64,REDACTED');
    expect(out.audit.piiTypes).toContain('EMAIL_ADDRESS');
    expect(out.audit.piiTypes).toContain('PERSON');
    expect(out.audit.redactionCount).toBeGreaterThan(0);
  });

  it('never places a label, value, url, or selector in the context', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(baseInput());
    const json = JSON.stringify(out.context);
    expect(json).not.toMatch(/some run of page text|data:image|http|selector|label|placeholder|Baker/);
  });

  it('passes the raw screenshot + DOM text to the analyzer (that boundary is allowed)', async () => {
    analyzeScene.mockResolvedValue(scene());
    await toPlannerInput(baseInput());
    expect(analyzeScene).toHaveBeenCalledWith(
      'data:image/png;base64,AAAA', ['some run of page text'], 2, expect.anything(),
    );
  });
});

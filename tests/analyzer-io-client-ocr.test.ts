// Client-vision migration Task 5 (docs/CLIENT-VISION-MIGRATION.md): analyzer-io.ts's
// analyzeSceneClientOcr() orchestration -- run client-side OCR (client-ocr.ts, mocked here since
// vitest has no esbuild `define` step and no onnxruntime-web/chrome.runtime environment), send
// recognised lines to /analyze/scene-text-only for PII/secrets scanning, and call
// /analyze/faces-only ALONGSIDE it (not instead) so face redaction is preserved even though
// face detection itself is not migrated. This is the ONE thing not covered by client-ocr.ts's
// own e2e tests (real models, no server) or server/test_analyze_scene.py (real server, no
// client OCR) -- the glue between them.
import { describe, expect, it, vi, beforeEach } from 'vitest';

const createClientOcrSessions = vi.fn();
const runClientOcr = vi.fn();
vi.mock('../extension/client-ocr', () => ({
  createClientOcrSessions: (...a: unknown[]) => createClientOcrSessions(...a),
  runClientOcr: (...a: unknown[]) => runClientOcr(...a),
}));

const { analyzeSceneClientOcr } = await import('../extension/analyzer-io');

const SCREENSHOT = 'data:image/png;base64,AAAA';

function mockFetchSequence(responses: Array<{ url: string; body: unknown; ok?: boolean }>) {
  const calls: Array<{ url: string; body: unknown }> = [];
  global.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const match = responses.find(r => url.includes(r.url));
    calls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
    if (!match) throw new Error(`unexpected fetch to ${url}`);
    return {
      ok: match.ok ?? true,
      json: async () => match.body,
    } as Response;
  }) as typeof fetch;
  return calls;
}

beforeEach(() => {
  vi.clearAllMocks();
  const session = { detector: {}, recognizer: {}, release: vi.fn(async () => {}) };
  createClientOcrSessions.mockResolvedValue(session);
});

describe('analyzeSceneClientOcr', () => {
  it('runs client OCR, sends recognised lines to scene-text-only, calls faces-only alongside it, and merges both', async () => {
    runClientOcr.mockResolvedValue([{ text: 'ada.lovelace@analytical.co', box: [10, 20, 120, 14] }]);
    const calls = mockFetchSequence([
      {
        url: '/analyze/scene-text-only',
        body: {
          protocol: 1, ocrEngine: 'client-ocr-onnxruntime-web', faceEngine: null,
          lines: [{ box: [10, 20, 120, 14], pii: ['EMAIL_ADDRESS'], secrets: [], redact: true }],
          textFindings: [], faces: [], faceDetection: 'ok', redactions: [[10, 20, 120, 14]],
        },
      },
      {
        url: '/analyze/faces-only',
        body: { protocol: 1, faceEngine: 'yunet-2023mar', faces: [{ box: [200, 40, 60, 60], score: 0.9 }], faceDetection: 'ok' },
      },
    ]);

    const result = await analyzeSceneClientOcr(SCREENSHOT, ['some page text'], 2);

    expect(result).not.toBeNull();
    expect(result!.ocrEngine).toBe('client-ocr-onnxruntime-web');
    expect(result!.faceEngine).toBe('yunet-2023mar');
    expect(result!.lines).toEqual([{ box: [10, 20, 120, 14], pii: ['EMAIL_ADDRESS'], secrets: [], redact: true }]);
    expect(result!.faces).toEqual([{ box: [200, 40, 60, 60], score: 0.9 }]);
    // BOTH the text redaction box AND the face box land in the same merged redactions list --
    // this is the whole point of calling faces-only alongside, not instead of, the OCR path.
    expect(result!.redactions).toEqual([[10, 20, 120, 14], [200, 40, 60, 60]]);

    // The image went to faces-only (for face detection) -- but the RECOGNISED TEXT, not the
    // image, went to scene-text-only. This is the core privacy property of Task 5.
    const textOnlyCall = calls.find(c => c.url.includes('scene-text-only'))!;
    expect(textOnlyCall.body).toMatchObject({
      ocrLines: [{ text: 'ada.lovelace@analytical.co', box: [10, 20, 120, 14] }],
    });
    expect(JSON.stringify(textOnlyCall.body)).not.toContain('data:image');
    const facesOnlyCall = calls.find(c => c.url.includes('faces-only'))!;
    expect((facesOnlyCall.body as { imageBase64: string }).imageBase64).toBe(SCREENSHOT);
  });

  it('releases the OCR session even when the text-scan call fails', async () => {
    runClientOcr.mockResolvedValue([{ text: 'hello', box: [0, 0, 10, 10] }]);
    const session = { detector: {}, recognizer: {}, release: vi.fn(async () => {}) };
    createClientOcrSessions.mockResolvedValue(session);
    mockFetchSequence([
      { url: '/analyze/scene-text-only', body: {}, ok: false },
      { url: '/analyze/faces-only', body: { protocol: 1, faceEngine: null, faces: [], faceDetection: 'ok' } },
    ]);

    const result = await analyzeSceneClientOcr(SCREENSHOT, [], 1);
    expect(result).toBeNull(); // fail-soft, same contract as the server path
    expect(session.release).toHaveBeenCalledTimes(1);
  });

  it('resolves to null (fail-soft) when client OCR itself throws, without ever calling the network', async () => {
    createClientOcrSessions.mockRejectedValue(new Error('ClientOcrDisabledError'));
    global.fetch = vi.fn();

    const result = await analyzeSceneClientOcr(SCREENSHOT, ['text'], 1);
    expect(result).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('face detection failing (faceDetection: unavailable) does not block the text/PII result', async () => {
    runClientOcr.mockResolvedValue([{ text: 'ada@x.io', box: [0, 0, 10, 10] }]);
    mockFetchSequence([
      {
        url: '/analyze/scene-text-only',
        body: {
          protocol: 1, ocrEngine: 'client-ocr-onnxruntime-web', faceEngine: null,
          lines: [{ box: [0, 0, 10, 10], pii: ['EMAIL_ADDRESS'], secrets: [], redact: true }],
          textFindings: [], faces: [], faceDetection: 'ok', redactions: [[0, 0, 10, 10]],
        },
      },
      { url: '/analyze/faces-only', body: {}, ok: false }, // faces-only itself unreachable
    ]);

    const result = await analyzeSceneClientOcr(SCREENSHOT, [], 1);
    expect(result).not.toBeNull();
    expect(result!.faceDetection).toBe('unavailable');
    expect(result!.lines).toHaveLength(1); // text/PII result still comes through
    expect(result!.redactions).toEqual([[0, 0, 10, 10]]); // no face boxes, but the text box is there
  });

  it('a text-only call (no screenshot) never touches client OCR or faces-only', async () => {
    const calls = mockFetchSequence([
      {
        url: '/analyze/scene-text-only',
        body: { protocol: 1, ocrEngine: null, faceEngine: null, lines: [], textFindings: [{ index: 0, pii: ['EMAIL_ADDRESS'], secrets: [] }], faces: [], faceDetection: 'ok', redactions: [] },
      },
    ]);

    const result = await analyzeSceneClientOcr(undefined, ['ada@x.io'], 1);
    expect(result).not.toBeNull();
    expect(createClientOcrSessions).not.toHaveBeenCalled();
    expect(calls.some(c => c.url.includes('faces-only'))).toBe(false);
  });
});

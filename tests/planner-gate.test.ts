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
type GateInput = Parameters<typeof toPlannerInput>[0];
type GateField = GateInput['fields'][number];

const UUID = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`.slice(0, 36);

const baseInput = () => ({
  pageId: UUID(1),
  originClass: 'cross_origin_form' as const,
  constraints: ['fill' as const],
  taskGoal: 'fill-shipping-address' as const,
  fields: [{
    ref: UUID(2), kind: 'email' as const, sensitivity: 'LOW' as const,
    hasLocalValue: true, confidence: 0.9, resolutionSource: 'accessible_name' as const,
    unscored: false,
    boxes: [{ x: 10, y: 20, width: 100, height: 14 }],
    inTargetForm: true, inViewport: true,
  }],
  screenshotDataUrl: 'data:image/png;base64,AAAA',
  domText: ['some run of page text'],
  devicePixelRatio: 2,
});

const scene = (over: Partial<Record<string, unknown>> = {}) => ({
  ocrEngine: 'rapidocr-ppocrv4',
  faceEngine: null,
  lines: [{ box: [10, 20, 120, 14], pii: ['EMAIL_ADDRESS'], secrets: [], redact: true }],
  textFindings: [{ index: 0, pii: ['PERSON'], secrets: [] }],
  faces: [],
  faceDetection: 'ok',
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

  // The "service entirely down" case is DISTINCT from a single field's classification being
  // incomplete (assertClassificationComplete, tested separately below). Both must fail
  // closed, but they are different failures and must never be conflated.
  it('analyzer service DOWN -> reason "analyzer-unreachable", NOT "classification-incomplete"', async () => {
    analyzeScene.mockResolvedValue(null); // connection refused collapses to null
    await expect(toPlannerInput(baseInput())).rejects.toMatchObject({ reason: 'analyzer-unreachable' });
    // no redaction, no payload assembly past the analyzer call
    expect(redactImage).not.toHaveBeenCalled();
  });

  it('analyzer service DOWN with well-formed fields still blocks — the fields being complete does not rescue it', async () => {
    analyzeScene.mockResolvedValue(null);
    const input = baseInput();
    input.fields = [{
      ref: UUID(2), kind: 'email', sensitivity: 'LOW', hasLocalValue: true, confidence: 0.9,
      resolutionSource: 'accessible_name', unscored: false,
      boxes: [{ x: 1, y: 1, width: 10, height: 10 }], inTargetForm: true, inViewport: true,
    }];
    await expect(toPlannerInput(input)).rejects.toMatchObject({ reason: 'analyzer-unreachable' });
  });

  it('a classification-incomplete field is a SEPARATE reason from analyzer-unreachable (never conflated)', async () => {
    // analyzer is fine here; the field is the problem.
    analyzeScene.mockResolvedValue(scene());
    const input = baseInput();
    input.fields = [{
      ref: '', kind: 'email', sensitivity: 'LOW', hasLocalValue: true, confidence: 0.9,
      resolutionSource: 'accessible_name', unscored: false,
      boxes: [{ x: 1, y: 1, width: 10, height: 10 }], inTargetForm: true, inViewport: true,
    }];
    await expect(toPlannerInput(input)).rejects.toMatchObject({ reason: 'classification-incomplete' });
    // and it fails BEFORE the analyzer is even called
    expect(analyzeScene).not.toHaveBeenCalled();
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
    expect(out.context.schema_version).toBe('1.2.1');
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

describe('toPlannerInput — Keep / Abstract / Remove disclosure policy', () => {
  const withFields = (fields: GateField[]): GateInput => ({ ...baseInput(), fields });
  const F = (o: Partial<GateField>): GateField => ({
    ref: UUID(2), kind: 'email', sensitivity: 'LOW', hasLocalValue: true, confidence: 0.9,
    resolutionSource: 'accessible_name', unscored: false, boxes: [{ x: 1, y: 1, width: 10, height: 10 }],
    inTargetForm: true, inViewport: true, ...o,
  });

  it('LOW sensitivity field -> KEEP (present, policy=keep)', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([F({ sensitivity: 'LOW' })]));
    expect(out.context.fields).toHaveLength(1);
    expect(out.context.fields[0].disclosure_policy).toBe('keep');
  });

  it('HIGH sensitivity + task-necessary (street_address in the target form, on screen) -> ABSTRACT', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([F({ kind: 'street_address', sensitivity: 'HIGH' })]));
    expect(out.context.fields).toHaveLength(1);
    expect(out.context.fields[0].disclosure_policy).toBe('abstract');
    expect(out.context.fields[0].necessity).toBe('high');
  });

  it('HIGH sensitivity + task-unnecessary (outside the target form) -> REMOVE (absent from fields)', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'street_address', sensitivity: 'HIGH', inTargetForm: true }),
      F({ ref: UUID(3), kind: 'otp', sensitivity: 'HIGH', inTargetForm: false }), // an OTP elsewhere on the page
    ]));
    const refs = out.context.fields.map(f => f.ref);
    expect(refs).toContain(UUID(2));            // the address field stays
    expect(refs).not.toContain(UUID(3));        // the unrelated OTP is REMOVED, not flagged
    expect(JSON.stringify(out.context)).not.toContain(UUID(3));
  });

  it('a CRITICAL field is treated like HIGH for disclosure -> ABSTRACT when necessary, REMOVE when not', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      // A CRITICAL field whose KIND the task needs (full_name for a shipping-address goal)
      // is necessary -> ABSTRACT, not KEEP.
      F({ ref: UUID(4), kind: 'full_name', sensitivity: 'CRITICAL', inTargetForm: true }),
      // A CRITICAL field the task does not need -> REMOVE.
      F({ ref: UUID(5), kind: 'otp', sensitivity: 'CRITICAL', inTargetForm: false }),
    ]));
    const byRef = new Map(out.context.fields.map(f => [f.ref, f]));
    expect(byRef.get(UUID(4))?.disclosure_policy).toBe('abstract'); // CRITICAL still ABSTRACT, not KEEP
    expect(byRef.has(UUID(5))).toBe(false);                          // CRITICAL + not needed -> REMOVE
    expect(JSON.stringify(out.context)).not.toContain(UUID(5));
  });

  it('detected faces feed the redaction rects and surface as their own audit category', async () => {
    analyzeScene.mockResolvedValue(scene({
      faceEngine: 'yunet-2023mar',
      faces: [{ box: [200, 40, 60, 60], score: 0.9 }],
      // the analyzer already merged the face box into `redactions`
      redactions: [[10, 20, 120, 14], [200, 40, 60, 60]],
    }));
    const out = await toPlannerInput(baseInput());
    expect(out.audit.faceRegionCount).toBe(1);
    expect(out.audit.faceDetection).toBe('ok');
    expect(out.audit.faceEngine).toBe('yunet-2023mar');
    // the redacted-image call must include the face rectangle
    const [, rects] = redactImage.mock.calls[0] as [string, Array<{ x: number; width: number }>];
    expect(rects.some(r => r.x === 200 && r.width === 60)).toBe(true);
  });

  it('a face-detector failure withholds only the face category, does NOT block the planner', async () => {
    analyzeScene.mockResolvedValue(scene({ faceEngine: null, faces: [], faceDetection: 'unavailable' }));
    const out = await toPlannerInput(baseInput());
    expect(out.audit.faceDetection).toBe('unavailable');
    expect(out.audit.faceRegionCount).toBe(0);
    // OCR/PII redaction still happened, planner input still produced
    expect(out.audit.redactionCount).toBeGreaterThan(0);
    expect(out.context.fields).toHaveLength(1);
  });

  it('audit.fieldReasoning shows BOTH scores + the decision for every field, including removed', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'street_address', sensitivity: 'HIGH', inTargetForm: true }),
      F({ ref: UUID(3), kind: 'otp', sensitivity: 'HIGH', inTargetForm: false }),
    ]));
    const removed = out.audit.fieldReasoning.find(r => r.ref === UUID(3));
    expect(removed).toBeTruthy();
    expect(removed!.disclosure).toBe('remove');
    expect(removed!.sensitivity).toBe('HIGH');
    expect(removed!.necessity).toBe('low');
    expect(typeof removed!.necessityScore).toBe('number');
    expect(removed!.why.length).toBeGreaterThan(0);
  });

  it('an unscored field (unknown kind, floored HIGH) is REMOVEd, and the audit shows it as UNSCORED not HIGH', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'unknown', sensitivity: 'HIGH', unscored: true, inTargetForm: true, hasLocalValue: true }),
      F({ ref: UUID(3), kind: 'street_address', sensitivity: 'HIGH', inTargetForm: true, hasLocalValue: true }),
    ]));
    // unknown kind is never a goal kind -> necessity LOW -> REMOVE. It does NOT reach the payload.
    expect(out.context.fields.map(f => f.ref)).not.toContain(UUID(2));
    // ...but the audit removed-list shows it, tagged unscored, distinct from an evidence HIGH
    const dropped = out.audit.fieldReasoning.find(r => r.ref === UUID(2));
    expect(dropped!.disclosure).toBe('remove');
    expect(dropped!.unscored).toBe(true);
    expect(dropped!.why).toMatch(/UNSCORED/);
  });

  it('every field that DOES ship carries unscored:false (evidence-backed)', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([F({ kind: 'street_address', sensitivity: 'HIGH', inTargetForm: true, hasLocalValue: true })]));
    expect(out.context.fields).toHaveLength(1);
    expect(out.context.fields[0].unscored).toBe(false);
  });

  it('autofill: a GOAL kind (street_address) we hold a value for -> necessity HIGH -> ABSTRACT (kept)', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'street_address', sensitivity: 'HIGH', inTargetForm: true, hasLocalValue: true }),
    ]));
    expect(out.context.fields.map(f => f.ref)).toContain(UUID(2));
    expect(out.context.fields[0].disclosure_policy).toBe('abstract');
    expect(out.audit.fieldReasoning[0].necessity).toBe('high');
  });

  it('autofill: the SAME GOAL kind with NO stored value -> necessity LOW -> REMOVE (nothing to disclose)', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'street_address', sensitivity: 'HIGH', inTargetForm: true, hasLocalValue: false }),
    ]));
    expect(out.context.fields.map(f => f.ref)).not.toContain(UUID(2));
  });

  it('autofill: a stored value does NOT rescue a non-goal kind (otp in a shipping form) -> REMOVE', async () => {
    analyzeScene.mockResolvedValue(scene());
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'otp', sensitivity: 'CRITICAL', inTargetForm: true, hasLocalValue: true }),
    ]));
    expect(out.context.fields.map(f => f.ref)).not.toContain(UUID(2));
  });
});

describe('toPlannerInput — fail closed when classification is incomplete', () => {
  const withFields = (fields: GateField[]): GateInput => ({ ...baseInput(), fields });
  const F = (o: Partial<GateField>): GateField => ({
    ref: UUID(2), kind: 'email', sensitivity: 'LOW', hasLocalValue: true, confidence: 0.9,
    resolutionSource: 'accessible_name', unscored: false, boxes: [{ x: 1, y: 1, width: 10, height: 10 }],
    inTargetForm: true, inViewport: true, ...o,
  });

  it('a field with no ref blocks the whole assembly, before any analyzer call', async () => {
    analyzeScene.mockResolvedValue(scene());
    await expect(toPlannerInput(withFields([F({ ref: '' })])))
      .rejects.toMatchObject({ reason: 'classification-incomplete' });
    expect(analyzeScene).not.toHaveBeenCalled();
  });

  it('an unknown-kind field that did NOT floor to HIGH is treated as a broken classifier', async () => {
    analyzeScene.mockResolvedValue(scene());
    await expect(toPlannerInput(withFields([F({ kind: 'unknown', sensitivity: 'LOW', unscored: false })])))
      .rejects.toMatchObject({ reason: 'classification-incomplete' });
  });

  it('an unknown-kind field floored to HIGH passes the completeness gate (that is the fail-safe working)', async () => {
    analyzeScene.mockResolvedValue(scene());
    // It assembles without throwing; the necessity rule then REMOVEs it (unknown kind is
    // never task-necessary) -- but it is NOT a classification-incomplete block.
    const out = await toPlannerInput(withFields([
      F({ ref: UUID(2), kind: 'unknown', sensitivity: 'HIGH', unscored: true, inTargetForm: true, hasLocalValue: true }),
    ]));
    expect(out.context.fields).toHaveLength(0);
    expect(out.audit.fieldReasoning[0].disclosure).toBe('remove');
  });

  it('never ships a partially-assembled context: one bad field blocks all fields', async () => {
    analyzeScene.mockResolvedValue(scene());
    await expect(toPlannerInput(withFields([
      F({ ref: UUID(3), kind: 'email', sensitivity: 'LOW' }),          // fine
      F({ ref: '', kind: 'phone', sensitivity: 'HIGH' }),              // broken
    ]))).rejects.toBeInstanceOf(PlannerBlocked);
  });
});

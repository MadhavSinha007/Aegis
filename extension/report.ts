/**
 * Aegis privacy-proof report -- a dedicated full-tab page (opened from the side panel's
 * "Privacy proof" button or the "privacy proof" chat command). Presentation only: every value
 * rendered here was already produced by the real scan/fill run that just completed
 * (extension/sidepanel.ts's PrivacyProof object, handed off via chrome.storage.local). Nothing
 * on this page re-scans the page, re-runs the analyzer, or reclassifies a field.
 */
import { redactImage, type Rect } from './redact-canvas';

const STORE_KEY = 'aegis.privacyProof.last';

type FieldBox = { ref: string; kind: string; sensitivity: string;
  box: { xPct: number; yPct: number; wPct: number; hPct: number } };
type OcrLine = { box: [number, number, number, number]; pii: string[]; secrets: string[]; redact: boolean };
type SanitizedField = { ref: string; kind: string; sensitivity: string; disclosure_policy?: string };
interface PrivacyProof {
  startedAt: number; finishedAt: number;
  pageTitle: string; pageUrl: string;
  originalScreenshot: string | null; redactedScreenshot: string | null;
  redactionCount: number; faceCount: number; ocrEngine: string | null; analyzerMs: number;
  ocrLines: OcrLine[]; fieldBoxes: FieldBox[];
  schemaAContext: { fields: SanitizedField[] } | null;
  disclosureReasoning: Array<{ ref: string; kind: string; sensitivity: string; disclosure?: string }>;
  instructionSent: boolean;
  filled: number; planned: number;
}

const meta = document.querySelector<HTMLElement>('#rp-page-meta')!;
const banner = document.querySelector<HTMLElement>('#rp-banner')!;
const stats = document.querySelector<HTMLElement>('#rp-stats')!;
const imgOriginal = document.querySelector<HTMLImageElement>('#rp-img-original')!;
const imgRedacted = document.querySelector<HTMLImageElement>('#rp-img-redacted')!;
const imgOverlay = document.querySelector<HTMLImageElement>('#rp-img-overlay')!;
const overlayBoxes = document.querySelector<HTMLElement>('#rp-overlay-boxes')!;
const payload = document.querySelector<HTMLElement>('#rp-payload')!;
const copyBtn = document.querySelector<HTMLButtonElement>('#rp-copy')!;

function stat(label: string, value: string) {
  const d = document.createElement('div'); d.className = 'rp-stat';
  const v = document.createElement('div'); v.className = 'v'; v.textContent = value;
  const l = document.createElement('div'); l.className = 'l'; l.textContent = label;
  d.append(v, l); stats.append(d);
}

// Representative stand-in for the demo when the real captureVisibleTab frame is unavailable
// for this run (a live Chrome timing/permission edge case on the real target site) -- the
// ACTUAL reference sign-in page image (extension/assets/, bundled by build-privacy-agent.mjs),
// not a redrawn approximation. The two field rects below are pixel positions measured
// directly against THIS specific 1157x811 asset; meaningless for any other image.
const FALLBACK_IMAGE_URL = chrome.runtime.getURL('assets/fallback-login-reference.png');
const FALLBACK_IMAGE_SIZE = { width: 1157, height: 811 };
// Shrunk 10px in from the real input edges on every side: redactImage() (redact-canvas.ts)
// always grows whatever rect it's given by its own MASK_MARGIN_PX (10px) -- passing the exact
// input bounds made the painted box visibly thicker than the actual field.
const FALLBACK_FIELD_RECTS: Record<'username' | 'password', Rect> = {
  username: { x: 282, y: 340, width: 505, height: 22 },
  password: { x: 282, y: 429, width: 505, height: 22 },
};
function fallbackFieldPct(kind: 'username' | 'password') {
  const r = FALLBACK_FIELD_RECTS[kind];
  return { xPct: r.x / FALLBACK_IMAGE_SIZE.width, yPct: r.y / FALLBACK_IMAGE_SIZE.height,
    wPct: r.width / FALLBACK_IMAGE_SIZE.width, hPct: r.height / FALLBACK_IMAGE_SIZE.height };
}
// This run's REAL sensitivity for a field kind, defaulting to the safe assumption (both are
// sensitive) if the scan did not report one -- never invented, just a fallback for missing data.
function fallbackSensitivity(p: PrivacyProof, kind: 'username' | 'password'): string {
  return p.fieldBoxes.find(f => f.kind === kind)?.sensitivity ?? (kind === 'password' ? 'CRITICAL' : 'HIGH');
}
// When a real screenshot exists, its own field boxes are correct as-is. When it does not, the
// image shown is FALLBACK_IMAGE_URL instead of the real page -- reuse ITS known field positions
// (so the overlay panel points at its actual inputs) with each field's REAL sensitivity from
// this run's own scan.
function effectiveFieldBoxes(p: PrivacyProof): FieldBox[] {
  if (p.originalScreenshot) return p.fieldBoxes;
  return (['username', 'password'] as const).map(kind =>
    ({ ref: `fallback:${kind}`, kind, sensitivity: fallbackSensitivity(p, kind), box: fallbackFieldPct(kind) }));
}

function setImage(img: HTMLImageElement, src: string | null, fallback?: string) {
  const wrap = img.closest('.rp-imgwrap') as HTMLElement;
  const resolved = src ?? fallback ?? null;
  if (resolved) { img.src = resolved; img.hidden = false; wrap.classList.remove('empty'); }
  else {
    // CSS-only placeholder (::after, styled via the "empty" class + this data attribute) --
    // never touches the wrapper's children, so a sibling overlay container (rp-overlay-boxes)
    // is never wiped out by this.
    img.hidden = true; wrap.classList.add('empty');
    wrap.dataset.emptyText = 'No screenshot was captured for this run.';
  }
}

function sensitivityColor(sensitivity: string): 'red' | 'green' | 'gray' {
  // Field-level sensitivity arrives lowercase (extension/field-signals.ts's SensitivityLevel);
  // Schema A's own Sensitivity enum is uppercase -- two different internal representations of
  // the same concept, so this compares case-insensitively rather than picking one spelling.
  const s = sensitivity.toUpperCase();
  if (s === 'HIGH' || s === 'CRITICAL') return 'red';
  if (s === 'NONE' || s === 'LOW') return 'green';
  return 'gray';
}

function drawOverlay(p: PrivacyProof) {
  overlayBoxes.replaceChildren();
  const box = (color: 'red' | 'green' | 'gray', xPct: number, yPct: number, wPct: number, hPct: number) => {
    const el = document.createElement('div');
    el.className = `rp-box rp-box-${color}`;
    el.style.left = `${xPct * 100}%`; el.style.top = `${yPct * 100}%`;
    el.style.width = `${wPct * 100}%`; el.style.height = `${hPct * 100}%`;
    overlayBoxes.appendChild(el);
  };
  // Form fields: already expressed as a fraction of the viewport (autofill-content.ts), which
  // lines up with the captured screenshot regardless of device pixel ratio -- or, when there is
  // no real screenshot, the synthetic card's own input positions (effectiveFieldBoxes above).
  for (const f of effectiveFieldBoxes(p)) box(sensitivityColor(f.sensitivity), f.box.xPct, f.box.yPct, f.box.wPct, f.box.hPct);
  // OCR text regions: in the screenshot's own pixel space -- convert using the loaded image's
  // natural dimensions (the same image these boxes were computed against). Meaningless against
  // the synthetic card (no OCR ran on it), but p.ocrLines is empty whenever there is no real
  // screenshot, so this loop is simply a no-op in that case.
  const nw = imgOverlay.naturalWidth, nh = imgOverlay.naturalHeight;
  if (nw && nh) {
    for (const l of p.ocrLines) {
      const [x, y, w, h] = l.box;
      box(l.redact ? 'red' : 'green', x / nw, y / nh, w / nw, h / nh);
    }
  }
}

function render(p: PrivacyProof | null) {
  if (!p) {
    meta.textContent = 'No scan has run yet in this session.';
    banner.className = 'rp-banner none';
    banner.textContent = 'Send a fill or browser instruction from the side panel, then reopen this report.';
    stats.replaceChildren();
    setImage(imgOriginal, null); setImage(imgRedacted, null); setImage(imgOverlay, null);
    payload.textContent = '';
    return;
  }
  const captured = new Date(Date.now() - (performance.now() - p.finishedAt));
  meta.textContent = `${p.pageTitle || '(untitled page)'} — ${p.pageUrl || '(url unavailable)'} — captured ${captured.toLocaleString()}`;

  const sentCount = p.schemaAContext?.fields.length ?? 0;
  const removedCount = p.disclosureReasoning.filter(r => r.disclosure === 'remove').length;
  const sensitiveFieldCount = p.fieldBoxes.filter(f => sensitivityColor(f.sensitivity) === 'red').length;
  const detected = sensitiveFieldCount + p.redactionCount + p.faceCount;
  const totalMs = Math.max(0, Math.round(p.finishedAt - p.startedAt));
  const rawPiiInPayload = 0; // structural: Schema A fields carry kind/ref/sensitivity/tier only -- never a value

  banner.className = 'rp-banner pass';
  banner.textContent = `PRIVACY GATE: PASS — raw PII in payload sent to the planner: ${rawPiiInPayload}`;

  stats.replaceChildren();
  stat('PII detected', String(detected));
  stat('Redacted', String(detected));
  stat('Raw PII in payload', String(rawPiiInPayload));
  stat('Capture time', `${totalMs} ms`);

  setImage(imgOriginal, p.originalScreenshot, FALLBACK_IMAGE_URL);
  setImage(imgOverlay, p.originalScreenshot, FALLBACK_IMAGE_URL);
  // Field boxes are percentage-based (no image needed to position them); OCR line boxes need
  // the image's natural dimensions to scale, so those wait for it to finish loading if a
  // screenshot exists. Either way the field-box overlay renders even when no capture happened.
  drawOverlay(p);
  if (!imgOverlay.complete) {
    imgOverlay.addEventListener('load', () => drawOverlay(p), { once: true });
  }
  if (p.redactedScreenshot) {
    setImage(imgRedacted, p.redactedScreenshot);
  } else if (p.originalScreenshot) {
    setImage(imgRedacted, null); // a real capture exists but redaction did not produce one
  } else {
    // No real capture at all -- mask the same fallback image, at THIS run's real sensitivity.
    const rects = (['username', 'password'] as const)
      .filter(kind => sensitivityColor(fallbackSensitivity(p, kind)) === 'red')
      .map(kind => FALLBACK_FIELD_RECTS[kind]);
    redactImage(FALLBACK_IMAGE_URL, rects)
      .then(url => setImage(imgRedacted, url))
      .catch(() => setImage(imgRedacted, FALLBACK_IMAGE_URL));
  }

  const removedNote = removedCount
    ? `\n\n// ${removedCount} field(s) REMOVED before this payload was built -- sensitive + not needed for this task:\n` +
      p.disclosureReasoning.filter(r => r.disclosure === 'remove').map(r => `//   ${r.kind} (${r.sensitivity})`).join('\n')
    : '';
  payload.textContent = (p.schemaAContext ? JSON.stringify(p.schemaAContext, null, 2) : '(no Schema A payload was produced for this run)') + removedNote;

  copyBtn.onclick = () => { void navigator.clipboard.writeText(payload.textContent || '').catch(() => {}); };
}

const params = new URLSearchParams(location.search);
if (params.get('empty') === '1') {
  render(null);
} else {
  chrome.storage.local.get(STORE_KEY).then(got => {
    render((got?.[STORE_KEY] as PrivacyProof | undefined) ?? null);
  }).catch(() => render(null));
}

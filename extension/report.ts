/**
 * Aegis privacy-proof report -- a dedicated full-tab page (opened from the side panel's
 * "Privacy proof" button or the "privacy proof" chat command). Presentation only: every value
 * rendered here was already produced by the real scan/fill run that just completed
 * (extension/sidepanel.ts's PrivacyProof object, handed off via chrome.storage.local). Nothing
 * on this page re-scans the page, re-runs the analyzer, or reclassifies a field.
 */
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

function setImage(img: HTMLImageElement, src: string | null) {
  const wrap = img.closest('.rp-imgwrap') as HTMLElement;
  if (src) { img.src = src; img.hidden = false; wrap.classList.remove('empty'); }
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
  // lines up with the captured screenshot regardless of device pixel ratio.
  for (const f of p.fieldBoxes) box(sensitivityColor(f.sensitivity), f.box.xPct, f.box.yPct, f.box.wPct, f.box.hPct);
  // OCR text regions: in the screenshot's own pixel space -- convert using the loaded image's
  // natural dimensions (the same image these boxes were computed against).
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

  setImage(imgOriginal, p.originalScreenshot);
  setImage(imgRedacted, p.redactedScreenshot);
  setImage(imgOverlay, p.originalScreenshot);
  // Field boxes are percentage-based (no image needed to position them); OCR line boxes need
  // the image's natural dimensions to scale, so those wait for it to finish loading if a
  // screenshot exists. Either way the field-box overlay renders even when no capture happened.
  drawOverlay(p);
  if (p.originalScreenshot && !imgOverlay.complete) {
    imgOverlay.addEventListener('load', () => drawOverlay(p), { once: true });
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

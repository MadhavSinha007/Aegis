"""POST /analyze/scene -- the detect->redact glue (OCR + PII + secrets in one call).
Runs on .venv-analyzer:  .venv-analyzer/Scripts/python.exe -m pytest server/test_analyze_scene.py -q
"""
import base64
import io

import pytest
from fastapi.testclient import TestClient

from server.analyzer import analyzer_app
from server.secrets import find_secrets, _shannon

client = TestClient(analyzer_app)


def _png_b64(*lines: str) -> str:
    from PIL import Image, ImageDraw
    img = Image.new('RGB', (520, 40 + 34 * len(lines)), 'white')
    d = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        d.text((16, 18 + 34 * i), line, fill='black')
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode()


def test_secret_ruleset_unit():
    assert any(k == 'github_pat' for k, *_ in find_secrets('token ghp_' + 'a' * 40))
    assert any(k == 'aws_access_key_id' for k, *_ in find_secrets('AKIAIOSFODNN7EXAMPLE here'))
    assert any(k == 'jwt' for k, *_ in find_secrets('bearer eyJhbGciOi' + 'a' * 20 + '.' + 'b' * 20 + '.' + 'c' * 20))
    assert find_secrets('the quick brown fox jumps over the lazy dog') == []
    assert _shannon('aaaaaaaa') < _shannon('a9Fk2Lp8Qz')


def test_texts_only_flags_pii_and_secrets_by_index():
    r = client.post('/analyze/scene', json={'protocol': 1, 'texts': [
        'Your order shipped.',
        'Reach Ada at ada.lovelace@x.io',
        'export API_KEY=ghp_' + 'z' * 40,
    ]})
    assert r.status_code == 200
    body = r.json()
    assert body['ocrEngine'] is None and body['lines'] == []
    by_index = {f['index']: f for f in body['textFindings']}
    assert set(by_index) == {1, 2}
    assert 'EMAIL_ADDRESS' in by_index[1]['pii']
    assert by_index[2]['secrets']


def test_image_lines_get_redaction_boxes_for_pii_lines():
    r = client.post('/analyze/scene', json={
        'protocol': 1,
        'imageBase64': _png_b64('Order shipped today', 'email ada.lovelace@analytical.co'),
    })
    assert r.status_code == 200
    body = r.json()
    assert body['ocrEngine'] == 'rapidocr-ppocrv4'
    assert body['lines']
    redacted = [ln for ln in body['lines'] if ln['redact']]
    assert redacted, 'the email line should be marked for redaction'
    assert all(len(b) == 4 for b in body['redactions'])
    assert len(body['redactions']) == len(redacted)
    assert 'text' not in body['lines'][0]   # never returns recognised text


def _face_png_b64() -> str:
    import base64
    from pathlib import Path
    p = Path(__file__).resolve().parent.parent / 'fixtures' / 'faces' / 'single-face.png'
    return base64.b64encode(p.read_bytes()).decode()


def test_scene_with_a_face_image_adds_face_boxes_to_redactions():
    r = client.post('/analyze/scene', json={'protocol': 1, 'imageBase64': _face_png_b64()})
    assert r.status_code == 200
    body = r.json()
    assert body['faceDetection'] == 'ok'
    assert body['faceEngine'] == 'yunet-2023mar'
    assert len(body['faces']) == 1
    fbox = tuple(body['faces'][0]['box'])
    assert len(fbox) == 4
    # the face box is fed into the SAME redaction list as sensitive OCR lines
    assert any(tuple(b) == fbox for b in body['redactions'])
    assert 0.7 <= body['faces'][0]['score'] <= 1.0


def test_scene_face_detector_failure_withholds_only_the_face_category(monkeypatch):
    # PARTIAL FAILURE: YuNet errors while OCR/PII succeed. The scene must still return 200
    # with faces=[], faceDetection='unavailable' -- the whole scan is NOT failed, but no
    # face region is silently passed through either.
    from server import faces as faces_mod

    def _boom(*_a, **_k):
        raise faces_mod.FacesUnavailable('simulated YuNet crash')

    monkeypatch.setattr(faces_mod, 'detect_faces', _boom)
    r = client.post('/analyze/scene', json={
        'protocol': 1,
        'imageBase64': _png_b64('Order shipped', 'email ada.lovelace@analytical.co'),
    })
    assert r.status_code == 200
    body = r.json()
    assert body['faceDetection'] == 'unavailable'
    assert body['faces'] == []
    assert body['faceEngine'] is None
    # OCR + PII redaction is unaffected by the face failure
    assert body['ocrEngine'] == 'rapidocr-ppocrv4'
    assert any(ln['redact'] for ln in body['lines'])
    assert body['redactions']


def _png_b64_gapped(left: str, right: str, gap_px: int):
    """One row: `left`, then `right` starting `gap_px` after `left` ends. A small gap makes
    OCR emit two adjacent runs -- the split-value case span reconstruction must rejoin."""
    from PIL import Image, ImageDraw
    img = Image.new('RGB', (720, 80), 'white')
    d = ImageDraw.Draw(img)
    d.text((16, 30), left, fill='black')
    lw = d.textlength(left)
    d.text((16 + lw + gap_px, 30), right, fill='black')
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode()


def test_split_phone_across_two_adjacent_ocr_runs_redacts_both():
    # A 10-digit number OCR-split into two 5-digit runs ~20px apart (OCR emits two runs at
    # this gap). Neither half is a phone; the rejoined "95382 71605" is -> both runs redacted.
    r = client.post('/analyze/scene', json={
        'protocol': 1, 'imageBase64': _png_b64_gapped('95382', '71605', gap_px=20),
    })
    assert r.status_code == 200
    body = r.json()
    redacted = [ln for ln in body['lines'] if ln['redact']]
    assert len(redacted) == 2, f'expected both fragment runs redacted, got {body["lines"]}'
    assert all(ln['pii'] for ln in redacted)
    assert len(body['redactions']) == 2


def test_intact_single_run_email_still_works_even_with_ocr_space_noise():
    # OCR tends to insert spurious spaces inside long tokens; the whitespace-collapsed
    # variant of the single run must still recognise the email.
    r = client.post('/analyze/scene', json={
        'protocol': 1, 'imageBase64': _png_b64('contact karan.mehta3@testcorp-3.test'),
    })
    assert r.status_code == 200
    assert [ln for ln in r.json()['lines'] if ln['redact']]


@pytest.mark.parametrize('fid, want', [
    ('email-tuning-03', 'EMAIL_ADDRESS'),
    ('email-holdout-07', 'EMAIL_ADDRESS'),
    ('phone-tuning-05', 'PHONE_NUMBER'),
    ('phone-holdout-09', 'PHONE_NUMBER'),
])
def test_frozen_phase2_split_value_fixtures_are_covered_by_span_reconstruction(fid, want):
    # These 4 frozen fixtures render a value wrapped across two lines -- OCR emits stacked
    # fragments, neither valid alone. Historically leaked (email 66.7% / phone 71.4% text
    # recall); span reconstruction must now redact BOTH fragment runs and NOT the label
    # run beneath them.
    import base64 as _b64
    from pathlib import Path
    png = Path(__file__).resolve().parents[1] / 'fixtures' / 'phase2' / 'screenshots' / f'{fid}.png'
    r = client.post('/analyze/scene', json={
        'protocol': 1, 'imageBase64': 'data:image/png;base64,' + _b64.b64encode(png.read_bytes()).decode(),
    })
    assert r.status_code == 200
    lines = r.json()['lines']
    redacted = [ln for ln in lines if ln['redact']]
    assert len(redacted) == 2, f'{fid}: expected exactly the 2 value fragments, got {lines}'
    assert all(want in ln['pii'] for ln in redacted)


def test_reconstruction_does_not_over_mask_two_benign_adjacent_words():
    # "Free returns" -- two adjacent benign words must NOT be merged into a false positive.
    r = client.post('/analyze/scene', json={
        'protocol': 1, 'imageBase64': _png_b64_gapped('Free', 'returns', gap_px=8),
    })
    assert r.status_code == 200
    assert [ln for ln in r.json()['lines'] if ln['redact']] == []


def test_requires_image_or_texts():
    assert client.post('/analyze/scene', json={'protocol': 1}).status_code == 422


@pytest.mark.parametrize('body', [
    {'protocol': 1, 'texts': ['x'], 'extra': 1},
    {'protocol': 2, 'texts': ['x']},
    {'protocol': 1, 'texts': ['x' * 4001]},
    {'protocol': 1, 'texts': ['x'] * 2001},
])
def test_rejects_bad_bodies(body):
    assert client.post('/analyze/scene', json=body).status_code == 422


def test_loopback_only():
    r = client.post('/analyze/scene', json={'protocol': 1, 'texts': ['ada@x.io']},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403


def test_exact_pinned_extension_origin_is_allowed(monkeypatch, tmp_path):
    from server import analyzer
    pinned = tmp_path / 'extension-id.txt'
    pinned.write_text('a' * 32)
    monkeypatch.setattr(analyzer, 'DEV_EXTENSION_ID_PATH', pinned)
    r = client.post('/analyze/scene', json={'protocol': 1, 'texts': ['ordinary text']},
                    headers={'origin': f"chrome-extension://{'a' * 32}"})
    assert r.status_code == 200


# --- /analyze/scene-text-only: client-vision migration Task 5 (docs/CLIENT-VISION-MIGRATION.md).
# extension/client-ocr.ts recognises text IN-BROWSER; this endpoint receives the recognised
# (text, box) lines and does PII/secrets scanning only -- no OCR, no image, no faces.

def test_client_ocr_lines_get_redaction_boxes_for_pii_lines():
    r = client.post('/analyze/scene-text-only', json={'protocol': 1, 'ocrLines': [
        {'text': 'Order shipped today', 'box': [10, 10, 200, 20]},
        {'text': 'email ada.lovelace@analytical.co', 'box': [10, 40, 250, 20]},
    ]})
    assert r.status_code == 200
    body = r.json()
    assert body['ocrEngine'] == 'client-ocr-onnxruntime-web'
    assert body['faceEngine'] is None and body['faces'] == [] and body['faceDetection'] == 'ok'
    redacted = [ln for ln in body['lines'] if ln['redact']]
    assert redacted, 'the email line should be marked for redaction'
    assert all(len(b) == 4 for b in body['redactions'])
    assert len(body['redactions']) == len(redacted)
    assert 'text' not in body['lines'][0]   # never returns recognised text, same as /scene


def test_client_ocr_split_value_across_two_adjacent_lines_redacts_both():
    # Same span-reconstruction pass /analyze/scene uses (shared helper) -- a value OCR-split
    # into two adjacent boxes on one row must still redact both.
    r = client.post('/analyze/scene-text-only', json={'protocol': 1, 'ocrLines': [
        {'text': '95382', 'box': [10, 10, 60, 24]},
        {'text': '71605', 'box': [78, 10, 60, 24]},
    ]})
    assert r.status_code == 200
    body = r.json()
    redacted = [ln for ln in body['lines'] if ln['redact']]
    assert len(redacted) == 2, f'expected both fragment runs redacted, got {body["lines"]}'
    assert all(ln['pii'] for ln in redacted)
    assert len(body['redactions']) == 2


def test_client_ocr_text_only_texts_field_flags_pii_and_secrets_by_index():
    r = client.post('/analyze/scene-text-only', json={'protocol': 1, 'texts': [
        'Your order shipped.',
        'Reach Ada at ada.lovelace@x.io',
        'export API_KEY=ghp_' + 'z' * 40,
    ]})
    assert r.status_code == 200
    body = r.json()
    assert body['ocrEngine'] is None and body['lines'] == []
    by_index = {f['index']: f for f in body['textFindings']}
    assert set(by_index) == {1, 2}
    assert 'EMAIL_ADDRESS' in by_index[1]['pii']
    assert by_index[2]['secrets']


def test_client_ocr_parity_with_image_based_scene_for_the_same_text():
    # The SAME recognised text, through both endpoints, must agree on the redaction verdict --
    # this is the whole point of sharing _scan_ocr_lines between them.
    line1, line2 = 'Order shipped today', 'email ada.lovelace@analytical.co'
    r_image = client.post('/analyze/scene', json={
        'protocol': 1, 'imageBase64': _png_b64(line1, line2),
    })
    r_client = client.post('/analyze/scene-text-only', json={
        'protocol': 1, 'ocrLines': [
            {'text': line1, 'box': [10.0, 10.0, 200.0, 20.0]},
            {'text': line2, 'box': [10.0, 40.0, 250.0, 20.0]},
        ],
    })
    assert r_image.status_code == 200 and r_client.status_code == 200
    image_redacted = any(ln['redact'] for ln in r_image.json()['lines'])
    client_redacted = any(ln['redact'] for ln in r_client.json()['lines'])
    assert image_redacted and client_redacted


def test_client_ocr_requires_lines_or_texts():
    assert client.post('/analyze/scene-text-only', json={'protocol': 1}).status_code == 422


@pytest.mark.parametrize('body', [
    {'protocol': 1, 'texts': ['x'], 'extra': 1},
    {'protocol': 2, 'texts': ['x']},
    {'protocol': 1, 'ocrLines': [{'text': 'x', 'box': [0, 0, 1, 1]}], 'extra': 1},
    {'protocol': 1, 'ocrLines': [{'text': 'x'}]},  # missing box
])
def test_client_ocr_rejects_bad_bodies(body):
    assert client.post('/analyze/scene-text-only', json=body).status_code == 422


def test_client_ocr_loopback_only():
    r = client.post('/analyze/scene-text-only', json={'protocol': 1, 'texts': ['ada@x.io']},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403


# --- /analyze/faces-only: called ALONGSIDE /analyze/scene-text-only when CLIENT_OCR_ENABLED is
# on, so client-side OCR does not silently drop face redaction (faces aren't migrated yet).

def test_faces_only_detects_a_face_and_matches_scene_endpoint():
    r = client.post('/analyze/faces-only', json={'protocol': 1, 'imageBase64': _face_png_b64()})
    assert r.status_code == 200
    body = r.json()
    assert body['faceEngine'] == 'yunet-2023mar'
    assert body['faceDetection'] == 'ok'
    assert len(body['faces']) == 1
    assert 0.7 <= body['faces'][0]['score'] <= 1.0

    # Same image through /analyze/scene must find the SAME face -- this endpoint is not a
    # different code path with different behaviour, just a narrower surface.
    r_scene = client.post('/analyze/scene', json={'protocol': 1, 'imageBase64': _face_png_b64()})
    assert r_scene.json()['faces'] == body['faces']


def test_faces_only_detector_failure_is_unavailable_not_a_500(monkeypatch):
    from server import faces as faces_mod

    def _boom(*_a, **_k):
        raise faces_mod.FacesUnavailable('simulated YuNet crash')

    monkeypatch.setattr(faces_mod, 'detect_faces', _boom)
    r = client.post('/analyze/faces-only', json={'protocol': 1, 'imageBase64': _face_png_b64()})
    assert r.status_code == 200
    body = r.json()
    assert body['faceDetection'] == 'unavailable'
    assert body['faces'] == []
    assert body['faceEngine'] is None


def test_faces_only_requires_valid_image():
    assert client.post('/analyze/faces-only', json={'protocol': 1}).status_code == 422
    assert client.post('/analyze/faces-only', json={'protocol': 1, 'imageBase64': 'not-b64!!'}).status_code == 422


def test_faces_only_loopback_only():
    r = client.post('/analyze/faces-only', json={'protocol': 1, 'imageBase64': _face_png_b64()},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403

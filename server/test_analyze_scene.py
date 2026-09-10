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

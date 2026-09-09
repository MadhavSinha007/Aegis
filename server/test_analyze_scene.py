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

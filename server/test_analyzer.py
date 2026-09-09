"""POST /analyze/ocr — the device-local analyzer (A1 shape + A2 real OCR).

Runs on .venv-analyzer (CPython 3.12):
    .venv-analyzer/Scripts/python.exe -m pytest server/test_analyzer.py -q
"""
import base64
import io
import struct
import zlib

import pytest
from fastapi.testclient import TestClient

from server.analyzer import analyzer_app

client = TestClient(analyzer_app)


def _blank_png(width: int = 8, height: int = 8) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    raw = b''.join(b'\x00' + b'\xff\xff\xff' * width for _ in range(height))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')


BLANK_B64 = base64.b64encode(_blank_png()).decode()


def _text_png_b64(text: str) -> str:
    from PIL import Image, ImageDraw
    img = Image.new('RGB', (420, 90), 'white')
    d = ImageDraw.Draw(img)
    d.text((14, 26), text, fill='black')
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return base64.b64encode(buf.getvalue()).decode()


def test_health():
    r = client.get('/health')
    assert r.status_code == 200 and r.json()['service'] == 'analyzer'


def test_blank_image_returns_no_lines():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': BLANK_B64})
    assert r.status_code == 200
    body = r.json()
    assert body['protocol'] == 1 and body['lines'] == []


def test_reads_rendered_text():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': _text_png_b64('Invoice 90210')})
    assert r.status_code == 200
    body = r.json()
    joined = ' '.join(line['text'] for line in body['lines']).lower()
    assert 'invoice' in joined or '90210' in joined
    for line in body['lines']:
        x, y, w, h = line['box']
        assert w > 0 and h > 0 and 0.0 <= line['score'] <= 1.0


def test_accepts_data_url_prefix_and_dpr():
    r = client.post('/analyze/ocr', json={
        'protocol': 1, 'imageBase64': f'data:image/png;base64,{BLANK_B64}', 'devicePixelRatio': 2.0,
    })
    assert r.status_code == 200


@pytest.mark.parametrize('body', [
    {'protocol': 1, 'imageBase64': BLANK_B64, 'extra': 'nope'},
    {'protocol': 2, 'imageBase64': BLANK_B64},
    {'protocol': 1, 'imageBase64': 'not base64 !!!!'},
    {'protocol': 1, 'imageBase64': base64.b64encode(b'GIF89a....').decode()},
    {'protocol': 1},
    {'protocol': 1, 'imageBase64': BLANK_B64, 'devicePixelRatio': 99},
])
def test_rejects_bad_bodies_without_echo(body, caplog):
    r = client.post('/analyze/ocr', json=body)
    assert r.status_code == 422
    assert r.json() == {'error': 'invalid analyzer request'}
    assert 'GIF89a' not in (r.text + caplog.text)


def test_refuses_cross_origin_caller():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': BLANK_B64},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403
    assert r.json() == {'error': 'analyzer is loopback-only'}


def test_allows_loopback_origin():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': BLANK_B64},
                    headers={'origin': 'http://localhost:8271'})
    assert r.status_code == 200


def test_oversized_image_rejected():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': 'A' * 12_000_001})
    assert r.status_code == 422

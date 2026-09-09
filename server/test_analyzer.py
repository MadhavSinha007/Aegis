"""POST /analyze/ocr -- the device-local analyzer skeleton (A1).

The endpoint must accept a bounded base64 PNG, reject non-PNG / non-base64 / oversized /
extra-key bodies with 422 and no echo, refuse a cross-origin caller, and never log content.
"""
import base64
import struct
import zlib

import pytest
from fastapi.testclient import TestClient

from server.main import app

client = TestClient(app)


def _png(width: int = 4, height: int = 4) -> bytes:
    """Smallest valid PNG: signature + IHDR + one IDAT + IEND."""
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)
    raw = b''.join(b'\x00' + b'\x00\x00\x00' * width for _ in range(height))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b'')


PNG_B64 = base64.b64encode(_png()).decode()


def test_stub_returns_empty_line_list():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': PNG_B64})
    assert r.status_code == 200
    body = r.json()
    assert body == {'protocol': 1, 'engine': 'stub', 'lines': []}


def test_accepts_a_data_url_prefix_and_a_dpr():
    r = client.post('/analyze/ocr', json={
        'protocol': 1, 'imageBase64': f'data:image/png;base64,{PNG_B64}', 'devicePixelRatio': 2.0,
    })
    assert r.status_code == 200


@pytest.mark.parametrize('body', [
    {'protocol': 1, 'imageBase64': PNG_B64, 'extra': 'nope'},                 # extra key
    {'protocol': 2, 'imageBase64': PNG_B64},                                  # wrong protocol
    {'protocol': 1, 'imageBase64': 'not base64 !!!!'},                        # not base64
    {'protocol': 1, 'imageBase64': base64.b64encode(b'GIF89a....').decode()}, # not a PNG
    {'protocol': 1},                                                          # missing image
    {'protocol': 1, 'imageBase64': PNG_B64, 'devicePixelRatio': 99},          # dpr out of range
])
def test_rejects_bad_bodies_without_echo(body, caplog):
    r = client.post('/analyze/ocr', json=body)
    assert r.status_code == 422
    assert r.json() == {'error': 'Invalid planner request'}
    assert 'GIF89a' not in (r.text + caplog.text)


def test_refuses_a_cross_origin_caller():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': PNG_B64},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403
    assert r.json() == {'error': 'analyzer is loopback-only'}


def test_allows_a_loopback_origin():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': PNG_B64},
                    headers={'origin': 'http://localhost:8171'})
    assert r.status_code == 200


def test_oversized_image_is_rejected():
    r = client.post('/analyze/ocr', json={'protocol': 1, 'imageBase64': 'A' * 12_000_001})
    assert r.status_code == 422

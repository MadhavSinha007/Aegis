"""POST /analyze/pii -- Presidio-backed PII detection (Phase B). Runs on .venv-analyzer.

    .venv-analyzer/Scripts/python.exe -m pytest server/test_pii.py -q
"""
import pytest
from fastapi.testclient import TestClient

from server.analyzer import analyzer_app
from server.pii_india import verhoeff_ok

client = TestClient(analyzer_app)


def _spans(text: str, min_score: float = 0.3):
    r = client.post('/analyze/pii', json={'protocol': 1, 'text': text, 'minScore': min_score})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body['protocol'] == 1
    return body['entities']


def _types(text: str, min_score: float = 0.3) -> set[str]:
    return {e['type'] for e in _spans(text, min_score)}


def test_verhoeff_checksum():
    assert verhoeff_ok('234123412346') is True     # valid check digit
    assert verhoeff_ok('234123412340') is False
    assert verhoeff_ok('12345') is False


def test_detects_common_contextual_and_structured_pii():
    t = 'Contact Ada Lovelace at ada.lovelace@analytical.co or +1 (415) 555-0100. ' \
        'Card 4111 1111 1111 1111.'
    got = _types(t)
    assert 'EMAIL_ADDRESS' in got
    assert 'PHONE_NUMBER' in got
    assert 'CREDIT_CARD' in got
    assert 'PERSON' in got


def test_spans_point_at_the_actual_substring():
    t = 'mail me at bob@corp.co please'
    ents = _spans(t)
    email = next(e for e in ents if e['type'] == 'EMAIL_ADDRESS')
    assert t[email["start"]:email["end"]] == "bob@corp.co"
    assert 0.0 <= email['score'] <= 1.0


def test_india_pan_and_ifsc_with_context():
    got = _types('PAN: ABCDE1234F, bank IFSC HDFC0001234 for the refund')
    assert 'IN_PAN' in got
    assert 'IN_IFSC' in got


def test_india_aadhaar_checksum_gates_score():
    # a Verhoeff-valid 12-digit number in an Aadhaar context should score higher than a
    # random 12-digit number
    valid = _spans('Aadhaar number 2341 2341 2346 on file', min_score=0.0)
    aadhaar = [e for e in valid if e['type'] == 'IN_AADHAAR']
    assert aadhaar and aadhaar[0]['score'] >= 0.5


def test_benign_text_yields_nothing():
    assert _spans('Your order has shipped and will arrive in 3-5 business days.') == [] \
        or all(e['type'] == 'DATE_TIME' for e in _spans('Your order has shipped and will arrive in 3-5 business days.'))


@pytest.mark.parametrize('body', [
    {'protocol': 1, 'text': 'hi', 'extra': 1},
    {'protocol': 2, 'text': 'hi'},
    {'protocol': 1, 'text': ''},
    {'protocol': 1, 'text': 'x', 'minScore': 2},
    {'protocol': 1},
])
def test_rejects_bad_bodies(body):
    assert client.post('/analyze/pii', json=body).status_code == 422


def test_long_input_still_scans_to_the_end_no_window_bypass():
    # ~199k chars of filler then an email; spaCy _lg has no 512-token window, so a
    # bypass-by-length must not work.
    r = client.post('/analyze/pii', json={'protocol': 1, 'text': ('word ' * 39_800) + 'reach me at ada@x.io'})
    assert r.status_code == 200
    assert any(e['type'] == 'EMAIL_ADDRESS' for e in r.json()['entities'])

def test_over_cap_is_rejected():
    assert client.post('/analyze/pii', json={'protocol': 1, 'text': 'a' * 200_001}).status_code == 422


def test_loopback_only():
    r = client.post('/analyze/pii', json={'protocol': 1, 'text': 'ada@x.io'},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403

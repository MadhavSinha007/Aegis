"""POST /analyze/field-value -- Signal 2 of layered field sensitivity. Runs on .venv-analyzer.

    .venv-analyzer/Scripts/python.exe -m pytest server/test_field_value.py -q
"""
import pytest

from fastapi.testclient import TestClient

from server.analyzer import analyzer_app

client = TestClient(analyzer_app)


def _classify(value: str) -> dict:
    r = client.post('/analyze/field-value', json={'protocol': 1, 'value': value})
    assert r.status_code == 200, r.text
    return r.json()


def test_verhoeff_valid_aadhaar_reports_checksum_passed_and_high_score():
    got = _classify('2341 2341 2346')
    assert got['entityType'] == 'IN_AADHAAR'
    assert got['checksumPassed'] is True
    assert got['score'] >= 0.5


def test_verhoeff_invalid_12_digits_not_flagged_aadhaar_with_checksum():
    got = _classify('2341 2341 2340')  # wrong check digit
    # either not classified as Aadhaar, or classified without a passing checksum
    assert not (got['entityType'] == 'IN_AADHAAR' and got['checksumPassed'])


def test_pan_shape_is_high_entity_without_a_checksum():
    # A bare 10-char token is ambiguous (spaCy may call it PERSON); with a hint of PAN
    # context the structured recogniser wins. Either way it must not report a passing
    # checksum -- PAN has no check digit in this build.
    got = _classify('PAN ABCDE1234F')
    assert got['entityType'] == 'IN_PAN'
    assert got['checksumPassed'] is False


def test_email_value_classifies_as_email():
    got = _classify('ada.lovelace@example.co')
    assert got['entityType'] == 'EMAIL_ADDRESS'


def test_plain_value_yields_no_entity():
    got = _classify('Panchkula')
    # a place name may come back as LOCATION or nothing; either way not an identity entity
    assert got['entityType'] in (None, 'LOCATION', 'PERSON')
    assert got['checksumPassed'] is False


def test_response_never_echoes_the_value():
    got = _classify('2341 2341 2346')
    assert '2341' not in str(got)


@pytest.mark.parametrize('body', [
    {'protocol': 1},                                  # missing value
    {'protocol': 1, 'value': ''},                     # empty
    {'protocol': 2, 'value': 'x'},                    # wrong protocol
    {'protocol': 1, 'value': 'a' * 513},              # over cap
    {'protocol': 1, 'value': 'x', 'extra': 1},        # extra key
])
def test_rejects_bad_bodies(body):
    assert client.post('/analyze/field-value', json=body).status_code == 422


def test_loopback_only():
    r = client.post('/analyze/field-value', json={'protocol': 1, 'value': 'ada@x.io'},
                    headers={'origin': 'https://evil.example'})
    assert r.status_code == 403

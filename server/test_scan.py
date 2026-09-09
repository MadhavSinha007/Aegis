"""POST /scan — the merged extension's Phase 1 perception check.

The server must accept a bounded counts-only summary, return a pixel-budget verdict,
and reject anything with an unknown key, a non-numeric value, or an out-of-range
count — without echoing or logging the rejected body.
"""
import pytest
from fastapi.testclient import TestClient

from server.main import app

client = TestClient(app)

VALID = {
    'protocol': 1,
    'elements': 40,
    'opaqueRegions': 3,
    'sensitiveHigh': 1,
    'sensitiveLow': 2,
    'textRuns': 55,
    'crossOriginFrames': 0,
    'opaquePixels': 24_000,
    'viewportPixels': 1_920_000,
}


def test_within_budget_verdict():
    r = client.post('/scan', json=VALID)
    assert r.status_code == 200
    v = r.json()
    assert v == {
        'protocol': 1,
        'pixelBudgetPct': pytest.approx(1.25),
        'withinBudget': True,
        'pixelPassRegions': 3,
        'sensitiveFields': 3,
        'note': 'within pixel budget',
    }


def test_over_budget_flags_loose_filter():
    r = client.post('/scan', json={**VALID, 'opaquePixels': 960_000})  # 50% of viewport
    assert r.status_code == 200
    v = r.json()
    assert v['withinBudget'] is False
    assert v['pixelBudgetPct'] == 50.0
    assert v['note'] == 'pixel budget exceeded: opaque-region filter likely too loose'


def test_boundary_at_20_percent_is_within():
    r = client.post('/scan', json={**VALID, 'opaquePixels': VALID['viewportPixels'] // 5})
    assert r.status_code == 200
    assert r.json()['withinBudget'] is True


@pytest.mark.parametrize('change', [
    {'url': 'https://example.test'},           # unknown key
    {'title': 'secret order'},                 # unknown key / smuggled string
    {'elements': 'lots'},                      # non-numeric
    {'elements': -1},                          # negative count
    {'viewportPixels': 0},                     # must be >= 1
    {'textRuns': 2_000_000},                   # over the count ceiling
    {'protocol': 2},                           # wrong protocol
    {'opaquePixels': 10 ** 12},               # implausible vs viewport
])
def test_rejects_without_echo_or_log(change, caplog):
    body = {**VALID, **change}
    r = client.post('/scan', json=body)
    assert r.status_code == 422
    assert r.json() == {'error': 'Invalid planner request'}
    for value in change.values():
        assert str(value) not in r.text
    assert 'secret' not in (r.text + caplog.text)


def test_missing_field_is_rejected():
    incomplete = {k: v for k, v in VALID.items() if k != 'opaquePixels'}
    r = client.post('/scan', json=incomplete)
    assert r.status_code == 422

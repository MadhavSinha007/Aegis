"""Tests for the MCP bridge (server/mcp_bridge.py) -- the lease/poll queue between an
MCP-connected agent (server/mcp_server.py's tools) and the extension's relay page. This module
never scans/validates/executes; these tests only check the queue's own contract: contract-level
refusal parity with a Qwen proposal (server/contract.py, unchanged), "no relay connected"/"busy"/
"timeout" behavior, and that the tool-facing/relay-facing split behaves as documented. The
on-device validator itself is covered by tests/local-validator.test.ts; nothing here duplicates
those checks."""
import threading
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from server import mcp_bridge
from server.chat import allowed
from server.mcp_bridge import create_mcp_bridge_router


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(mcp_bridge, '_JOB_TIMEOUT_S', 0.3)
    monkeypatch.setattr(mcp_bridge, '_RELAY_STALE_S', 5.0)
    app = FastAPI()
    app.include_router(create_mcp_bridge_router(allowed))
    return TestClient(app)


def test_scan_page_refused_when_no_relay_connected(client):
    r = client.post('/api/mcp/scan_page')
    assert r.status_code == 503
    assert 'relay' in r.json()['error'].lower() or 'connected' in r.json()['error'].lower()


def test_no_pending_job_reports_null(client):
    r = client.get('/api/mcp/next')
    assert r.status_code == 200
    assert r.json() == {'job': None}


def test_full_round_trip_scan_page(client):
    # A relay poll marks the relay as "connected" for _RELAY_STALE_S -- exercise that first,
    # same as the real relay page's poll loop would.
    assert client.get('/api/mcp/next').json() == {'job': None}

    result_holder = {}

    def call_scan_page():
        result_holder['response'] = client.post('/api/mcp/scan_page')

    t = threading.Thread(target=call_scan_page)
    t.start()
    # Poll until the job actually lands (the background thread's POST needs a moment to reach
    # the enqueue() await).
    job = None
    for _ in range(50):
        job = client.get('/api/mcp/next').json()['job']
        if job:
            break
        time.sleep(0.02)
    assert job is not None
    assert job['kind'] == 'scan_page'

    posted = client.post(f"/api/mcp/next/{job['id']}/result",
                          json={'ok': True, 'context': {'schema_version': '1.2.1'}})
    assert posted.status_code == 200
    t.join(timeout=2)
    response = result_holder['response']
    assert response.status_code == 200
    assert response.json() == {'ok': True, 'context': {'schema_version': '1.2.1'}}


def test_timeout_when_relay_never_answers(client):
    client.get('/api/mcp/next')  # mark relay connected
    started = time.monotonic()
    r = client.post('/api/mcp/scan_page')
    elapsed = time.monotonic() - started
    assert r.status_code == 504
    assert elapsed < 2.0  # bounded by the shrunk _JOB_TIMEOUT_S, not hanging indefinitely


def test_second_concurrent_job_is_refused_busy(client):
    client.get('/api/mcp/next')  # mark relay connected

    def call_scan_page():
        client.post('/api/mcp/scan_page')

    t = threading.Thread(target=call_scan_page)
    t.start()
    time.sleep(0.05)  # let the first request actually enqueue
    r = client.post('/api/mcp/get_fillable_kinds')
    assert r.status_code == 409
    t.join(timeout=2)


def test_result_for_unknown_job_id_is_refused(client):
    r = client.post('/api/mcp/next/does-not-exist/result', json={'ok': True})
    assert r.status_code == 409


# --- Contract-level refusal parity: a malformed/malicious propose_action or execute_approved
# call is refused BEFORE the relay/extension is ever asked, exactly as an equivalent Qwen
# Schema B proposal already is by server/contract.py's assert_action_plan (unchanged). ---

@pytest.mark.parametrize('actions', [
    [{'type': 'fill', 'ref': 'not-a-uuid', 'value_ref': 'USERNAME_1', 'rationale': 'x', 'url': None}],
    [{'type': 'fill', 'ref': '11111111-1111-4111-8111-111111111111', 'value_ref': 'literal@value.com', 'rationale': 'x', 'url': None}],
    [{'type': 'navigate', 'ref': '11111111-1111-4111-8111-111111111111', 'value_ref': None, 'rationale': 'x', 'url': 'https://evil.test'}],  # navigate must use ref "*"
    [{'type': 'navigate', 'ref': '*', 'value_ref': None, 'rationale': 'x', 'url': None}],  # navigate requires a url
    [{'type': 'unknown-type', 'ref': '*', 'value_ref': None, 'rationale': 'x', 'url': None}],
    [{'type': 'fill', 'ref': '11111111-1111-4111-8111-111111111111', 'value_ref': 'USERNAME_1', 'rationale': 'x' * 500, 'url': None}],
])
def test_propose_action_refuses_malformed_plan_before_asking_the_relay(client, actions):
    r = client.post('/api/mcp/propose_action', json={'actions': actions})
    assert r.status_code == 422
    assert 'Refused' in r.json()['error']
    # Refused at the contract layer -- never even reached the "not connected" relay check.
    assert 'relay' not in r.json()['error'].lower()


def test_execute_approved_refuses_the_same_malformed_shapes(client):
    r = client.post('/api/mcp/execute_approved', json={
        'actions': [{'type': 'fill', 'ref': '*', 'value_ref': 'USERNAME_1', 'rationale': 'x', 'url': None}],
    })
    assert r.status_code == 422


def test_propose_action_valid_shape_reaches_the_not_connected_relay_check(client):
    r = client.post('/api/mcp/propose_action', json={
        'actions': [{'type': 'fill', 'ref': '11111111-1111-4111-8111-111111111111',
                     'value_ref': 'USERNAME_1', 'rationale': 'has a stored value', 'url': None}],
    })
    assert r.status_code == 503  # contract-valid, so it proceeds to "no relay connected"

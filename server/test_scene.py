import json

import httpx
import pytest
from fastapi.testclient import TestClient

from server import main
from server.scene_test_data import request


def invalid_requests():
    p = request(); p.pop('scene'); yield p
    p = request(); p.pop('scene'); p['protocol'] = 1; yield p
    p = request(); p['scene']['controls'][0]['target'] = p['taskId']; yield p
    p = request(); p['scene']['controls'][0]['state'] = 'filled'; yield p
    p = request(); p['scene']['privateCapabilities'][0]['available'] = False; yield p
    p = request(); p['scene']['localVision']['pixelsShared'] = 0; yield p
    p = request(); p['scene']['localVision']['ocrTextShared'] = True; yield p
    p = request(); p['scene']['url'] = 'https://private.example/secret'; yield p
    p = request(); p['scene']['controls'][0]['label'] = 'Private Road'; yield p
    p = request(); p['scene']['controls'] *= 2; yield p
    p = request(); p['scene']['allowedActions'] = ['submit']; yield p
    p = request(); p['scene']['localVision']['status'] = 'failed'; yield p


@pytest.mark.parametrize('payload', list(invalid_requests()))
def test_bad_scene_never_reaches_model(payload, monkeypatch):
    monkeypatch.setattr(main, 'PLANNER_MODE', 'vlm')
    async def forbidden(*args, **kwargs):
        pytest.fail('invalid scene reached model')
    monkeypatch.setattr(main, 'plan_action', forbidden)
    response = TestClient(main.app).post('/plan', json=payload)
    assert response.status_code == 422
    assert response.json() == {'error': 'Invalid planner request'}


def test_exact_scene_reaches_model_transport_and_binding_survives(monkeypatch):
    monkeypatch.setattr(main, 'PLANNER_MODE', 'vlm')
    captured = []
    def model(req):
        captured.append(json.loads(req.content))
        return httpx.Response(200, json={'choices': [{'message': {'content':
            '{"action":"fill","target":"Shipping address","valueRef":"ADDRESS_1"}'}}]})
    original = httpx.AsyncClient.__init__
    def client(self, *args, **kwargs):
        kwargs['transport'] = httpx.MockTransport(model)
        original(self, *args, **kwargs)
    monkeypatch.setattr(httpx.AsyncClient, '__init__', client)
    payload = request()
    response = TestClient(main.app).post('/plan', json=payload)
    assert response.status_code == 200
    assert response.json()['target'] == payload['target']
    assert len(captured) == 1
    prompt = captured[0]['messages'][1]['content']
    if isinstance(prompt, list):
        assert all(part['type'] == 'text' for part in prompt)
        prompt = '\n'.join(part['text'] for part in prompt)
    scene_json = prompt.split('Scene JSON:\n', 1)[1].split('\nField label:', 1)[0]
    assert json.loads(scene_json) == payload['scene']
    wire = json.dumps(captured)
    for forbidden in ['data:image', '991 Vault Lane', '14 Baker Rd', 'private.example', 'screenshot']:
        assert forbidden not in wire

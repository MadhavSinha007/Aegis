"""POST /autofill -- protocol 3 multi-field private autofill planner.

The server pairs opaque field targets with same-kind opaque value refs and returns closed
fill actions. It must never receive or echo page text; a mismatched ref/kind, an unknown
enum, or an extra key is a hard 422 with no echo.
"""
import re

import pytest
from fastapi.testclient import TestClient

from server.main import app

client = TestClient(app)

UUID = '00000000-0000-4000-8000-0000000000'


def _id(n: int) -> str:
    return f'{UUID}{n:02d}'


def scene(controls, caps, *, page='checkout', text='detected'):
    return {
        'pageKind': page,
        'goal': 'fill-personal-fields',
        'controls': controls,
        'privateCapabilities': caps,
        'localVision': {
            'status': 'passed', 'textPresence': text, 'preview': 'local-only-best-effort',
            'pixelsShared': False, 'ocrTextShared': False,
        },
        'allowedActions': ['fill'],
    }


def request(controls, caps):
    return {'protocol': 3, 'taskId': _id(1), 'observationId': _id(2), 'scene': scene(controls, caps)}


FULL_CONTROLS = [
    {'target': _id(10), 'fieldKind': 'given-name', 'state': 'empty'},
    {'target': _id(11), 'fieldKind': 'family-name', 'state': 'empty'},
    {'target': _id(12), 'fieldKind': 'email', 'state': 'empty'},
    {'target': _id(13), 'fieldKind': 'tel', 'state': 'empty'},
    {'target': _id(14), 'fieldKind': 'address-line1', 'state': 'empty'},
    {'target': _id(15), 'fieldKind': 'address-level2', 'state': 'empty'},
    {'target': _id(16), 'fieldKind': 'postal-code', 'state': 'empty'},
]
FULL_CAPS = [
    {'valueRef': 'GIVEN_NAME_1', 'kind': 'given-name', 'available': True},
    {'valueRef': 'FAMILY_NAME_1', 'kind': 'family-name', 'available': True},
    {'valueRef': 'EMAIL_1', 'kind': 'email', 'available': True},
    {'valueRef': 'TEL_1', 'kind': 'tel', 'available': True},
    {'valueRef': 'ADDRESS_LINE1_1', 'kind': 'address-line1', 'available': True},
    {'valueRef': 'ADDRESS_LEVEL2_1', 'kind': 'address-level2', 'available': True},
    {'valueRef': 'POSTAL_CODE_1', 'kind': 'postal-code', 'available': True},
]


def test_pairs_every_matching_field(caplog):
    r = client.post('/autofill', json=request(FULL_CONTROLS, FULL_CAPS))
    assert r.status_code == 200
    plan = r.json()
    assert plan['protocol'] == 3
    assert plan['taskId'] == _id(1) and plan['observationId'] == _id(2)
    pairs = {(a['target'], a['valueRef']) for a in plan['actions']}
    assert pairs == {
        (_id(10), 'GIVEN_NAME_1'), (_id(11), 'FAMILY_NAME_1'), (_id(12), 'EMAIL_1'),
        (_id(13), 'TEL_1'), (_id(14), 'ADDRESS_LINE1_1'), (_id(15), 'ADDRESS_LEVEL2_1'),
        (_id(16), 'POSTAL_CODE_1'),
    }
    for a in plan['actions']:
        assert a['action'] == 'fill'
        assert re.match(r'^[0-9a-f-]{36}$', a['actionId'])
    assert not caplog.text


def test_skips_fields_without_a_matching_capability():
    controls = [
        {'target': _id(10), 'fieldKind': 'given-name', 'state': 'empty'},
        {'target': _id(11), 'fieldKind': 'email', 'state': 'empty'},
    ]
    caps = [{'valueRef': 'GIVEN_NAME_1', 'kind': 'given-name', 'available': True}]
    plan = client.post('/autofill', json=request(controls, caps)).json()
    assert plan['actions'] == [
        {'action': 'fill', 'actionId': plan['actions'][0]['actionId'],
         'target': _id(10), 'valueRef': 'GIVEN_NAME_1'},
    ]


def test_skips_already_filled_controls():
    controls = [
        {'target': _id(10), 'fieldKind': 'given-name', 'state': 'filled'},
        {'target': _id(11), 'fieldKind': 'email', 'state': 'empty'},
    ]
    caps = [
        {'valueRef': 'GIVEN_NAME_1', 'kind': 'given-name', 'available': True},
        {'valueRef': 'EMAIL_1', 'kind': 'email', 'available': True},
    ]
    plan = client.post('/autofill', json=request(controls, caps)).json()
    assert [a['target'] for a in plan['actions']] == [_id(11)]


def test_no_matching_fields_returns_empty_plan():
    controls = [{'target': _id(10), 'fieldKind': 'organization', 'state': 'empty'}]
    caps = [{'valueRef': 'EMAIL_1', 'kind': 'email', 'available': True}]
    plan = client.post('/autofill', json=request(controls, caps)).json()
    assert plan['actions'] == []


@pytest.mark.parametrize('mutate', [
    lambda r: r.update({'label': 'John Smith'}),                       # unknown key
    lambda r: r['scene'].update({'url': 'https://shop.example'}),      # unknown nested key
    lambda r: r['scene']['controls'][0].update({'fieldKind': 'ssn'}),  # off-enum kind
    lambda r: r['scene']['controls'][0].update({'text': 'Name'}),      # smuggled string
    lambda r: r['scene']['privateCapabilities'].__setitem__(
        0, {'valueRef': 'EMAIL_1', 'kind': 'given-name', 'available': True}),  # ref != kind
    lambda r: r['scene']['privateCapabilities'].__setitem__(
        0, {'valueRef': 'GIVEN_NAME_1', 'kind': 'given-name', 'available': False}),  # not available
    lambda r: r.update({'protocol': 2}),                               # wrong protocol
    lambda r: r['scene'].__setitem__('controls', []),                  # empty controls
])
def test_rejects_without_echo(mutate, caplog):
    body = request(FULL_CONTROLS[:1], FULL_CAPS[:1])
    mutate(body)
    r = client.post('/autofill', json=body)
    assert r.status_code == 422
    assert r.json() == {'error': 'Invalid planner request'}
    assert 'John Smith' not in (r.text + caplog.text)


def test_duplicate_control_target_is_rejected():
    controls = [
        {'target': _id(10), 'fieldKind': 'given-name', 'state': 'empty'},
        {'target': _id(10), 'fieldKind': 'email', 'state': 'empty'},
    ]
    r = client.post('/autofill', json=request(controls, FULL_CAPS[:2]))
    assert r.status_code == 422

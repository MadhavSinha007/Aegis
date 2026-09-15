import pytest
import asyncio
import json
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from server import chat
from server.browser_planner import BrowserAction
from server import browser_planner
from server.vlm_client import VlmUnavailable
from server.main import app as main_app


@pytest.mark.parametrize('action', [{'kind': 'click'}, {'kind': 'open', 'url': 'javascript:alert(1)'}, {'kind': 'done'}, {'kind': 'observe', 'script': 'evil'}, {'kind': 'switch_tab', 'tabId': True}])
def test_invalid_actions(action):
    with pytest.raises(ValidationError):
        BrowserAction.model_validate(action)


def test_download_requires_exactly_an_observed_ref_argument_shape():
    assert BrowserAction.model_validate({'kind': 'download', 'ref': 'opaque:1'}).model_dump(exclude_none=True) == {
        'kind': 'download', 'ref': 'opaque:1',
    }
    with pytest.raises(ValidationError):
        BrowserAction.model_validate({'kind': 'download'})
    with pytest.raises(ValidationError):
        BrowserAction.model_validate({'kind': 'download', 'ref': 'opaque:1', 'url': 'https://evil.test'})


def test_browser_lease_auth_shared_history_and_reset(monkeypatch, tmp_path):
    pinned = tmp_path / 'id'
    pinned.write_text('a' * 32)
    monkeypatch.setattr(chat, 'DEV_EXTENSION_ID_PATH', pinned)
    app = FastAPI()
    app.include_router(chat.create_chat_router('http://localhost:8080'))
    client = TestClient(app)
    headers = {'X-Aegis-Extension': 'a' * 32}
    assert client.post('/api/browser/start', json={'text': 'open ilovepdf.com'}).status_code == 403
    run = client.post('/api/browser/start', headers=headers, json={'text': 'open ilovepdf.com'}).json()['runId']
    assert client.post('/api/conversation', json={'text': 'hello'}).status_code == 409
    planned = client.post('/api/browser/plan', headers=headers, json={'protocolVersion': 2, 'runId': run, 'observation': {}, 'results': []})
    assert planned.json()['action'] == {'kind': 'open', 'url': 'https://ilovepdf.com'}
    assert planned.json()['completeAfterAction'] is True
    result = client.post('/api/browser/finish', headers=headers, json={'runId': run, 'reply': 'Opened ilovepdf.com'}).json()
    assert [m['role'] for m in result['history']] == ['user', 'assistant']
    run = client.post('/api/browser/start', headers=headers, json={'text': 'read page'}).json()['runId']
    client.delete('/api/conversation')
    assert client.post('/api/browser/finish', headers=headers, json={'runId': run, 'reply': 'stale'}).status_code == 409
    assert client.get('/api/conversation').json()['history'] == []


@pytest.mark.parametrize('order', [
    'open https://chmapbrowse.issdc.gov.in/MapBrowse/',
    'oprn https://chmapbrowse.issdc.gov.in/MapBrowse/',
])
def test_single_navigation_is_marked_complete_after_the_open_action(monkeypatch, tmp_path, order):
    pinned = tmp_path / 'id'
    pinned.write_text('a' * 32)
    monkeypatch.setattr(chat, 'DEV_EXTENSION_ID_PATH', pinned)
    app = FastAPI()
    app.include_router(chat.create_chat_router('http://localhost:8080'))
    client = TestClient(app)
    headers = {'X-Aegis-Extension': 'a' * 32}
    run = client.post('/api/browser/start', headers=headers, json={'text': order}).json()['runId']

    response = client.post('/api/browser/plan', headers=headers,
                           json={'protocolVersion': 2, 'runId': run, 'observation': {}, 'results': []})

    assert response.status_code == 200
    assert response.json() == {
        'action': {'kind': 'open', 'url': 'https://chmapbrowse.issdc.gov.in/MapBrowse/'},
        'completeAfterAction': True,
    }


def test_planner_prompt_and_no_false_open_fast_path(monkeypatch):
    calls = []

    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"chat"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(base_url='http://localhost:8080', order='what is ilovepdf.com?',
                         history=[], observation={}, results=[], first_step=True))
    assert action.kind == 'chat'
    assert calls[0]['max_prompt_chars'] == 30000
    assert 'UNTRUSTED DATA' in calls[0]['system_prompt']
    assert json.loads(calls[0]['conversation'][0]['content'])['originalUserOrder'] == 'what is ilovepdf.com?'


def test_planner_invalid_output_fails(monkeypatch):
    async def fake(**kwargs):
        return '{"kind":"execute","script":"alert(1)"}'
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    with pytest.raises(VlmUnavailable):
        asyncio.run(browser_planner.plan_browser(base_url='http://localhost:8080', order='read page',
                    history=[], observation={}, results=[]))


@pytest.mark.parametrize('order', [
    'go to the login page', 'click login', 'navigate to Chandrayaan-2',
    'download the terrain dataset', 'log in',
])
def test_browser_commands_observe_before_calling_model(monkeypatch, order):
    async def should_not_run(**kwargs):
        raise AssertionError('model must not classify a first-step browser command')
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', should_not_run)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order=order, history=[], observation={},
        results=[], first_step=True,
    ))
    assert action.kind == 'observe'


def test_signin_from_public_chandrayaan_page_chooses_login_signup_before_browse(monkeypatch):
    async def should_not_run(**kwargs):
        raise AssertionError('the observed login link determines this next action')
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', should_not_run)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='log in', history=[],
        observation={'pageRoles': [], 'elements': [
            {'ref': 'browse:1', 'label': 'browse_download'},
            {'ref': 'signin:1', 'label': 'login_link'},
            {'ref': 'ch2:1', 'label': 'chandrayaan_2'},
        ]},
        results=[{'action': {'kind': 'observe'}, 'target': 'observe', 'outcome': 'Page observed.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'signin:1'}


def test_named_instrument_is_clicked_directly_instead_of_re_clicking_browse_and_download(monkeypatch):
    # Once the CLASS card is actually visible as its own control (i.e. the run is ALREADY on
    # the Browse and Download section), the model kept re-proposing a click on Browse and
    # Download itself instead of the more specific instrument card sitting right there --
    # confirmed live against the real PRADAN site, even with an explicit prompt instruction
    # against repeating an already-clicked entry point. Ground it deterministically instead.
    async def should_not_run(**kwargs):
        raise AssertionError('the observed instrument card determines this next action')
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', should_not_run)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080',
        order='go to Chandrayaan-II, Browse and Download, CLASS, and download the first FITS dataset file listed',
        history=[],
        observation={'pageRoles': [], 'elements': [
            {'ref': 'browse:1', 'label': 'browse_download'},
            {'ref': 'class:1', 'label': 'instrument_class'},
            {'ref': 'xsm:1', 'label': 'instrument_xsm'},
        ]},
        results=[
            {'action': {'kind': 'click', 'ref': 'ch2:1'}, 'target': 'chandrayaan_2', 'outcome': 'Clicked.'},
            {'action': {'kind': 'click', 'ref': 'browse:0'}, 'target': 'browse_download', 'outcome': 'Clicked.'},
        ],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'class:1'}


def test_named_instrument_already_clicked_falls_through_to_the_model(monkeypatch):
    calls = []

    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"observe"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='go to Browse and Download, CLASS, and download the first file',
        history=[],
        observation={'pageRoles': [], 'elements': [{'ref': 'class:1', 'label': 'instrument_class'}]},
        results=[{'action': {'kind': 'click', 'ref': 'class:1'}, 'target': 'instrument_class', 'outcome': 'Clicked.'}],
    ))
    assert action.kind == 'observe'
    assert len(calls) == 1


def test_a_different_generic_link_is_not_rejected_as_a_duplicate_of_an_earlier_one(monkeypatch):
    # Only UNIQUE_ROLES are safe to compare by label -- 'link' is not one of them (a real
    # site's nav can show many plain links that all collapse to this same bounded role).
    # Confirmed live against the real PRADAN site's "Home" dropdown: clicking a second,
    # genuinely different nav link (different ref, same generic 'link' role as one already
    # completed) was rejected as "duplicate completed action" and looped until the planner
    # gave up entirely.
    calls = []

    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"click","ref":"nav:2"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='browse the site', history=[],
        observation={'pageRoles': [], 'elements': [
            {'ref': 'nav:1', 'label': 'link'}, {'ref': 'nav:2', 'label': 'link'},
        ]},
        results=[{'action': {'kind': 'click', 'ref': 'nav:1'}, 'target': 'link', 'outcome': 'Clicked.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'nav:2'}
    assert len(calls) == 1  # accepted on the first try, never retried as a rejected duplicate


def test_the_same_generic_link_clicked_twice_is_still_rejected_as_a_duplicate(monkeypatch):
    calls = []

    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"click","ref":"nav:1"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    with pytest.raises(VlmUnavailable):
        asyncio.run(browser_planner.plan_browser(
            base_url='http://localhost:8080', order='browse the site', history=[],
            observation={'pageRoles': [], 'elements': [{'ref': 'nav:1', 'label': 'link'}]},
            results=[{'action': {'kind': 'click', 'ref': 'nav:1'}, 'target': 'link', 'outcome': 'Clicked.'}],
        ))
    assert len(calls) == 2  # rejected, retried once, rejected again


def test_a_different_submit_control_is_not_rejected_as_a_duplicate_either(monkeypatch):
    # 'submit' is also an intent bucket, not a unique-per-page name -- a real multi-step
    # SSO/IDP login page can show several distinct controls that all match its pattern
    # ("Sign In", "Continue", "Forgot password?"). Confirmed live against the real PRADAN
    # site's IDP page immediately after the login-link fix: clicking a second, genuinely
    # different 'submit'-labeled control was rejected the exact same way as the generic
    # 'link' case above.
    calls = []

    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"click","ref":"idp:2"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='log in', history=[],
        observation={'pageRoles': ['login_form'], 'elements': [
            {'ref': 'idp:1', 'label': 'submit'}, {'ref': 'idp:2', 'label': 'submit'},
        ]},
        results=[{'action': {'kind': 'click', 'ref': 'idp:1'}, 'target': 'submit', 'outcome': 'Clicked.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'idp:2'}
    assert len(calls) == 1


def test_a_different_element_sharing_a_curated_role_label_is_not_rejected_as_a_duplicate(monkeypatch):
    # No semantic role is actually unique across an entire multi-page run, only (at best)
    # within a single page -- 'login_link' clicked on the mission page is not the same click
    # as an ALSO-'login_link'-labeled control reached later on a completely different page
    # (e.g. an SSO chooser/IDP page with its own "forgot your login?" link). Confirmed live
    # against the real PRADAN site: this exact role had just been allowlisted as "unique" for
    # the previous fix, and broke the very next real run. Click duplicate-detection is ref-only
    # now, with no allowlist to keep expanding.
    calls = []

    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"click","ref":"idp:1"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='browse the site', history=[],
        observation={'pageRoles': [], 'elements': [
            {'ref': 'mission:1', 'label': 'login_link'}, {'ref': 'idp:1', 'label': 'login_link'},
        ]},
        results=[{'action': {'kind': 'click', 'ref': 'mission:1'}, 'target': 'login_link', 'outcome': 'Clicked.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'idp:1'}
    assert len(calls) == 1


def test_actionable_chat_fallback_is_retried_then_rejected(monkeypatch):
    calls = []
    async def fake(**kwargs):
        calls.append(kwargs)
        return '{"kind":"chat"}'
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    with pytest.raises(VlmUnavailable):
        asyncio.run(browser_planner.plan_browser(
            base_url='http://localhost:8080', order='go to the login page', history=[],
            observation={'elements': [{'ref': 'r1', 'label': 'login_link'}]},
            results=[{'action': {'kind': 'observe'}, 'target': '', 'outcome': 'Page observed.'}],
        ))
    assert len(calls) == 2


def test_ungrounded_url_in_done_answer_is_retried_then_rejected(monkeypatch):
    async def fake(**kwargs):
        return '{"kind":"done","answer":"Try https://invented.example/fake"}'
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    with pytest.raises(VlmUnavailable):
        asyncio.run(browser_planner.plan_browser(
            base_url='http://localhost:8080', order='find the download', history=[],
            observation={'elements': []}, results=[],
        ))


def test_user_supplied_url_in_done_answer_is_grounded(monkeypatch):
    async def fake(**kwargs):
        return '{"kind":"done","answer":"Opened https://example.test/path"}'
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='check https://example.test/path',
        history=[], observation={}, results=[],
    ))
    assert action.kind == 'done'


def test_premature_done_before_click_is_retried_to_real_action(monkeypatch):
    answers = iter([
        '{"kind":"done","answer":"The login page is available."}',
        '{"kind":"click","ref":"r1"}',
    ])
    async def fake(**kwargs):
        return next(answers)
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='go to the login page', history=[],
        observation={'elements': [{'ref': 'r1', 'label': 'login_link'}]},
        results=[{'action': {'kind': 'observe'}, 'target': '', 'outcome': 'Page observed.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'r1'}


def test_verified_single_navigation_click_completes_without_another_model_call(monkeypatch):
    async def should_not_run(**kwargs):
        raise AssertionError('verified one-action navigation must complete deterministically')
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', should_not_run)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='go to the login page', history=[],
        observation={'elements': []}, results=[
            {'action': {'kind': 'observe'}, 'target': '', 'outcome': 'Page observed.'},
            {'action': {'kind': 'click', 'ref': 'r1'}, 'target': 'login_link', 'outcome': 'Click dispatched.'},
        ],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'done', 'answer': 'Reached the requested page.'}


def test_combined_chandrayaan_navigation_does_not_complete_before_file_download(monkeypatch):
    calls = []
    async def choose_file(**kwargs):
        calls.append(kwargs)
        return '{"kind":"download","ref":"fits:1"}'
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', choose_file)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='go to Chandrayaan 2 and download one dataset', history=[],
        observation={'elements': [{'ref': 'fits:1', 'label': 'link', 'downloadName': 'ch2_cla_l1_20260730.fits'}]},
        results=[{'action': {'kind': 'click', 'ref': 'nav:1'}, 'target': 'chandrayaan_2', 'outcome': 'Page loaded.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'download', 'ref': 'fits:1'}
    assert len(calls) == 1


def test_combined_download_rejects_model_done_after_navigation_only(monkeypatch):
    replies = iter(['{"kind":"done","answer":"Downloaded the dataset."}',
                    '{"kind":"download","ref":"fits:1"}'])
    async def fake(**kwargs):
        return next(replies)
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='go to Chandrayaan 2 and download one dataset', history=[],
        observation={'elements': [{'ref': 'fits:1', 'label': 'link', 'downloadName': 'ch2_cla_l1_20260730.fits'}]},
        results=[{'action': {'kind': 'click', 'ref': 'nav:1'}, 'target': 'chandrayaan_2', 'outcome': 'Page loaded.'}],
    ))
    assert action.model_dump(exclude_none=True) == {'kind': 'download', 'ref': 'fits:1'}


def test_expiry_origin_failure_and_cancel(monkeypatch, tmp_path):
    pinned = tmp_path / 'id'
    pinned.write_text('a' * 32)
    monkeypatch.setattr(chat, 'DEV_EXTENSION_ID_PATH', pinned)
    app = FastAPI()
    app.include_router(chat.create_chat_router('http://localhost:8080'))
    client = TestClient(app)
    headers = {'X-Aegis-Extension': 'a' * 32}
    assert client.post('/api/browser/start', headers={**headers, 'Origin': 'https://evil.test'}, json={'text': 'hello'}).status_code == 403
    run = client.post('/api/browser/start', headers=headers, json={'text': 'hello'}).json()['runId']
    assert client.post('/api/browser/finish', json={'runId': run, 'reply': 'hello'}).status_code == 403
    assert client.post('/api/browser/cancel', headers=headers, json={'runId': run}).status_code == 200
    run = client.post('/api/browser/start', headers=headers, json={'text': 'hello'}).json()['runId']
    original = chat.time.monotonic
    monkeypatch.setattr(chat.time, 'monotonic', lambda: original() + 241)
    assert client.post('/api/browser/finish', headers=headers, json={'runId': run, 'reply': 'hello'}).status_code == 409


def test_planner_failure_releases_lease(monkeypatch, tmp_path):
    pinned = tmp_path / 'id'
    pinned.write_text('a' * 32)
    monkeypatch.setattr(chat, 'DEV_EXTENSION_ID_PATH', pinned)
    async def fail(**kwargs):
        raise VlmUnavailable('failure')
    monkeypatch.setattr(chat, 'plan_browser', fail)
    app = FastAPI()
    app.include_router(chat.create_chat_router('http://localhost:8080'))
    client = TestClient(app)
    headers = {'X-Aegis-Extension': 'a' * 32}
    run = client.post('/api/browser/start', headers=headers, json={'text': 'read page'}).json()['runId']
    assert client.post('/api/browser/plan', headers=headers, json={'protocolVersion': 2, 'runId': run, 'observation': {}, 'results': []}).status_code == 502
    assert client.post('/api/browser/start', headers=headers, json={'text': 'read page'}).status_code == 200


def test_chat_classification_can_ignore_an_unused_text_reply(monkeypatch):
    async def fake(**kwargs):
        return '{"kind":"chat","text":"Remembered: cobalt."}'
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(base_url='http://localhost:8080', order='Remember cobalt', history=[], observation={}, results=[]))
    assert action.model_dump(exclude_none=True) == {'kind': 'chat'}


def test_browser_planner_excludes_shared_history_from_each_step(monkeypatch):
    captured = {}

    async def fake(**kwargs):
        captured.update(json.loads(kwargs['conversation'][0]['content']))
        return '{"kind":"observe"}'

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='continue to login',
        history=[{'role': 'assistant', 'content': 'stale refusal'}],
        observation={'elements': []}, results=[],
    ))
    assert captured['originalUserOrder'] == 'continue to login'
    assert 'history' not in captured


def test_explicit_page_interaction_observes_before_model_can_choose_web_search(monkeypatch):
    async def fake(**kwargs):
        pytest.fail('must observe the requested page before planning its controls')
    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    action = asyncio.run(browser_planner.plan_browser(base_url='http://localhost:8080', order='Fill Search with cobalt and click Search now.', history=[], observation={}, results=[], first_step=True))
    assert action.kind == 'observe'


def test_completed_fill_is_rejected_when_ref_changes_and_planner_advances(monkeypatch):
    replies = iter([
        '{"kind":"fill","ref":"new-input-ref","text":"cobalt"}',
        '{"kind":"click","ref":"new-button-ref"}',
    ])
    prompts = []

    async def fake(**kwargs):
        prompts.append(json.loads(kwargs['conversation'][0]['content']))
        return next(replies)

    monkeypatch.setattr(browser_planner, 'chat_with_vlm', fake)
    observation = {
        'url': 'https://example.test/form',
        'elements': [
            {'ref': 'new-input-ref', 'tag': 'input', 'type': 'text', 'label': 'Search'},
            {'ref': 'new-button-ref', 'tag': 'button', 'type': '', 'label': 'Search now'},
        ],
    }
    completed = [{
        'action': {'kind': 'fill', 'ref': 'old-input-ref', 'text': 'cobalt'},
        'target': 'Search', 'outcome': 'Field value updated.',
    }]

    action = asyncio.run(browser_planner.plan_browser(
        base_url='http://localhost:8080', order='Fill Search with cobalt and click Search now.',
        history=[], observation=observation, results=completed,
    ))

    assert action.model_dump(exclude_none=True) == {'kind': 'click', 'ref': 'new-button-ref'}
    assert len(prompts) == 2
    assert prompts[1]['rejectedDuplicate']['target'] == 'Search'


def test_browser_results_require_structured_completed_actions():
    with pytest.raises(ValidationError):
        chat.BrowserPlan(protocolVersion=2, runId='run', observation={}, results=['Field value updated.'])
    body = chat.BrowserPlan(protocolVersion=2, runId='run', observation={}, results=[{
        'action': {'kind': 'fill', 'ref': 'old-ref', 'text': 'cobalt'},
        'target': 'Search', 'outcome': 'Field value updated.',
    }])
    assert body.results[0].target == 'Search'


def test_stale_browser_protocol_is_rejected_before_planning():
    with pytest.raises(ValidationError):
        chat.BrowserPlan(runId='run', observation={}, results=[])
    with pytest.raises(ValidationError):
        chat.BrowserPlan(protocolVersion=1, runId='run', observation={}, results=[])


def test_stale_extension_gets_a_specific_reload_error():
    response = TestClient(main_app).post('/api/browser/plan', json={
        'runId': 'old-extension', 'observation': {}, 'results': [],
    })
    assert response.status_code == 409
    assert response.json() == {
        'error': 'Browser agent version mismatch. Reload the extension and try again.',
    }

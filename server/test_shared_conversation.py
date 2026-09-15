from fastapi import FastAPI
from fastapi.testclient import TestClient
from server import chat


def client(monkeypatch, replies):
    seen = []
    async def model(**kwargs):
        seen.append(kwargs['conversation'])
        result = replies.pop(0)
        if isinstance(result, Exception):
            raise result
        return result
    monkeypatch.setattr(chat, 'chat_with_vlm', model)
    app = FastAPI()
    app.include_router(chat.create_chat_router('http://127.0.0.1:8973'))
    return TestClient(app), seen


def test_two_surfaces_share_context_and_reset(monkeypatch):
    c, seen = client(monkeypatch, ['Hello Jai', 'Jai'])
    assert c.post('/api/conversation', json={'text': 'My name is Jai'}).status_code == 200
    assert len(c.get('/api/conversation').json()['history']) == 2
    r = c.post('/api/conversation', json={'text': 'What is my name?'})
    assert r.json()['reply'] == 'Jai'
    assert seen[1][0]['content'] == 'My name is Jai'
    assert len(r.json()['history']) == 4
    assert c.delete('/api/conversation').json()['history'] == []
    assert c.get('/api/conversation').json()['history'] == []


def test_failure_does_not_poison_retry_and_context_is_bounded(monkeypatch):
    c, seen = client(monkeypatch, [chat.VlmUnavailable('down')] + ['ok'] * 9)
    assert c.post('/api/conversation', json={'text': 'failed'}).status_code == 502
    assert c.get('/api/conversation').json()['history'] == []
    for _ in range(9):
        assert c.post('/api/conversation', json={'text': 'x' * 800}).status_code == 200
    for turns in seen:
        assert len(turns) <= 11
        assert sum(len(t['content']) for t in turns) <= 4000
        assert [t['role'] for t in turns] == ['user' if i % 2 == 0 else 'assistant' for i in range(len(turns))]


def test_foreign_origin_cannot_read_write_or_clear(monkeypatch):
    c, _ = client(monkeypatch, [])
    for method in ['get', 'post', 'delete']:
        kwargs = {'json': {'text': 'hello'}} if method == 'post' else {}
        assert getattr(c, method)('/api/conversation', headers={'origin': 'https://evil.example'}, **kwargs).status_code == 403


def test_simultaneous_send_and_clear_during_reply(monkeypatch):
    import asyncio
    import httpx

    async def scenario():
        entered = asyncio.Event()
        release = asyncio.Event()
        async def model(**kwargs):
            entered.set()
            await release.wait()
            return 'old reply'
        monkeypatch.setattr(chat, 'chat_with_vlm', model)
        app = FastAPI()
        app.include_router(chat.create_chat_router('http://127.0.0.1:8973'))
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as c:
            first = asyncio.create_task(c.post('/api/conversation', json={'text': 'first'}))
            await entered.wait()
            assert (await c.post('/api/conversation', json={'text': 'second'})).status_code == 409
            assert (await c.delete('/api/conversation')).status_code == 200
            release.set()
            assert (await first).status_code == 409
            assert (await c.get('/api/conversation')).json()['history'] == []
    asyncio.run(scenario())

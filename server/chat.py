"""Local text chat. Never receives extension captures or executes model actions."""
import asyncio
import json
import logging
import time
import secrets
from pathlib import Path
from typing import Annotated, Literal

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from server.vlm_client import VlmUnavailable, chat_with_vlm
from server.browser_planner import BrowserAction, plan_browser, single_navigation_target

logger = logging.getLogger(__name__)

WEB = Path(__file__).parents[1] / 'web'
DEV_EXTENSION_ID_PATH = Path(__file__).parents[1] / '.dev-keys' / 'extension-id.txt'
# One total elapsed bound on the readiness probe (connect + headers), separate from httpx's
# phase timeouts. Small so /api/models stays snappy; a module attr so tests can shrink it.
READY_PROBE_TIMEOUT_S = 2.0

# The general-chat system prompt. Used ONLY for a NOT-CONNECTED turn -- a connected turn's
# instruction goes through server.context_planner's own SYSTEM_PROMPT instead (a different
# model contract entirely: Schema A in, Schema B out, never free chat). This string names the
# CURRENT state truthfully ("right now"), not a permanent claim -- the standalone page injects
# a small state line ahead of every request (see /api/chat below), so what the model is told
# always matches the connection state AT THAT MESSAGE, never a session-start snapshot.
SYSTEM_NOT_CONNECTED = (
    'You are the assistant in the local Privacy Agent application. Answer clearly and helpfully. '
    'This application connects to a local Qwen server. Right now this chat is NOT connected to '
    'any browser tab: you have no page/DOM access, no browser control, no file access, and no '
    'tools. Do not claim to have performed a browser action. If the user wants you to read or '
    'fill a page, tell them to use the "Connect to extension" control to link this chat to a '
    'tab first. Never claim typed chat text was automatically redacted. '
    'Never state, imply, or suggest a specific external URL, domain, or address (a government '
    'portal, a data catalog, a company site, etc.) unless the user themselves supplied it in '
    'their own message. Guessing a plausible-looking URL you have not verified is a real failure '
    'even phrased as a suggestion -- if you do not know a real one, say so plainly instead.'
)


def build_system_prompt(connected_tab_summary: str | None) -> str:
    """The system prompt for one /api/chat turn. `connected_tab_summary` is a short, ALREADY
    enum-only description (never a URL, never page text) of the tab this session is currently
    scoped to, or None when not connected -- computed fresh per request from the actual
    connection state, never cached from when the conversation started."""
    if not connected_tab_summary:
        return SYSTEM_NOT_CONNECTED
    return (
        'You are the assistant in the local Privacy Agent application. Answer clearly and '
        f'helpfully. This chat is CURRENTLY CONNECTED to a browser tab ({connected_tab_summary}). '
        'You may reference that a tab is connected and discuss what page-aware actions the user '
        'can request. You still have no direct DOM access in THIS conversation -- an actual '
        '"act on the page" instruction is handled by a SEPARATE, sanitized pipeline (scan -> '
        'enum-only field summary -> your own separate proposal -> an on-device validator), not by '
        'you answering here. Never claim to have already performed a browser action in this reply. '
        'Never state, imply, or suggest a specific external URL, domain, or address unless the '
        'user themselves supplied it or it came from the enum-only field summary -- guessing a '
        'plausible-looking one is a real failure even phrased as a suggestion.'
    )


CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"


class Message(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    role: Literal['user', 'assistant']
    content: Annotated[str, Field(min_length=1, max_length=4000)]


class SharedTurn(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    text: Annotated[str, Field(min_length=1, max_length=4000)]


class BrowserRun(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    runId: Annotated[str, Field(min_length=1, max_length=100)]


class BrowserResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    action: BrowserAction
    target: Annotated[str, Field(min_length=1, max_length=300)]
    outcome: Annotated[str, Field(min_length=1, max_length=1200)]


class BrowserPlan(BrowserRun):
    protocolVersion: Literal[2]
    observation: dict
    results: Annotated[list[BrowserResult], Field(max_length=12)]

    @model_validator(mode='after')
    def bounded(self):
        if len(json.dumps(self.observation, ensure_ascii=False)) > 18000:
            raise ValueError('observation too large')
        return self


class BrowserFinish(BrowserRun):
    reply: Annotated[str, Field(min_length=1, max_length=4000)]


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    messages: Annotated[list[Message], Field(min_length=1, max_length=12)]
    # Enum-only summary of the tab this session is CURRENTLY connected to, computed by the
    # page fresh before every send (see web/app.js) -- e.g. "example.com, same-origin form
    # page". Never a full URL, never page text. None/absent => not connected. This is what
    # lets the system prompt state the model's real connection state per-message rather than
    # a cached claim from when the conversation started.
    connectedTab: Annotated[str, Field(max_length=120)] | None = None

    @model_validator(mode='after')
    def bounded_conversation(self):
        if sum(len(m.content) for m in self.messages) > 4000:
            raise ValueError('conversation too long')
        if self.messages[-1].role != 'user':
            raise ValueError('last turn must be user')
        for i, message in enumerate(self.messages):
            if not message.content.strip() or message.role != ('user' if i % 2 == 0 else 'assistant'):
                raise ValueError('invalid conversation order')
        return self


def allowed(request: Request) -> bool:
    """Same-origin, or the pinned dev extension's chrome-extension:// origin. Module-level (not
    a request depends on any per-router state) so other routers -- e.g. server/mcp_bridge.py --
    enforce the identical localhost-only trust boundary instead of duplicating this check."""
    origin = request.headers.get('origin')
    if not origin or origin == f'{request.url.scheme}://{request.url.netloc}':
        return True
    try:
        extension_id = DEV_EXTENSION_ID_PATH.read_text().strip()
    except OSError:
        return False
    return bool(extension_id) and origin == f'chrome-extension://{extension_id}'


def create_chat_router(base_url: str) -> APIRouter:
    router = APIRouter()
    # One local session for both surfaces. RAM only; restarting the server clears it.
    history: list[dict[str, str]] = []
    turn_lock = asyncio.Lock()
    revision = 0
    browser_run = None

    def active_run():
        nonlocal browser_run
        if browser_run and time.monotonic() >= browser_run['expires']:
            browser_run = None
        return browser_run

    def extension_allowed(request):
        try:
            pinned = DEV_EXTENSION_ID_PATH.read_text().strip()
        except OSError:
            return False
        return bool(pinned) and allowed(request) and request.headers.get('x-aegis-extension') == pinned

    def snapshot():
        return {'history': list(history), 'revision': revision, 'provider': 'qwen-local'}

    @router.get('/api/conversation')
    async def shared_history(request: Request):
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        return JSONResponse(snapshot(), headers={'Cache-Control': 'no-store'})

    @router.delete('/api/conversation')
    async def clear_history(request: Request):
        nonlocal revision, browser_run
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        # Invalidate any in-flight reply so New cannot resurrect an old conversation.
        history.clear()
        browser_run = None
        revision += 1
        return snapshot()

    @router.post('/api/conversation')
    async def shared_turn(body: SharedTurn, request: Request):
        nonlocal revision
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        text = body.text.strip()
        if not text:
            return JSONResponse(status_code=422, content={'error': 'Message is empty'})
        # Serialize callers; reject a simultaneous send instead of queuing stale context.
        if turn_lock.locked() or active_run():
            return JSONResponse(status_code=409, content={'error': 'Qwen is replying in the other window. Try again shortly.'})
        async with turn_lock:
            started_revision = revision
            context = history + [{'role': 'user', 'content': text}]
            while len(context) > 11 or sum(len(t['content']) for t in context) > 4000:
                context = context[2:]
            try:
                reply = await chat_with_vlm(
                    base_url=base_url, system_prompt=build_system_prompt(None),
                    conversation=context, max_output_tokens=512,
                )
                if not reply.strip():
                    raise VlmUnavailable('empty reply')
            except VlmUnavailable:
                return JSONResponse(status_code=502, content={'error': 'Local model unavailable. Try again shortly.'})
            if revision != started_revision:
                return JSONResponse(status_code=409, content={'error': 'Conversation was cleared. Send your message again.'})
            history.extend([{'role': 'user', 'content': text}, {'role': 'assistant', 'content': reply}])
            del history[:-40]
            revision += 1
            return {**snapshot(), 'reply': reply}

    @router.post('/api/browser/start')
    async def browser_start(body: SharedTurn, request: Request):
        nonlocal browser_run
        if not extension_allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Extension authorization required'})
        if active_run() or turn_lock.locked():
            return JSONResponse(status_code=409, content={'error': 'Another conversation turn is running'})
        if not body.text.strip():
            return JSONResponse(status_code=422, content={'error': 'Message is empty'})
        browser_run = {'id': secrets.token_urlsafe(24), 'text': body.text.strip(), 'expires': time.monotonic() + 240,
                       'revision': revision, 'steps': 0, 'planning': False}
        return {'runId': browser_run['id'], **snapshot()}

    @router.post('/api/browser/plan')
    async def browser_plan(body: BrowserPlan, request: Request):
        nonlocal browser_run
        if not extension_allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Extension authorization required'})
        run = active_run()
        if not run or run['id'] != body.runId or run['planning']:
            return JSONResponse(status_code=409, content={'error': 'Browser run is no longer active or is planning'})
        if run['steps'] >= 12:
            browser_run = None
            return JSONResponse(status_code=409, content={'error': 'Browser action limit reached'})
        run['planning'] = True
        try:
            first_step = run['steps'] == 0
            action = await plan_browser(base_url=base_url, order=run['text'], history=[],
                                        observation=body.observation,
                                        results=[result.model_dump(exclude_none=True) for result in body.results],
                                        first_step=first_step)
        except VlmUnavailable as exc:
            # The only place this failure surfaces server-side: browser_planner's own retry
            # path logs its OWN rejections, but a direct VlmUnavailable (timeout, oversized
            # payload, HTTP/connection failure, unparseable model output) reaches here
            # unlogged -- silent from the extension's point of view too, since the side panel
            # only ever sees the generic 502 text below.
            logger.warning('browser plan request failed: %s', exc)
            if browser_run is run:
                browser_run = None
            return JSONResponse(status_code=502, content={'error': 'Local browser planner unavailable or returned an invalid action'})
        finally:
            run['planning'] = False
        if active_run() is not run or run['revision'] != revision:
            return JSONResponse(status_code=409, content={'error': 'Browser run was cancelled or conversation cleared'})
        run['steps'] += 1
        # A single navigation instruction is complete once the browser operation has
        # followed redirects, reached a loaded HTTP(S) page, and observed it. Tell the
        # extension up front so it does not submit an unnecessary second planner request.
        complete_after_action = bool(
            first_step and action.kind == 'open' and single_navigation_target(run['text'])
        )
        return {'action': action.model_dump(exclude_none=True),
                'completeAfterAction': complete_after_action}

    @router.post('/api/browser/finish')
    async def browser_finish(body: BrowserFinish, request: Request):
        nonlocal browser_run, revision
        if not extension_allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Extension authorization required'})
        run = active_run()
        if not run or run['id'] != body.runId or run['planning'] or run['revision'] != revision:
            return JSONResponse(status_code=409, content={'error': 'Browser run is no longer active'})
        if not body.reply.strip():
            return JSONResponse(status_code=422, content={'error': 'Reply is empty'})
        history.extend([{'role': 'user', 'content': run['text']}, {'role': 'assistant', 'content': body.reply}])
        del history[:-40]
        revision += 1
        browser_run = None
        return {**snapshot(), 'reply': body.reply}

    @router.post('/api/browser/cancel')
    async def browser_cancel(body: BrowserRun, request: Request):
        nonlocal browser_run
        if not extension_allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Extension authorization required'})
        run = active_run()
        if run and run['id'] == body.runId:
            browser_run = None
        return {'cancelled': True, **snapshot()}

    @router.get('/')
    def chat_page():
        return FileResponse(WEB / 'index.html', headers={'Content-Security-Policy': CSP, 'Cache-Control': 'no-store'})

    @router.get('/app.js')
    def chat_script():
        return FileResponse(WEB / 'app.js', media_type='text/javascript', headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})

    @router.get('/app.css')
    def chat_style():
        return FileResponse(WEB / 'app.css', media_type='text/css', headers={'Cache-Control': 'no-store'})

    @router.get('/mcp-relay')
    def mcp_relay_page():
        return FileResponse(WEB / 'mcp-relay.html', headers={'Content-Security-Policy': CSP, 'Cache-Control': 'no-store'})

    @router.get('/mcp-relay.js')
    def mcp_relay_script():
        return FileResponse(WEB / 'mcp-relay.js', media_type='text/javascript', headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})

    @router.get('/mcp-relay.css')
    def mcp_relay_style():
        return FileResponse(WEB / 'mcp-relay.css', media_type='text/css', headers={'Cache-Control': 'no-store'})

    async def _model_ready() -> bool:
        """Short, bounded loopback health probe. Returns a plain boolean; the model server's
        response BODY is never read (only status/headers) and never surfaced. The whole probe
        -- connect + headers -- is under ONE elapsed deadline, so a peer trickling bytes within
        each read timeout can't hold this open or grow memory."""
        async def _probe() -> bool:
            async with httpx.AsyncClient(timeout=1.5, trust_env=False) as client:
                # `stream` returns once status + headers are in; we exit without touching body.
                async with client.stream('GET', f'{base_url}/health') as res:
                    return res.status_code == 200
        try:
            return await asyncio.wait_for(_probe(), timeout=READY_PROBE_TIMEOUT_S)
        except (httpx.HTTPError, asyncio.TimeoutError, TimeoutError, ValueError):
            return False

    @router.get('/api/models')
    async def models():
        # `ready` reflects an actual probe, so the UI can show honest checking/ready/unavailable
        # state instead of a permanently green dot. Still Qwen-only until a real second backend.
        return {'models': [{'id': 'qwen-local', 'name': 'Qwen', 'location': 'local', 'ready': await _model_ready()}]}

    @router.get('/api/extension-id')
    def extension_id():
        # Lets the standalone page's "Connect to extension" find the pinned dev extension ID
        # without a manual paste step -- see scripts/gen-dev-key.mjs / build-privacy-agent.mjs,
        # which derive and write this file from the SAME key baked into the built manifest.
        # No key generated yet (or not rebuilt since) -> connected: false, page shows "not found".
        try:
            eid = DEV_EXTENSION_ID_PATH.read_text().strip()
        except OSError:
            eid = ''
        if not eid:
            return {'extensionId': None}
        return {'extensionId': eid}

    @router.post('/api/chat')
    async def chat(body: ChatRequest, request: Request):
        # Two legitimate callers, two different Origin shapes: the standalone webpage (same
        # origin as this server -- http://localhost:PORT) and the extension's side panel /
        # popup, whose fetch() requests carry Origin: chrome-extension://<id> (a browser-level
        # fact, not something the extension code can suppress or spoof around). The side panel
        # driving general chat through this SAME endpoint (background.ts's plainChat()) is
        # existing, intended behaviour -- the origin check must allow it, not just the page.
        origin = request.headers.get('origin')
        same_origin = f'{request.url.scheme}://{request.url.netloc}'
        allowed_extension_origin = None
        try:
            dev_id = DEV_EXTENSION_ID_PATH.read_text().strip()
            if dev_id:
                allowed_extension_origin = f'chrome-extension://{dev_id}'
        except OSError:
            pass
        if origin and origin != same_origin and origin != allowed_extension_origin:
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        try:
            reply = await chat_with_vlm(
                base_url=base_url, system_prompt=build_system_prompt(body.connectedTab),
                conversation=[m.model_dump() for m in body.messages], max_output_tokens=512,
            )
            if not reply.strip():
                raise VlmUnavailable('empty reply')
        except VlmUnavailable:
            return JSONResponse(status_code=502, content={'error': 'Local model unavailable. Try again shortly.'})
        return {'reply': reply, 'provider': 'qwen-local'}

    return router

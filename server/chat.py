"""Local text chat. Never receives extension captures or executes model actions."""
import asyncio
from pathlib import Path
from typing import Annotated, Literal

import httpx
from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from server.vlm_client import VlmUnavailable, chat_with_vlm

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
    'tab first. Never claim typed chat text was automatically redacted.'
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
        'you answering here. Never claim to have already performed a browser action in this reply.'
    )


CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"


class Message(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    role: Literal['user', 'assistant']
    content: Annotated[str, Field(min_length=1, max_length=4000)]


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


def create_chat_router(base_url: str) -> APIRouter:
    router = APIRouter()

    @router.get('/')
    def chat_page():
        return FileResponse(WEB / 'index.html', headers={'Content-Security-Policy': CSP, 'Cache-Control': 'no-store'})

    @router.get('/app.js')
    def chat_script():
        return FileResponse(WEB / 'app.js', media_type='text/javascript', headers={'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'})

    @router.get('/app.css')
    def chat_style():
        return FileResponse(WEB / 'app.css', media_type='text/css', headers={'Cache-Control': 'no-store'})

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
        origin = request.headers.get('origin')
        if origin and origin != f'{request.url.scheme}://{request.url.netloc}':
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

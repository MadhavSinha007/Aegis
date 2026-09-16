"""Bridge between the MCP server (server/mcp_server.py, a separate OS process an external
agent such as Claude connects to) and the extension, which is the only thing that can actually
scan/validate/execute anything (chrome.tabs / chrome.scripting are extension-only APIs; see
extension/mcp-bridge.ts). This module never scans, validates, or executes -- it is a dumb,
single-flight lease queue, the exact same pattern server/chat.py's browser_run already uses for
Qwen's plan/finish loop, just generalized to the four MCP job kinds. The extension is always the
one polling in (GET /api/mcp/next) and posting a result back -- there is no server-to-extension
push, consistent with the rest of this codebase (see extension/mcp-bridge.ts's header comment).

Nothing here re-implements Schema A/B, the disclosure policy, or the on-device validator. This
is a new CALLER of that existing pipeline, reached through the extension's own relay page
(web/mcp-relay.html), the same way the standalone chat page already reaches AUTOFILL_START /
AUTOMATED_TURN via chrome.runtime.connect (externally_connectable) -- an MCP server (an OS
process outside the browser) cannot use that API directly, so this queue is the bridge."""
from __future__ import annotations

import asyncio
import secrets
import time
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from server.contract import ActionPlan, ContractViolation, assert_action_plan

JobKind = Literal['scan_page', 'get_fillable_kinds', 'propose_action', 'execute_approved']

# One in-flight MCP job at a time. The whole app is single-operator-single-task by design
# already (extension/browser-agent.ts's activeBrowserRun, extension/autofill-run.ts's `active`)
# -- a second concurrent MCP tool call, or an MCP call overlapping a human-driven chat/autofill
# run, gets a clean "busy" refusal from the extension side (extension/mcp-bridge.ts), same as
# any other caller does today. This queue only needs to serialize the MCP-facing HTTP calls.
_JOB_TIMEOUT_S = 25.0
_RELAY_STALE_S = 10.0


class ProposeActionRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    actions: Annotated[list[dict], Field(max_length=80)]


class ExecuteApprovedRequest(BaseModel):
    """No confirmedSubmitRefs/confirmedHighOrigins field -- deliberately. An MCP caller cannot
    self-certify that a human already approved a confirm-gated step; extension/mcp-bridge.ts's
    doExecute() always routes those through a real dialog on the open relay tab instead. See
    its and askHumanStep's doc comments for why accepting a caller-supplied claim here would be
    a genuine trust-boundary bypass, not a convenience."""
    model_config = ConfigDict(extra='forbid', strict=True)
    actions: Annotated[list[dict], Field(max_length=80)]


def _validated_plan(actions: list[dict]) -> ActionPlan:
    """Same contract gate a Qwen-produced Schema B plan is held to (server/contract.py,
    unchanged) -- an MCP-connected agent's proposal is refused here, before the extension is
    ever bothered, exactly as a malformed Qwen proposal already is in context_planner.py."""
    return assert_action_plan({'schema_version': '1.2.1', 'actions': actions})


def create_mcp_bridge_router(allowed) -> APIRouter:
    """`allowed(request)` is server.chat's own same-origin/extension-origin check, reused
    unchanged so this router enforces the identical localhost-only trust boundary as every
    other endpoint in this app."""
    router = APIRouter()
    pending: dict[str, Any] | None = None
    last_poll: float = 0.0

    def relay_connected() -> bool:
        return (time.monotonic() - last_poll) < _RELAY_STALE_S

    async def enqueue(kind: JobKind, payload: dict) -> dict:
        nonlocal pending
        if pending is not None:
            return {'_bridge_error': 'busy'}
        if not relay_connected():
            return {'_bridge_error': 'not-connected'}
        job_id = secrets.token_urlsafe(16)
        loop = asyncio.get_event_loop()
        future: asyncio.Future = loop.create_future()
        pending = {'id': job_id, 'kind': kind, 'payload': payload, 'future': future}
        try:
            return await asyncio.wait_for(future, timeout=_JOB_TIMEOUT_S)
        except asyncio.TimeoutError:
            return {'_bridge_error': 'timeout'}
        finally:
            if pending is not None and pending['id'] == job_id:
                pending = None

    def bridge_error_response(result: dict) -> JSONResponse | None:
        err = result.get('_bridge_error')
        if err == 'busy':
            return JSONResponse(status_code=409, content={'error': 'Another MCP request is already in flight.'})
        if err == 'not-connected':
            return JSONResponse(status_code=503, content={
                'error': 'No local agent is connected. Open the extension\'s Connectors tab and '
                         'connect the MCP relay first.'})
        if err == 'timeout':
            return JSONResponse(status_code=504, content={'error': 'The connected local agent did not answer in time.'})
        return None

    # --- Relay-facing: polled by web/mcp-relay.html, a page this same server serves, so the
    # existing same-origin `allowed()` check is exactly the right gate -- no new auth. ---

    @router.get('/api/mcp/next')
    async def next_job(request: Request):
        nonlocal last_poll
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        last_poll = time.monotonic()
        if pending is None:
            return {'job': None}
        return {'job': {'id': pending['id'], 'kind': pending['kind'], 'payload': pending['payload']}}

    @router.post('/api/mcp/next/{job_id}/result')
    async def post_result(job_id: str, request: Request):
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        try:
            body = await request.json()
        except ValueError:
            return JSONResponse(status_code=422, content={'error': 'invalid JSON'})
        if pending is None or pending['id'] != job_id:
            return JSONResponse(status_code=409, content={'error': 'No such pending job'})
        if not pending['future'].done():
            pending['future'].set_result(body if isinstance(body, dict) else {})
        return {'ok': True}

    # --- Tool-facing: called by server/mcp_server.py (a local process, not a browser -- it
    # carries no Origin header, so `allowed()` already passes it the same way a bare httpx call
    # from any other local process would). Every proposal-carrying call is contract-checked
    # BEFORE the extension is ever asked, same discipline as route_planner()'s own callers. ---

    @router.post('/api/mcp/scan_page')
    async def scan_page(request: Request):
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        result = await enqueue('scan_page', {})
        err = bridge_error_response(result)
        return err if err else result

    @router.post('/api/mcp/get_fillable_kinds')
    async def get_fillable_kinds(request: Request):
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        result = await enqueue('get_fillable_kinds', {})
        err = bridge_error_response(result)
        return err if err else result

    @router.post('/api/mcp/propose_action')
    async def propose_action(request: Request, body: ProposeActionRequest):
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        try:
            plan = _validated_plan(body.actions)
        except ContractViolation as exc:
            return JSONResponse(status_code=422, content={'error': f'Refused: {exc}'})
        result = await enqueue('propose_action', {'actions': [a.model_dump() for a in plan.actions]})
        err = bridge_error_response(result)
        return err if err else result

    @router.post('/api/mcp/execute_approved')
    async def execute_approved(request: Request, body: ExecuteApprovedRequest):
        if not allowed(request):
            return JSONResponse(status_code=403, content={'error': 'Origin not allowed'})
        try:
            plan = _validated_plan(body.actions)
        except ContractViolation as exc:
            return JSONResponse(status_code=422, content={'error': f'Refused: {exc}'})
        result = await enqueue('execute_approved', {'actions': [a.model_dump() for a in plan.actions]})
        err = bridge_error_response(result)
        return err if err else result

    return router

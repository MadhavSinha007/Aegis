import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse

from server.models import (
    REF_FOR_KIND, AutofillPlan, AutofillRequest, FillAction, PageScanSummary,
    PlanFillAction, PlannerRequest, ScanVerdict,
)
from server.vlm_planner import VlmPlanRejected, plan_action
from server.chat import allowed, create_chat_router
from server.contract import ContractViolation, assert_sanitized_context
from server.context_planner import ContextPlanRejected, route_planner
from server.mcp_bridge import create_mcp_bridge_router

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

_VALID_PLANNER_MODES = ('deterministic', 'vlm')
_LOOPBACK_HOSTS = ('127.0.0.1', 'localhost', '::1')


def validate_planner_mode(mode: str) -> str:
    """A typo must fail startup, not silently run deterministic while the UI could say 'vlm'."""
    if mode not in _VALID_PLANNER_MODES:
        raise RuntimeError(f'PLANNER_MODE must be one of {_VALID_PLANNER_MODES}, got {mode!r}')
    return mode


def validate_local_vlm_url(url: str) -> str:
    """The current 'vlm' mode is LOCAL Qwen only. Enforce a plain http loopback endpoint with a
    real port and nothing else -- no https/remote host, no userinfo, no path/query/fragment --
    so a mis-set env can never point 'local Qwen' at a remote service. Future cloud providers
    would be a separate, explicitly labelled mode."""
    trimmed = url.rstrip('/')
    p = urlsplit(trimmed)
    if p.scheme != 'http':
        raise RuntimeError(f'VLM_BASE_URL must be http:// (local loopback), got {url!r}')
    if p.username or p.password:
        raise RuntimeError('VLM_BASE_URL must not contain userinfo')
    if p.path or p.query or p.fragment:
        raise RuntimeError('VLM_BASE_URL must be scheme://host:port with no path/query/fragment')
    if p.hostname not in _LOOPBACK_HOSTS:
        raise RuntimeError(f'VLM_BASE_URL host must be loopback {_LOOPBACK_HOSTS}, got {p.hostname!r}')
    try:
        port = p.port
    except ValueError as exc:
        raise RuntimeError('VLM_BASE_URL has an invalid port') from exc
    if port is None or not (1 <= port <= 65535):
        raise RuntimeError('VLM_BASE_URL must include a valid port')
    return trimmed


# 'deterministic' (default): the tested Protocol-1 planner echoes the authorised binding.
# 'vlm': an actual local Qwen call selects one pre-authorised option (NOT general page
# reasoning -- the reference-only request carries a single bounded choice), still passed through
# the resolve_action trust boundary and the extension's schema/binding/one-use validation. Set
# at process start only; never per-request. There is NO silent deterministic fallback in vlm mode.
PLANNER_MODE = validate_planner_mode(os.environ.get('PLANNER_MODE', 'deterministic'))
VLM_BASE_URL = validate_local_vlm_url(os.environ.get('VLM_BASE_URL', 'http://127.0.0.1:8973'))
app.include_router(create_chat_router(VLM_BASE_URL))
# Device-local perception (OCR / PII / secrets / faces) lives in a SEPARATE process --
# server/analyzer.py, run on .venv-analyzer (CPython 3.12). It is not the planner boundary
# and is never mounted here.

# Bonus/demoable: lets an MCP-connected external agent (server/mcp_server.py, a separate OS
# process) reach the SAME scan/validate/execute pipeline Qwen already uses, through the
# extension's relay page -- see server/mcp_bridge.py's header comment. Not part of the core
# route_planner/validator/Schema A-B pipeline; purely a new caller of it.
app.include_router(create_mcp_bridge_router(allowed))


@app.exception_handler(RequestValidationError)
async def invalid_request(_request, _error):
    # FastAPI's default response includes rejected input. Never echo it here.
    if _request.url.path == '/api/browser/plan' and any(
        error.get('loc', ())[-1:] == ('protocolVersion',) for error in _error.errors()
    ):
        return JSONResponse(status_code=409, content={
            'error': 'Browser agent version mismatch. Reload the extension and try again.',
        })
    return JSONResponse(status_code=422, content={'error': 'Invalid planner request'})


@app.get('/health')
def health():
    # plannerMode is surfaced so the client can honestly show which planner is active and never
    # claim "Qwen" while actually deterministic.
    return {'status': 'ok', 'plannerMode': PLANNER_MODE}


@app.post('/plan', response_model=FillAction)
async def plan(request: PlannerRequest):
    if PLANNER_MODE == 'vlm':
        try:
            return await plan_action(request, base_url=VLM_BASE_URL)
        except VlmPlanRejected:
            # Fail closed: the extension maps a non-200 to 'planner-action-rejected'. No body
            # detail (could echo model text); no deterministic fallback.
            return JSONResponse(status_code=502, content={'error': 'planner unavailable'})
    # Deterministic planner for the synthetic milestone. No request-body logging.
    return FillAction(action='fill', actionId=str(uuid4()), taskId=request.taskId,
                      observationId=request.observationId, target=request.target,
                      valueRef=request.valueRef)


@app.post('/plan-context')
async def plan_context(request: Request):
    """Schema A -> planner -> Schema B. The body is a contract SanitizedContext plus OPTIONAL
    `redacted_screenshot` (an already-redacted data URL) and `instruction` (the chat user's
    short directive, e.g. "fill my shipping address"). Returns a Schema B ActionPlan the
    extension then runs through its six on-device validator checks against the live DOM.

    The instruction is scanned for PII HERE before it reaches the model -- if the user typed
    a value into chat ("my Aadhaar is ..."), that string is dropped from what's forwarded, it
    never becomes a new text path to the model. Fails closed (non-2xx) on any malformed
    context or model output; never coerces, never returns a partial plan. No body logging."""
    try:
        body = await request.json()
    except ValueError:
        return JSONResponse(status_code=422, content={'error': 'invalid JSON'})
    if not isinstance(body, dict):
        return JSONResponse(status_code=422, content={'error': 'invalid planner request'})

    image = body.pop('redacted_screenshot', None)
    raw_instruction = body.pop('instruction', None)
    try:
        ctx = assert_sanitized_context(body)
    except ContractViolation:
        return JSONResponse(status_code=422, content={'error': 'context is not a valid SanitizedContext'})

    # The chat surface (extension side panel) already scanned this instruction with the
    # device-local analyzer before sending it -- see extension/analyzer-io.scanInstructionText.
    # This is a lightweight, dependency-free BACKSTOP for any other caller of /plan-context
    # (a future MCP agent): if the instruction still looks like it carries a value, drop it.
    instruction: str | None = None
    if isinstance(raw_instruction, str) and raw_instruction.strip():
        s = raw_instruction.strip()[:400]
        looks_like_value = re.search(
            r"\b[\w.+-]+@[\w-]+\.\w{2,}\b"          # email
            r"|\+?\d[\d\s().-]{7,}\d"                # phone / long digit run
            r"|\b\d{4}\s?\d{4}\s?\d{4}\b"            # aadhaar-ish
            r"|\b[A-Z]{5}\d{4}[A-Z]\b"              # PAN
            r"|\b(?:\d[ -]?){13,19}\b",              # card
            s,
        )
        instruction = None if looks_like_value else s

    try:
        plan = await route_planner(
            ctx, planner_mode=PLANNER_MODE, base_url=VLM_BASE_URL,
            instruction=instruction,
            redacted_image_data_url=image if isinstance(image, str) else None,
        )
    except ContextPlanRejected:
        # No body detail -- it could echo model text. Extension fails closed.
        return JSONResponse(status_code=502, content={'error': 'planner unavailable'})

    return plan.model_dump()


@app.post('/autofill', response_model=AutofillPlan)
def autofill(request: AutofillRequest):
    """Protocol 3: multi-field private autofill planner.

    Pairs each empty control with the one available capability of the same field kind and
    emits a closed fill action for it. Deterministic pairing only -- there is nothing here a
    model could usefully decide that the kind match doesn't already settle, and it keeps the
    trust boundary trivial to audit. Receives counts/enums/opaque refs only; no page text or
    pixels. No request-body logging."""
    available = {c.kind: c.valueRef for c in request.scene.privateCapabilities}
    actions: list[PlanFillAction] = []
    for control in request.scene.controls:
        if control.state != 'empty':
            continue
        ref = available.get(control.fieldKind)
        if ref is None or ref != REF_FOR_KIND[control.fieldKind]:
            continue
        actions.append(PlanFillAction(
            action='fill', actionId=str(uuid4()), target=control.target, valueRef=ref,
        ))
    return AutofillPlan(
        protocol=3, planId=str(uuid4()), taskId=request.taskId,
        observationId=request.observationId, actions=actions,
    )


_PIXEL_BUDGET_PCT = 20.0


@app.post('/scan', response_model=ScanVerdict)
def scan(summary: PageScanSummary):
    """Phase 1 perception check. Receives counts only (see PageScanSummary), never page
    text or pixels. Returns whether the vision-pass pixel budget is within the architecture's
    expectation -- README: 'if it climbs above ~20% the opaque region filter is too loose'.
    No request-body logging."""
    pct = round(min(100.0, summary.opaquePixels / summary.viewportPixels * 100.0), 2)
    within = pct <= _PIXEL_BUDGET_PCT
    return ScanVerdict(
        protocol=1,
        pixelBudgetPct=pct,
        withinBudget=within,
        pixelPassRegions=summary.opaqueRegions,
        sensitiveFields=summary.sensitiveHigh + summary.sensitiveLow,
        note='within pixel budget' if within
        else 'pixel budget exceeded: opaque-region filter likely too loose',
    )


@app.get('/fixture')
def fixture(request: Request):
    # `?variant=preview` / `preview-multi` serve smaller pages whose structural text fits the
    # local preview's bounded budget, so the Phase 2 preview path reaches a nonempty masked /
    # deterministic in-flight outcome (see tests/e2e/privacy.spec.ts). The extension's
    # allowed-URL check strips the query string (background.ts normalizeFixtureUrl /
    # content.ts normalizedHref), so every variant is the same single allowed page.
    variant = request.query_params.get('variant')
    name = {
        'preview': 'fixtures/preview-supported.html',
        'preview-multi': 'fixtures/preview-multiline.html',
    }.get(variant, 'fixtures/checkout.html')
    return FileResponse(Path(__file__).parents[1] / name,
                        headers={'Cache-Control': 'no-store',
                                 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'"})


@app.get('/fixture/sso-start')
def fixture_sso_start():
    return RedirectResponse('/fixture/sso-final', status_code=302)


@app.get('/fixture/org-policy')
def fixture_org_policy():
    """Mixed PII/coordinate/image page for the extension-native privacy pipeline demo."""
    return FileResponse(Path(__file__).parents[1] / 'fixtures/org-policy/full-loop.html',
                        media_type='text/html')


@app.get('/fixture/sso-final')
def fixture_sso_final():
    return HTMLResponse(
        '<!doctype html><title>Identity provider</title><h1>Sign in to your account</h1>',
        headers={'Cache-Control': 'no-store',
                 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'"},
    )


_PRADAN_MOCK_DIR = Path(__file__).parents[1] / 'fixtures' / 'pradan-mock'
_PRADAN_MOCK_FILES = {'chandrayaan2_terrain.csv', 'chandrayaan2_spectral.csv'}


@app.get('/fixture/pradan-mock')
def fixture_pradan_mock_home():
    """Local PRADAN landing page. The login is deliberately a second page so the browser
    agent must observe and click a real login link instead of treating navigation as done."""
    return FileResponse(_PRADAN_MOCK_DIR / 'home.html',
                        headers={'Cache-Control': 'no-store',
                                 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"})


@app.get('/fixture/pradan-mock/login')
def fixture_pradan_mock_login():
    return FileResponse(_PRADAN_MOCK_DIR / 'login.html',
                        headers={'Cache-Control': 'no-store',
                                 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'"})


@app.get('/fixture/pradan-mock/catalog.html')
@app.get('/fixture/pradan-mock/catalog')
def fixture_pradan_mock_catalog():
    return FileResponse(_PRADAN_MOCK_DIR / 'catalog.html',
                        headers={'Cache-Control': 'no-store',
                                 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'"})


@app.get('/fixture/pradan-mock/download/{name}')
def fixture_pradan_mock_download(name: str):
    """Exactly the two real, named catalog files -- no path traversal, no arbitrary filenames."""
    if name not in _PRADAN_MOCK_FILES:
        return JSONResponse(status_code=404, content={'error': 'Unknown file'})
    return FileResponse(_PRADAN_MOCK_DIR / name, media_type='text/csv',
                        filename=name, headers={'Cache-Control': 'no-store'})


@app.get('/autofill-demo')
def autofill_demo():
    """An empty multi-field form with standard autocomplete tokens, for exercising the
    extension's Autofill tab over http (no file:// permission needed). Not part of the
    protocol-2 fixture allowlist -- purely a manual demo target."""
    return FileResponse(Path(__file__).parents[1] / 'fixtures/autofill-demo.html',
                        headers={'Cache-Control': 'no-store',
                                 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'"})

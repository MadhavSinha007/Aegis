"""MCP stdio server exposing Aegis's existing scan/validate/execute pipeline as tools for an
external MCP-connected agent (e.g. Claude). Every tool here is a THIN wrapper over an HTTP call
to server/mcp_bridge.py's endpoints on the already-running local Aegis server -- it does not
scan, validate, sanitize, or execute anything itself. The extension is what actually does that
work (see extension/mcp-bridge.ts), reached through the relay page (web/mcp-relay.html) a human
keeps open. An MCP-connected agent gets ZERO special trust: scan_page returns only Schema A
(enum-only, no values/pixels/page-text), propose_action/execute_approved deal only in opaque
refs and value_ref handles, and both are re-validated by the exact same on-device validator
Qwen's own proposals already go through (local-validator.ts, unchanged).

Run with: python -m server.mcp_server
Configure in an MCP client (e.g. Claude Desktop's claude_desktop_config.json / Claude Code's
`claude mcp add`) as a stdio command pointing at this module, with AEGIS_ORIGIN set if the local
Aegis server is not on the default port.
"""
from __future__ import annotations

import os
from typing import Any

import httpx

from mcp.server.mcpserver import MCPServer

ORIGIN = os.environ.get('AEGIS_ORIGIN', 'http://127.0.0.1:8171')
_TIMEOUT = httpx.Timeout(30.0, connect=5.0)

mcp = MCPServer(
    name='aegis-browser-agent',
    instructions=(
        'Tools for requesting sanitized browser-page perception and validated, '
        'confirmation-gated actions through the local Aegis privacy pipeline. Call scan_page '
        'first to see the current tab\'s fields as an enum-only Schema A (kinds, sensitivity, '
        'whether a saved value exists) -- never raw values or page text. Use propose_action to '
        'check whether a fill/click/submit you want to do would be allowed before doing it. Use '
        'execute_approved to actually run fill/click/submit/navigate steps; CRITICAL-tier '
        'fields and submit/navigate steps always require a human to approve them in the open '
        'relay tab, in every case, regardless of what you request.'
    ),
)


async def _post(path: str, body: dict | None = None) -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        response = await client.post(f'{ORIGIN}{path}', json=body or {})
    try:
        data = response.json()
    except ValueError:
        return {'ok': False, 'error': f'Aegis server returned a non-JSON response ({response.status_code})'}
    if response.status_code >= 400:
        return {'ok': False, 'error': data.get('error', f'request failed ({response.status_code})')}
    return data


@mcp.tool()
async def scan_page() -> dict[str, Any]:
    """Scan the current browser tab and return Schema A: a sanitized, enum-only structure of
    its fillable fields (kind, sensitivity, whether a saved value exists) and constraints.
    Never returns raw field values, page text, pixels, or URLs. Requires the Aegis MCP relay
    tab (web/mcp-relay.html) to be open and connected."""
    return await _post('/api/mcp/scan_page')


@mcp.tool()
async def get_fillable_kinds() -> dict[str, Any]:
    """After scan_page, report which field kinds are present on the page and which of those
    have a locally saved value available to fill (never the value itself)."""
    return await _post('/api/mcp/get_fillable_kinds')


@mcp.tool()
async def propose_action(actions: list[dict]) -> dict[str, Any]:
    """Check whether a set of proposed actions would be allowed, WITHOUT executing them. Each
    action is {type: 'fill'|'click'|'submit'|'navigate', ref, value_ref, rationale, url}, using
    only refs and value_ref handles returned by scan_page -- never a literal value. Runs through
    the exact same on-device validator every other caller (including the local model) is held
    to; a refusal here means execute_approved would refuse it too."""
    return await _post('/api/mcp/propose_action', {'actions': actions})


@mcp.tool()
async def execute_approved(actions: list[dict]) -> dict[str, Any]:
    """Execute a set of fill/click/submit/navigate actions (same shape as propose_action).
    A field/step the validator allows outright applies immediately; anything requiring
    confirmation (a CRITICAL-tier field, a cross-origin HIGH field, submit, navigate) ALWAYS
    prompts a human at the open relay tab first -- there is no parameter that can pre-supply or
    skip that approval; only a real answer at the relay tab counts. Check each result's
    `refusals` to see what happened per action, including a declined confirmation."""
    return await _post('/api/mcp/execute_approved', {'actions': actions})


if __name__ == '__main__':
    mcp.run()

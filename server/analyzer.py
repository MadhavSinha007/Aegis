"""Device-local analyzer service.

This router is NOT the planner boundary. The planner (`/plan`, `/autofill`) is the untrusted
hop -- it only ever receives enums + opaque references. This analyzer runs the heavy local
perception (OCR, PII, secrets, faces) that feeds redaction, and it is trusted precisely
because it is loopback-only and part of "the device". Its input (screenshots, OCR'd text) and
output (spans, boxes) must never be forwarded to the planner channel.

Contract for every endpoint here:
  * loopback Origin only (checked below);
  * strict, size-bounded Pydantic input (`extra='forbid'`);
  * NO logging of request or response content;
  * on any internal failure -> fail closed (the caller must then withhold, never proceed).

A1: skeleton + `/analyze/ocr` with a stub implementation. A2 wires the real OCR.
"""
from __future__ import annotations

import base64
import binascii
from typing import Annotated, Literal

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

# Generous but bounded: a downscaled viewport PNG is well under this.
MAX_IMAGE_B64_CHARS = 12_000_000  # ~9 MB decoded
MAX_TEXT_CHARS = 200_000

_LOOPBACK = ('127.0.0.1', 'localhost', '::1', '[::1]')


def _loopback_only(request: Request) -> JSONResponse | None:
    """Reject anything that isn't a same-machine caller. A browser extension sends no Origin
    for a background fetch; a page on another origin would send one and is refused."""
    origin = request.headers.get('origin')
    if origin is None:
        return None
    host = origin.split('://', 1)[-1].split('/', 1)[0].split(':', 1)[0]
    if host in _LOOPBACK:
        return None
    return JSONResponse(status_code=403, content={'error': 'analyzer is loopback-only'})


class OcrRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    # A PNG data URL body or bare base64; bounded. Decoded and validated, never logged.
    imageBase64: Annotated[str, Field(min_length=32, max_length=MAX_IMAGE_B64_CHARS)]
    # Optional device-pixel-ratio so boxes can be reported in CSS px if the caller wants.
    devicePixelRatio: Annotated[float, Field(ge=0.1, le=8.0)] = 1.0

    @field_validator('imageBase64')
    @classmethod
    def _decodable_png(cls, value: str) -> str:
        raw = value.split(',', 1)[1] if value.startswith('data:') else value
        try:
            blob = base64.b64decode(raw, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError('imageBase64 is not valid base64') from exc
        if blob[:8] != b'\x89PNG\r\n\x1a\n':
            raise ValueError('imageBase64 is not a PNG')
        return value


class OcrLine(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    text: str
    box: tuple[float, float, float, float]  # x, y, w, h in source (device) pixels
    score: Annotated[float, Field(ge=0.0, le=1.0)]


class OcrResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    engine: str
    lines: list[OcrLine]


def create_analyzer_router() -> APIRouter:
    router = APIRouter(prefix='/analyze')

    @router.post('/ocr', response_model=OcrResult)
    def ocr(body: OcrRequest, request: Request):
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        # A1: not wired yet. A2 replaces this with the real local OCR engine.
        return OcrResult(protocol=1, engine='stub', lines=[])

    return router

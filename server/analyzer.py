"""Device-local analyzer service — a SEPARATE process from the planner backend.

The planner (`/plan`, `/autofill` in server/main.py) is the untrusted hop: it only ever
receives enums + opaque references. This analyzer runs the heavy local perception
(OCR, PII, secrets, faces) that feeds redaction. It is trusted precisely because it is a
loopback-only process that is part of "the device", and its input (screenshots, OCR'd text)
and output (spans, boxes) must never be forwarded to the planner channel.

It runs on its own interpreter (`.venv-analyzer`, CPython 3.12) because onnxruntime /
RapidOCR / Presidio have no wheels for the 3.14 backend. Start it with:

    .venv-analyzer/Scripts/python.exe -m uvicorn server.analyzer:analyzer_app \
        --host 127.0.0.1 --port 8271 --no-access-log

Contract for every endpoint:
  * loopback Origin only;
  * strict, size-bounded Pydantic input (`extra='forbid'`);
  * NO logging of request or response content;
  * fail closed on any internal failure (the caller must then withhold, never proceed).
"""
from __future__ import annotations

import base64
import binascii
from typing import Annotated, Literal

from fastapi import APIRouter, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_IMAGE_B64_CHARS = 12_000_000   # ~9 MB decoded; a downscaled viewport PNG is well under
MAX_TEXT_CHARS = 200_000

_LOOPBACK = ('127.0.0.1', 'localhost', '::1', '[::1]')


def _loopback_only(request: Request) -> JSONResponse | None:
    origin = request.headers.get('origin')
    if origin is None:
        return None
    host = origin.split('://', 1)[-1].split('/', 1)[0].split(':', 1)[0]
    return None if host in _LOOPBACK else JSONResponse(
        status_code=403, content={'error': 'analyzer is loopback-only'})


def _decode_png(image_base64: str) -> bytes:
    raw = image_base64.split(',', 1)[1] if image_base64.startswith('data:') else image_base64
    try:
        blob = base64.b64decode(raw, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError('imageBase64 is not valid base64') from exc
    if blob[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('imageBase64 is not a PNG')
    return blob


class OcrRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    imageBase64: Annotated[str, Field(min_length=32, max_length=MAX_IMAGE_B64_CHARS)]
    devicePixelRatio: Annotated[float, Field(ge=0.1, le=8.0)] = 1.0

    @field_validator('imageBase64')
    @classmethod
    def _valid_png(cls, value: str) -> str:
        _decode_png(value)
        return value


class OcrLine(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    text: str
    box: tuple[float, float, float, float]   # x, y, w, h in source (device) pixels
    score: Annotated[float, Field(ge=0.0, le=1.0)]


class OcrResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    engine: str
    lines: list[OcrLine]


class PiiRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    text: Annotated[str, Field(min_length=1, max_length=MAX_TEXT_CHARS)]
    minScore: Annotated[float, Field(ge=0.0, le=1.0)] = 0.35


class PiiEntity(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    type: str
    start: Annotated[int, Field(ge=0)]
    end: Annotated[int, Field(ge=0)]
    # Heuristic weight, NOT a probability (Presidio: regex+checksum vs spaCy NER confidence).
    score: Annotated[float, Field(ge=0.0, le=1.0)]


class PiiResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    engine: str
    entities: list[PiiEntity]


def create_analyzer_router() -> APIRouter:
    router = APIRouter(prefix='/analyze')

    @router.post('/ocr', response_model=OcrResult)
    def ocr(body: OcrRequest, request: Request):
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        # Imported lazily so the module (and its tests for validation behaviour) load even
        # where the OCR engine's native deps are unavailable.
        from server.ocr import run_ocr, OcrUnavailable
        try:
            lines = run_ocr(_decode_png(body.imageBase64), body.devicePixelRatio)
        except OcrUnavailable:
            return JSONResponse(status_code=503, content={'error': 'ocr engine unavailable'})
        return OcrResult(protocol=1, engine='rapidocr-ppocrv4',
                         lines=[OcrLine(text=t, box=b, score=s) for t, b, s in lines])

    @router.post('/pii', response_model=PiiResult)
    def pii(body: PiiRequest, request: Request):
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        from server.pii import analyze_pii, PiiUnavailable
        try:
            spans = analyze_pii(body.text, min_score=body.minScore)
        except PiiUnavailable:
            return JSONResponse(status_code=503, content={'error': 'pii engine unavailable'})
        return PiiResult(protocol=1, engine='presidio-spacy-lg',
                         entities=[PiiEntity(type=t, start=s, end=e, score=sc) for t, s, e, sc in spans])

    return router


analyzer_app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@analyzer_app.exception_handler(RequestValidationError)
async def _invalid(_request, _error):
    # Never echo rejected input.
    return JSONResponse(status_code=422, content={'error': 'invalid analyzer request'})


@analyzer_app.get('/health')
def health():
    return {'status': 'ok', 'service': 'analyzer'}


analyzer_app.include_router(create_analyzer_router())

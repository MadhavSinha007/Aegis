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
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator

MAX_IMAGE_B64_CHARS = 12_000_000   # ~9 MB decoded; a downscaled viewport PNG is well under
MAX_TEXT_CHARS = 200_000

_LOOPBACK = ('127.0.0.1', 'localhost', '::1', '[::1]')
DEV_EXTENSION_ID_PATH = Path(__file__).parents[1] / '.dev-keys' / 'extension-id.txt'


def _pinned_extension_origin() -> str | None:
    try:
        extension_id = DEV_EXTENSION_ID_PATH.read_text().strip()
    except OSError:
        return None
    return f'chrome-extension://{extension_id}' if extension_id else None


def _loopback_only(request: Request) -> JSONResponse | None:
    origin = request.headers.get('origin')
    if origin is None:
        return None
    if origin == _pinned_extension_origin():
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


MAX_FIELD_VALUE_CHARS = 512


class FieldValueRequest(BaseModel):
    """Signal 2 of the layered field-sensitivity system: classify ONE candidate field value
    (an OCR'd on-page value, or a value about to be filled). Content evidence only -- no
    label, no page context. The value is not logged and not echoed back."""
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    value: Annotated[str, Field(min_length=1, max_length=MAX_FIELD_VALUE_CHARS)]
    minScore: Annotated[float, Field(ge=0.0, le=1.0)] = 0.3


class FieldValueResult(BaseModel):
    """The value itself is never returned -- only the winning entity type, its score, and
    whether a checksum recogniser validated it."""
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    engine: str
    entityType: str | None
    score: Annotated[float, Field(ge=0.0, le=1.0)]
    checksumPassed: bool


MAX_SCENE_TEXTS = 2000
MAX_SCENE_TEXT_LEN = 4000
# One in-browser OCR'd line: client-vision migration (docs/CLIENT-VISION-MIGRATION.md) Task 5.
# Bounded the same way as MAX_SCENE_TEXTS/MAX_SCENE_TEXT_LEN -- this is untrusted client input,
# same size discipline as `texts` below.
MAX_SCENE_OCR_LINES = 2000


class SceneRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    imageBase64: Annotated[str, Field(max_length=MAX_IMAGE_B64_CHARS)] | None = None
    # Caller-supplied text units (e.g. DOM textRuns), scanned alongside OCR output.
    texts: Annotated[list[Annotated[str, Field(max_length=MAX_SCENE_TEXT_LEN)]],
                     Field(max_length=MAX_SCENE_TEXTS)] = []
    devicePixelRatio: Annotated[float, Field(ge=0.1, le=8.0)] = 1.0
    minScore: Annotated[float, Field(ge=0.0, le=1.0)] = 0.4

    @field_validator('imageBase64')
    @classmethod
    def _valid_png(cls, value):
        if value is not None:
            _decode_png(value)
        return value


class SceneLine(BaseModel):
    """One OCR line. NO recognised text is returned -- only a presence flag, geometry, and the
    entity *types* found in it."""
    model_config = ConfigDict(extra='forbid', strict=True)
    box: tuple[float, float, float, float]
    pii: list[str]
    secrets: list[str]
    redact: bool


class ClientOcrLine(BaseModel):
    """One line already recognised BY THE CLIENT (client-vision migration Task 5,
    docs/CLIENT-VISION-MIGRATION.md): extension/client-ocr.ts runs the same PP-OCRv4
    detector+recognizer ONNX models in-browser and sends the recognised text here for PII/
    secrets scanning only -- this endpoint does no OCR itself and never receives an image."""
    model_config = ConfigDict(extra='forbid', strict=True)
    text: Annotated[str, Field(max_length=MAX_SCENE_TEXT_LEN)]
    # JSON has no tuple type -- a client always sends this as a 4-element array. Every OTHER
    # `box: tuple[float, float, float, float]` in this file is server-CONSTRUCTED only (from
    # run_ocr()/detect_faces() output), never deserialised from a request body, so strict mode
    # never meets a JSON list there. This is the first client-facing box field, hence the
    # explicit list-of-4-floats type (still `strict=True` via model_config: exactly 4 items,
    # each a real float/int, no silent string coercion) instead of `tuple[...]`.
    box: Annotated[list[float], Field(min_length=4, max_length=4)]


class SceneTextOnlyRequest(BaseModel):
    """Client-vision migration Task 5: the OCR-on-client counterpart to SceneRequest's
    imageBase64 path. Same PII-scanning/span-reconstruction logic as /analyze/scene, applied to
    caller-supplied (already recognised) OCR lines instead of an image this process would OCR
    itself. Faces are NOT covered here -- face detection has not been migrated client-side yet
    (docs/CLIENT-VISION-MIGRATION.md's summary table), so this endpoint never returns face
    boxes; a caller on this path gets faceEngine=None, faces=[], faceDetection='ok' (meaning
    "not attempted", not "attempted and clean") and must still call /analyze/scene (or an
    image-carrying path) if face redaction is required alongside it."""
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    ocrLines: Annotated[list[ClientOcrLine], Field(max_length=MAX_SCENE_OCR_LINES)] = []
    texts: Annotated[list[Annotated[str, Field(max_length=MAX_SCENE_TEXT_LEN)]],
                     Field(max_length=MAX_SCENE_TEXTS)] = []
    minScore: Annotated[float, Field(ge=0.0, le=1.0)] = 0.4


class SceneTextFinding(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    index: int
    pii: list[str]
    secrets: list[str]


class SceneFace(BaseModel):
    """One detected face-shaped region. DETECTION ONLY -- box + a score. No landmarks, no
    embedding, no identity. Binary redact target, carries no sensitivity tier."""
    model_config = ConfigDict(extra='forbid', strict=True)
    box: tuple[float, float, float, float]
    score: Annotated[float, Field(ge=0.0, le=1.0)]


class FacesOnlyRequest(BaseModel):
    """Client-vision migration Task 5 (docs/CLIENT-VISION-MIGRATION.md): when
    CLIENT_OCR_ENABLED is on, OCR/PII move to /analyze/scene-text-only (client-side OCR), but
    face detection has NOT been migrated yet -- this endpoint preserves the existing face-
    redaction guarantee unchanged by still running server-side YuNet on the image, called
    ALONGSIDE (not instead of) the client-side OCR path. Deliberately the smallest possible
    surface: image in, face boxes out, nothing else -- no OCR, no PII, no texts."""
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    imageBase64: Annotated[str, Field(min_length=32, max_length=MAX_IMAGE_B64_CHARS)]
    devicePixelRatio: Annotated[float, Field(ge=0.1, le=8.0)] = 1.0

    @field_validator('imageBase64')
    @classmethod
    def _valid_png(cls, value: str) -> str:
        _decode_png(value)
        return value


class FacesOnlyResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    faceEngine: str | None
    faces: list[SceneFace]
    faceDetection: Literal['ok', 'unavailable']


class SceneResult(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    ocrEngine: str | None
    faceEngine: str | None = None
    lines: list[SceneLine]
    textFindings: list[SceneTextFinding]
    # Detected face regions -- their own labelled category (not merged into `lines`).
    faces: list[SceneFace] = []
    # 'ok' when face detection ran; 'unavailable' when the FACE detector specifically failed
    # (OCR/PII still returned -- partial failure withholds only the face category, not the
    # whole scene).
    faceDetection: Literal['ok', 'unavailable'] = 'ok'
    # Boxes (source pixels) the caller should mask before anything is shown/sent. Populated by
    # BOTH sensitive OCR lines AND detected faces -- one list, one fail-closed enforcement.
    redactions: list[tuple[float, float, float, float]]


def _scan_ocr_lines(
    ocr_lines: list[tuple[str, tuple[float, float, float, float], float]],
    min_score: float,
) -> tuple[list['SceneLine'], list[tuple[float, float, float, float]]]:
    """PII+secrets scan over already-recognised OCR lines (text, box, score), shared by
    /analyze/scene's own OCR path and /analyze/scene-text-only's client-supplied-OCR path
    (client-vision migration Task 5) so the two never drift. Not the OCR step itself -- this
    is purely the scanning/span-reconstruction pass that runs regardless of where the (text,
    box) pairs came from."""
    from server.pii import analyze_pii, PiiUnavailable
    from server.secrets import find_secrets
    from server.span_reconstruct import Run, noise_variants, reconstruct_spans

    def scan(text: str) -> tuple[list[str], list[str]]:
        if not text.strip():
            return [], []
        pii = sorted({t for t, *_ in analyze_pii(text, min_score=min_score, redactable_only=True)})
        secrets = sorted({k for k, *_ in find_secrets(text)})
        return pii, secrets

    def scan_pii_only(text: str) -> list[str]:
        if not text.strip():
            return []
        return sorted({t for t, *_ in analyze_pii(text, min_score=min_score, redactable_only=True)})

    run_pii: list[list[str]] = []
    run_secrets: list[list[str]] = []
    run_redact: list[bool] = []
    for text, box, _score in ocr_lines:
        pii, secrets = scan(text)
        pii_set = set(pii)
        collapsed = noise_variants(text)
        for variant in collapsed[1:]:
            pii_set.update(scan_pii_only(variant))
        run_pii.append(sorted(pii_set))
        run_secrets.append(secrets)
        run_redact.append(bool(pii_set or secrets))

    runs = [Run(text=t, x=b[0], y=b[1], w=b[2], h=b[3]) for t, b, _s in ocr_lines]
    claimed: set[int] = set()
    for span in reconstruct_spans(runs):
        if claimed.intersection(span.run_indices):
            continue
        span_pii = scan_pii_only(span.text)
        if not span_pii:
            continue
        for idx in span.run_indices:
            run_pii[idx] = sorted(set(run_pii[idx]) | set(span_pii))
            run_redact[idx] = True
            claimed.add(idx)

    lines: list[SceneLine] = []
    redactions: list[tuple[float, float, float, float]] = []
    for (text, box, _score), pii, secrets, redact in zip(ocr_lines, run_pii, run_secrets, run_redact):
        lines.append(SceneLine(box=box, pii=pii, secrets=secrets, redact=redact))
        if redact:
            redactions.append(box)
    return lines, redactions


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

    @router.post('/field-value', response_model=FieldValueResult)
    def field_value(body: FieldValueRequest, request: Request):
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        from server.pii import analyze_pii, PiiUnavailable

        try:
            spans = analyze_pii(body.value, min_score=body.minScore)
        except PiiUnavailable:
            return JSONResponse(status_code=503, content={'error': 'pii engine unavailable'})

        # Highest-scoring entity that covers most of the trimmed value -- a field holds one
        # thing, so the dominant span is the answer.
        best: tuple[str, int, int, float] | None = None
        for span in spans:
            if best is None or span[3] > best[3]:
                best = span
        if best is None:
            return FieldValueResult(protocol=1, engine='presidio-spacy-lg',
                                    entityType=None, score=0.0, checksumPassed=False)

        entity_type, _, _, score = best
        checksum_passed = False
        if entity_type == 'IN_AADHAAR':
            from server.pii_india import verhoeff_ok
            checksum_passed = verhoeff_ok(body.value.strip())
        return FieldValueResult(protocol=1, engine='presidio-spacy-lg',
                                entityType=entity_type, score=score, checksumPassed=checksum_passed)

    @router.post('/scene', response_model=SceneResult)
    def scene(body: SceneRequest, request: Request):
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        if body.imageBase64 is None and not body.texts:
            return JSONResponse(status_code=422, content={'error': 'invalid analyzer request'})

        from server.pii import analyze_pii, PiiUnavailable
        from server.secrets import find_secrets

        def scan(text: str) -> tuple[list[str], list[str]]:
            if not text.strip():
                return [], []
            try:
                pii = sorted({t for t, *_ in analyze_pii(
                    text, min_score=body.minScore, redactable_only=True)})
            except PiiUnavailable:
                raise
            secrets = sorted({k for k, *_ in find_secrets(text)})
            return pii, secrets

        lines: list[SceneLine] = []
        redactions: list[tuple[float, float, float, float]] = []
        ocr_engine: str | None = None
        face_engine: str | None = None
        faces: list[SceneFace] = []
        face_detection = 'ok'

        try:
            if body.imageBase64 is not None:
                png = _decode_png(body.imageBase64)

                from server.ocr import run_ocr, OcrUnavailable
                try:
                    ocr_lines = run_ocr(png, body.devicePixelRatio)
                    ocr_engine = 'rapidocr-ppocrv4'
                except OcrUnavailable:
                    return JSONResponse(status_code=503, content={'error': 'ocr engine unavailable'})

                lines, redactions = _scan_ocr_lines(ocr_lines, body.minScore)

                # Face detection -- runs on the SAME decoded PNG, inside this pipeline, not a
                # separate pass. PARTIAL FAILURE: if YuNet errors, withhold only the FACE
                # category (faces=[], faceDetection='unavailable') -- OCR/PII above already
                # returned. A face box feeds the SAME `redactions` list as a sensitive line.
                from server.faces import detect_faces, FacesUnavailable
                try:
                    for (fx, fy, fw, fh, fscore) in detect_faces(png, body.devicePixelRatio):
                        faces.append(SceneFace(box=(fx, fy, fw, fh), score=fscore))
                        redactions.append((fx, fy, fw, fh))
                    face_engine = 'yunet-2023mar'
                except FacesUnavailable:
                    face_detection = 'unavailable'

            text_findings: list[SceneTextFinding] = []
            for i, text in enumerate(body.texts):
                pii, secrets = scan(text)
                if pii or secrets:
                    text_findings.append(SceneTextFinding(index=i, pii=pii, secrets=secrets))
        except PiiUnavailable:
            return JSONResponse(status_code=503, content={'error': 'pii engine unavailable'})

        return SceneResult(protocol=1, ocrEngine=ocr_engine, faceEngine=face_engine,
                           lines=lines, textFindings=text_findings,
                           faces=faces, faceDetection=face_detection, redactions=redactions)

    @router.post('/scene-text-only', response_model=SceneResult)
    def scene_text_only(body: SceneTextOnlyRequest, request: Request):
        """Client-vision migration Task 5 (docs/CLIENT-VISION-MIGRATION.md): the flag-ON
        counterpart to /analyze/scene when extension/client-ocr.ts has already run OCR
        in-browser. Takes already-recognised (text, box) lines instead of an image -- does NO
        OCR itself, and (per the migration's scope: OCR only, not faces yet) does NOT run face
        detection. faceEngine/faces/faceDetection are always the "not attempted" defaults; a
        caller needing face redaction alongside this must still call /analyze/scene (or handle
        faces via a separate path) until face detection is migrated too."""
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        if not body.ocrLines and not body.texts:
            return JSONResponse(status_code=422, content={'error': 'invalid analyzer request'})

        from server.pii import analyze_pii, PiiUnavailable

        def scan(text: str) -> tuple[list[str], list[str]]:
            if not text.strip():
                return [], []
            from server.secrets import find_secrets
            pii = sorted({t for t, *_ in analyze_pii(text, min_score=body.minScore, redactable_only=True)})
            secrets = sorted({k for k, *_ in find_secrets(text)})
            return pii, secrets

        try:
            ocr_lines = [(ln.text, tuple(ln.box), 1.0) for ln in body.ocrLines]
            lines, redactions = _scan_ocr_lines(ocr_lines, body.minScore)

            text_findings: list[SceneTextFinding] = []
            for i, text in enumerate(body.texts):
                pii, secrets = scan(text)
                if pii or secrets:
                    text_findings.append(SceneTextFinding(index=i, pii=pii, secrets=secrets))
        except PiiUnavailable:
            return JSONResponse(status_code=503, content={'error': 'pii engine unavailable'})

        return SceneResult(protocol=1, ocrEngine='client-ocr-onnxruntime-web' if body.ocrLines else None,
                           faceEngine=None, lines=lines, textFindings=text_findings,
                           faces=[], faceDetection='ok', redactions=redactions)

    @router.post('/faces-only', response_model=FacesOnlyResult)
    def faces_only(body: FacesOnlyRequest, request: Request):
        """Client-vision migration Task 5: called ALONGSIDE /analyze/scene-text-only when
        CLIENT_OCR_ENABLED is on, so turning on client-side OCR does not silently drop face
        redaction (face detection is not migrated yet). Same YuNet call and partial-failure
        semantics as /analyze/scene's face pass -- 'unavailable' means the detector itself
        failed, not "no faces found"."""
        blocked = _loopback_only(request)
        if blocked is not None:
            return blocked
        png = _decode_png(body.imageBase64)
        from server.faces import detect_faces, FacesUnavailable
        faces: list[SceneFace] = []
        try:
            for (fx, fy, fw, fh, fscore) in detect_faces(png, body.devicePixelRatio):
                faces.append(SceneFace(box=(fx, fy, fw, fh), score=fscore))
            return FacesOnlyResult(protocol=1, faceEngine='yunet-2023mar', faces=faces, faceDetection='ok')
        except FacesUnavailable:
            return FacesOnlyResult(protocol=1, faceEngine=None, faces=[], faceDetection='unavailable')

    return router


analyzer_app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
_extension_origin = _pinned_extension_origin()
analyzer_app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        'http://localhost', 'http://127.0.0.1',
        *([_extension_origin] if _extension_origin else []),
    ],
    allow_methods=['GET', 'POST', 'OPTIONS'],
    allow_headers=['content-type'],
)


@analyzer_app.exception_handler(RequestValidationError)
async def _invalid(_request, _error):
    # Never echo rejected input.
    return JSONResponse(status_code=422, content={'error': 'invalid analyzer request'})


@analyzer_app.get('/health')
def health():
    return {'status': 'ok', 'service': 'analyzer'}


analyzer_app.include_router(create_analyzer_router())

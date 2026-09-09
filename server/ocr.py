"""Local OCR via RapidOCR (PP-OCRv4 ONNX). Runs only in .venv-analyzer.

Detection + angle-classification + recognition, all on CPU ONNX. The engine is created once
and reused. Nothing here logs image bytes or recognised text.
"""
from __future__ import annotations

import io
import threading

_engine = None
_engine_lock = threading.Lock()
_MAX_SIDE = 2048   # downscale guard: very large captures cost seconds for no accuracy gain


class OcrUnavailable(RuntimeError):
    """RapidOCR / its native deps could not be loaded or initialised. Caller must fail closed."""


def _get_engine():
    global _engine
    if _engine is not None:
        return _engine
    with _engine_lock:
        if _engine is None:
            try:
                from rapidocr_onnxruntime import RapidOCR
                _engine = RapidOCR()
            except Exception as exc:  # noqa: BLE001 -- any import/init failure is "unavailable"
                raise OcrUnavailable(str(exc)) from exc
    return _engine


def run_ocr(png_bytes: bytes, device_pixel_ratio: float = 1.0) -> list[tuple[str, tuple[float, float, float, float], float]]:
    """Returns [(text, (x, y, w, h), score)] with boxes in the PNG's own pixel space.

    device_pixel_ratio is accepted for the caller's bookkeeping; boxes are left in source
    pixels (the screenshot is captured in device pixels)."""
    try:
        import numpy as np
        from PIL import Image
    except Exception as exc:  # noqa: BLE001
        raise OcrUnavailable(str(exc)) from exc

    engine = _get_engine()
    try:
        image = Image.open(io.BytesIO(png_bytes)).convert('RGB')
    except Exception as exc:  # noqa: BLE001
        raise OcrUnavailable(f'undecodable image: {exc}') from exc

    scale = min(1.0, _MAX_SIDE / max(image.size)) if max(image.size) > _MAX_SIDE else 1.0
    if scale < 1.0:
        image = image.resize((max(1, int(image.width * scale)), max(1, int(image.height * scale))))

    arr = np.asarray(image)
    result, _elapsed = engine(arr)
    if not result:
        return []

    out: list[tuple[str, tuple[float, float, float, float], float]] = []
    for entry in result:
        box_pts, text, score = entry[0], entry[1], entry[2]
        xs = [float(p[0]) for p in box_pts]
        ys = [float(p[1]) for p in box_pts]
        x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
        # undo the downscale so boxes are in the original PNG's pixel space
        inv = 1.0 / scale
        out.append((
            str(text),
            (x0 * inv, y0 * inv, (x1 - x0) * inv, (y1 - y0) * inv),
            max(0.0, min(1.0, float(score))),
        ))
    return out

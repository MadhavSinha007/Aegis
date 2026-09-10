"""Local face DETECTION via YuNet (OpenCV Zoo, MIT). Runs only in .venv-analyzer.

SCOPE: this is a REDACTION GATE. It answers "is there a face-shaped region here" and returns
bounding boxes so the caller can mask them. It is NEVER used for:
  - face recognition / identification / matching a face to a person
  - embeddings / feature vectors
  - verification / liveness

YuNet's landmark outputs are discarded here on purpose. Nothing in this module logs image
bytes. The engine is created once and reused.
"""
from __future__ import annotations

import threading
from pathlib import Path

_MODEL_PATH = Path(__file__).resolve().parent.parent / 'models' / 'face_detection_yunet_2023mar.onnx'
_MAX_SIDE = 2048  # same downscale guard as OCR: huge captures cost time for no gain

_detector = None
_detector_lock = threading.Lock()


class FacesUnavailable(RuntimeError):
    """YuNet / cv2 could not be loaded or run. The caller must fail closed for the FACE
    category only -- OCR/PII results are unaffected; the scene still returns."""


def _get_detector():
    global _detector
    if _detector is not None:
        return _detector
    with _detector_lock:
        if _detector is None:
            try:
                import cv2  # noqa: F401

                if not _MODEL_PATH.exists():
                    raise FacesUnavailable(f'model missing: {_MODEL_PATH.name} (run npm run model:download)')
                # input size is set per-frame below; (0,0) is a placeholder.
                det = cv2.FaceDetectorYN_create(
                    str(_MODEL_PATH), '', (0, 0),
                    score_threshold=0.7,   # a redaction gate wants precision -- a false mask
                    nms_threshold=0.3,     # is cheap, a missed face is the failure mode
                    top_k=200,
                )
                _detector = det
            except FacesUnavailable:
                raise
            except Exception as exc:  # noqa: BLE001 -- any import/init failure is "unavailable"
                raise FacesUnavailable(str(exc)) from exc
    return _detector


def detect_faces(png_bytes: bytes, device_pixel_ratio: float = 1.0) -> list[tuple[float, float, float, float, float]]:
    """Returns [(x, y, w, h, score)] face boxes in the PNG's own pixel space. Empty list when
    there are no faces. Raises FacesUnavailable on any load/decode/inference failure.

    device_pixel_ratio is accepted for symmetry with run_ocr(); boxes are left in source
    pixels (the screenshot is captured in device pixels)."""
    try:
        import cv2
        import numpy as np
    except Exception as exc:  # noqa: BLE001
        raise FacesUnavailable(str(exc)) from exc

    try:
        buf = np.frombuffer(png_bytes, dtype=np.uint8)
        img = cv2.imdecode(buf, cv2.IMREAD_COLOR)  # BGR, what YuNet expects
    except Exception as exc:  # noqa: BLE001
        raise FacesUnavailable(f'undecodable image: {exc}') from exc
    if img is None:
        raise FacesUnavailable('undecodable image')

    h, w = img.shape[:2]
    scale = min(1.0, _MAX_SIDE / max(h, w)) if max(h, w) > _MAX_SIDE else 1.0
    if scale < 1.0:
        img = cv2.resize(img, (max(1, int(w * scale)), max(1, int(h * scale))))
        h, w = img.shape[:2]

    det = _get_detector()
    try:
        det.setInputSize((w, h))
        _retval, faces = det.detect(img)
    except Exception as exc:  # noqa: BLE001
        raise FacesUnavailable(f'inference failed: {exc}') from exc

    if faces is None:
        return []

    inv = 1.0 / scale
    out: list[tuple[float, float, float, float, float]] = []
    for row in faces:
        # YuNet row: [x, y, w, h, 5x landmark (x,y), score]. We take ONLY the box + score;
        # the 10 landmark values are never read, stored, or returned.
        x, y, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        score = max(0.0, min(1.0, float(row[-1])))
        if score < 0.7 or bw <= 1 or bh <= 1:
            continue
        # clamp into frame, then undo the downscale
        x = max(0.0, x)
        y = max(0.0, y)
        out.append((x * inv, y * inv, bw * inv, bh * inv, score))
    return out

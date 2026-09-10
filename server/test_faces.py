"""YuNet face DETECTION as a redaction gate (server/faces.py). Runs on .venv-analyzer:
    .venv-analyzer/Scripts/python.exe -m pytest server/test_faces.py -q

SCOPE of what is tested: boxes come back for a face image, an empty list for a blank
image, and any load/inference failure raises FacesUnavailable cleanly (so the caller can
fail closed for the FACE category only). No recognition / identity / embedding surface
exists to test -- there is none.
"""
from pathlib import Path

import pytest

from server import faces
from server.faces import FacesUnavailable, detect_faces

_FIX = Path(__file__).resolve().parent.parent / 'fixtures' / 'faces'


def _bytes(name: str) -> bytes:
    return (_FIX / name).read_bytes()


def _reset_detector():
    faces._detector = None


@pytest.fixture(autouse=True)
def _fresh_detector():
    _reset_detector()
    yield
    _reset_detector()


def test_single_face_image_returns_one_box():
    out = detect_faces(_bytes('single-face.png'))
    assert len(out) == 1
    x, y, w, h, score = out[0]
    assert w > 1 and h > 1
    assert 0.7 <= score <= 1.0
    assert x >= 0 and y >= 0


def test_two_faces_image_returns_two_boxes():
    out = detect_faces(_bytes('two-faces.png'))
    assert len(out) == 2
    assert all(len(row) == 5 for row in out)          # (x, y, w, h, score) -- no landmarks
    assert all(0.7 <= row[4] <= 1.0 for row in out)


def test_blank_image_returns_empty_list_not_error():
    out = detect_faces(_bytes('no-face.png'))
    assert out == []


def test_missing_model_raises_faces_unavailable(monkeypatch):
    monkeypatch.setattr(faces, '_MODEL_PATH', _FIX / 'does-not-exist.onnx')
    _reset_detector()
    with pytest.raises(FacesUnavailable):
        detect_faces(_bytes('single-face.png'))


def test_undecodable_bytes_raise_faces_unavailable():
    with pytest.raises(FacesUnavailable):
        detect_faces(b'not a png at all')


def test_landmarks_are_never_returned():
    # A YuNet detection row has 15 columns (box 4 + 5 landmarks * 2 + score). The gate must
    # only ever expose the 4 box values and the score -- 5 per face, never 15.
    for row in detect_faces(_bytes('two-faces.png')):
        assert len(row) == 5

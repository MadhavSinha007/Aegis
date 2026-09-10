import importlib.util

import pytest

# The analyzer service (OCR/PII/secrets) runs on a separate CPython 3.12 venv
# (.venv-analyzer) because its native deps have no 3.14 wheels. When collected by the
# 3.14 backend venv, skip its tests rather than fail on the missing engine.
collect_ignore = []
if importlib.util.find_spec('rapidocr_onnxruntime') is None:
    collect_ignore.append('test_analyzer.py')
if importlib.util.find_spec('cv2') is None:
    collect_ignore.append('test_faces.py')
if importlib.util.find_spec('presidio_analyzer') is None:
    collect_ignore.append('test_pii.py')
    collect_ignore.append('test_pii_eval.py')
    collect_ignore.append('test_field_value.py')
if importlib.util.find_spec('presidio_analyzer') is None or importlib.util.find_spec('rapidocr_onnxruntime') is None:
    collect_ignore.append('test_analyze_scene.py')


@pytest.fixture
def anyio_backend():
    return 'asyncio'

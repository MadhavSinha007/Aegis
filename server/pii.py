"""Local PII detection via Microsoft Presidio (spaCy NER + regex/checksum recognizers).
Runs only in .venv-analyzer. Nothing here logs the analysed text.

Note: Presidio scores are heuristic weights, not probabilities -- a regex hit is 0.6-1.0
depending on checksum, an NER hit is spaCy's own confidence. The caller must treat the
`score` as a ranking weight, not a statistical probability.
"""
from __future__ import annotations

import threading

# Contextual entities we keep from the spaCy/Presidio default set, plus our custom regexes.
DEFAULT_ENTITIES = (
    'PERSON', 'EMAIL_ADDRESS', 'PHONE_NUMBER', 'CREDIT_CARD', 'IBAN_CODE',
    'IP_ADDRESS', 'LOCATION', 'DATE_TIME', 'US_SSN', 'CRYPTO', 'URL',
    'MEDICAL_LICENSE', 'NRP', 'STREET_ADDRESS',
)
INDIA_ENTITIES = ('IN_AADHAAR', 'IN_PAN', 'IN_GST', 'IN_IFSC', 'IN_MOBILE', 'IN_VOTER', 'IN_PASSPORT')

# Types that should trigger redaction (hide before anything is shown/sent). DATE_TIME, URL and
# NRP are recognised and returned by /analyze/pii but do NOT drive the redaction decision for a
# form-filling tool -- flagging every date/link over-masks benign text.
REDACTABLE_TYPES = frozenset({
    'PERSON', 'EMAIL_ADDRESS', 'PHONE_NUMBER', 'CREDIT_CARD', 'IBAN_CODE', 'IP_ADDRESS',
    'LOCATION', 'STREET_ADDRESS', 'US_SSN', 'CRYPTO', 'MEDICAL_LICENSE', *INDIA_ENTITIES,
})

MAX_TEXT_CHARS = 200_000

_engine = None
_lock = threading.Lock()


class PiiUnavailable(RuntimeError):
    """Presidio / spaCy model could not be loaded. Caller must fail closed."""


def _get_engine():
    global _engine
    if _engine is not None:
        return _engine
    with _lock:
        if _engine is None:
            try:
                from presidio_analyzer import AnalyzerEngine
                from presidio_analyzer.nlp_engine import NlpEngineProvider
                from server.pii_india import indian_recognizers, generic_recognizers

                provider = NlpEngineProvider(nlp_configuration={
                    'nlp_engine_name': 'spacy',
                    'models': [{'lang_code': 'en', 'model_name': 'en_core_web_lg'}],
                })
                engine = AnalyzerEngine(nlp_engine=provider.create_engine(),
                                        supported_languages=['en'])
                for rec in [*indian_recognizers(), *generic_recognizers()]:
                    engine.registry.add_recognizer(rec)
                _engine = engine
            except Exception as exc:  # noqa: BLE001
                raise PiiUnavailable(str(exc)) from exc
    return _engine


def analyze_pii(text: str, min_score: float = 0.35,
                redactable_only: bool = False) -> list[tuple[str, int, int, float]]:
    """Returns [(entity_type, start, end, score)] sorted by start. Overlapping spans are
    resolved by Presidio (highest score wins). Text is capped; a longer input is truncated
    rather than allowed to throw -- a bypass-by-length would be a real vulnerability.

    redactable_only: drop DATE_TIME / URL / NRP -- recognised, but not reasons to mask a
    field for a form-filling tool (they over-mask benign copy)."""
    engine = _get_engine()
    clipped = text[:MAX_TEXT_CHARS]
    results = engine.analyze(
        text=clipped, language='en',
        entities=list(DEFAULT_ENTITIES) + list(INDIA_ENTITIES),
        score_threshold=min_score,
        return_decision_process=False,
    )
    spans = sorted(
        ((r.entity_type, int(r.start), int(r.end), round(float(r.score), 3)) for r in results
         if not redactable_only or r.entity_type in REDACTABLE_TYPES),
        key=lambda s: (s[1], -s[3]),
    )
    return spans

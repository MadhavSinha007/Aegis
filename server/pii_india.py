"""Custom Presidio recognizers for Indian PII (Aadhaar, PAN, GSTIN, IFSC, mobile, voter id,
passport). Regex + checksum + context, matching Presidio's own pattern-recognizer style.
"""
from __future__ import annotations

from presidio_analyzer import Pattern, PatternRecognizer

# --- Verhoeff checksum (Aadhaar) --------------------------------------------------------------
_D = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
    [2, 3, 4, 0, 1, 7, 8, 9, 5, 6], [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
    [4, 0, 1, 2, 3, 9, 5, 6, 7, 8], [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
    [6, 5, 9, 8, 7, 1, 0, 4, 3, 2], [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
    [8, 7, 6, 5, 9, 3, 2, 1, 0, 4], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
]
_P = [
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
    [5, 8, 0, 3, 7, 9, 6, 1, 4, 2], [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
    [9, 4, 5, 3, 1, 2, 6, 8, 7, 0], [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
    [2, 7, 9, 3, 8, 0, 6, 4, 1, 5], [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
]


def verhoeff_ok(number: str) -> bool:
    digits = [int(d) for d in number if d.isdigit()]
    if len(digits) != 12:
        return False
    c = 0
    for i, d in enumerate(reversed(digits)):
        c = _D[c][_P[i % 8][d]]
    return c == 0


class _AadhaarRecognizer(PatternRecognizer):
    def __init__(self) -> None:
        super().__init__(
            supported_entity='IN_AADHAAR',
            patterns=[Pattern('aadhaar (12 digits)', r'\b[2-9]\d{3}\s?\d{4}\s?\d{4}\b', 0.3)],
            context=['aadhaar', 'aadhar', 'uid', 'uidai', 'आधार'],
        )

    def validate_result(self, pattern_text: str):  # noqa: D401
        return verhoeff_ok(pattern_text) or None  # True -> keep+boost, None -> undecided


def indian_recognizers() -> list[PatternRecognizer]:
    return [
        _AadhaarRecognizer(),
        PatternRecognizer(
            supported_entity='IN_PAN',
            patterns=[Pattern('pan', r'\b[A-Z]{5}[0-9]{4}[A-Z]\b', 0.6)],
            context=['pan', 'permanent account', 'income tax'],
        ),
        PatternRecognizer(
            supported_entity='IN_GST',
            patterns=[Pattern('gstin', r'\b\d{2}[A-Z]{5}\d{4}[A-Z]\d[A-Z\d]Z[A-Z\d]\b', 0.7)],
            context=['gst', 'gstin', 'tax'],
        ),
        PatternRecognizer(
            supported_entity='IN_IFSC',
            patterns=[Pattern('ifsc', r'\b[A-Z]{4}0[A-Z0-9]{6}\b', 0.55)],
            context=['ifsc', 'bank', 'branch', 'neft', 'rtgs'],
        ),
        PatternRecognizer(
            supported_entity='IN_MOBILE',
            patterns=[Pattern('mobile', r'\b(?:\+?91[\-\s]?|0)?[6-9]\d{9}\b', 0.45)],
            context=['mobile', 'phone', 'contact', 'whatsapp', 'call'],
        ),
        PatternRecognizer(
            supported_entity='IN_VOTER',
            patterns=[Pattern('epic', r'\b[A-Z]{3}[0-9]{7}\b', 0.4)],
            context=['voter', 'epic', 'election'],
        ),
        PatternRecognizer(
            supported_entity='IN_PASSPORT',
            patterns=[Pattern('passport', r'\b[A-PR-WY][1-9]\d\s?\d{4}[1-9]\b', 0.4)],
            context=['passport'],
        ),
    ]

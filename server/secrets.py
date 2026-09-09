"""Minimal offline secret detection: high-signal token shapes + Shannon entropy.

Deliberately small -- for a form-filling privacy tool this is a lower-value stage than OCR/PII
(the user's own call). No network, no live verification (that would break the whole pitch).
If this grows, swap in `detect-secrets` (Yelp, pure-Python, entropy plugins) which is already
compatible with .venv-analyzer. Nothing here logs the analysed text.
"""
from __future__ import annotations

import math
import re

# type -> compiled pattern. Only shapes with very low false-positive rates.
_PATTERNS: dict[str, re.Pattern[str]] = {
    'aws_access_key_id': re.compile(r'\b((?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA|ANVA)[A-Z0-9]{16})\b'),
    'github_pat': re.compile(r'\b(gh[pousr]_[A-Za-z0-9]{36,255})\b'),
    'slack_token': re.compile(r'\b(xox[baprs]-[A-Za-z0-9-]{10,})\b'),
    'stripe_secret_key': re.compile(r'\b((?:sk|rk)_live_[A-Za-z0-9]{20,})\b'),
    'google_api_key': re.compile(r'\b(AIza[0-9A-Za-z_\-]{35})\b'),
    'jwt': re.compile(r'\b(eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,})\b'),
    'private_key_block': re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----'),
    'generic_api_key_assignment': re.compile(
        r'(?i)\b(?:api[_-]?key|secret|token|passwd|password|access[_-]?token)\b\s*[:=]\s*["\']?([A-Za-z0-9_\-]{16,})'),
}

_ENTROPY_CANDIDATE = re.compile(r'\b[A-Za-z0-9+/_\-]{24,}\b')


def _shannon(s: str) -> float:
    if not s:
        return 0.0
    counts: dict[str, int] = {}
    for ch in s:
        counts[ch] = counts.get(ch, 0) + 1
    n = len(s)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


def find_secrets(text: str) -> list[tuple[str, int, int]]:
    """Returns [(kind, start, end)] -- never the matched value."""
    out: list[tuple[str, int, int]] = []
    for kind, pat in _PATTERNS.items():
        for m in pat.finditer(text):
            g = m.start(1) if m.groups() else m.start()
            e = m.end(1) if m.groups() else m.end()
            out.append((kind, g, e))
    hit_ranges = [(s, e) for _, s, e in out]
    for m in _ENTROPY_CANDIDATE.finditer(text):
        s, e = m.span()
        if any(s < he and e > hs for hs, he in hit_ranges):
            continue
        tok = m.group()
        # High-entropy AND mixed alphabet -> likely a key, not a hash of English words.
        if _shannon(tok) >= 4.0 and any(c.isdigit() for c in tok) and any(c.isalpha() for c in tok):
            out.append(('high_entropy_string', s, e))
    out.sort(key=lambda x: x[1])
    return out

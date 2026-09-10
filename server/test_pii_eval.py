"""B4 regression: the frozen fixtures/phase2 labelled set must keep these PII properties.
Guards the historical email leak and the benign over-masking that the regex path had.
Runs on .venv-analyzer (see server/eval_pii.py for the full report).
"""
import json
from pathlib import Path

from server.pii import analyze_pii

MANIFEST = json.loads((Path(__file__).parents[1] / 'fixtures/phase2/manifest.json').read_text())
THRESHOLD = 0.4


def _regions(category: str):
    return [(e['id'], r['text']) for e in MANIFEST for r in e['regions'] if r['category'] == category]


def test_historical_email_leak_is_closed():
    text = next(t for fid, t in _regions('email') if fid == 'email-tuning-04')
    types = {t for t, *_ in analyze_pii(text, min_score=THRESHOLD)}
    assert 'EMAIL_ADDRESS' in types, f'{text!r} still leaks'


def test_no_benign_region_triggers_redaction():
    for fid, text in _regions('benign'):
        redactable = analyze_pii(text, min_score=THRESHOLD, redactable_only=True)
        assert redactable == [], f'benign {fid} over-masked: {redactable}'


def test_full_street_addresses_are_all_caught():
    hits = 0
    total = 0
    for _fid, text in _regions('address'):
        total += 1
        types = {t for t, *_ in analyze_pii(text, min_score=THRESHOLD)}
        if types & {'LOCATION', 'STREET_ADDRESS'}:
            hits += 1
    assert hits == total, f'address recall {hits}/{total}'


def test_well_formed_synthetic_emails_mostly_caught():
    good = [t for _f, t in _regions('email') if '@' in t and t.split('@')[-1].count('.') >= 1
            and not t.endswith('@')]
    caught = sum('EMAIL_ADDRESS' in {x for x, *_ in analyze_pii(t, min_score=THRESHOLD)} for t in good)
    assert caught / len(good) >= 0.8, f'{caught}/{len(good)} well-formed emails'


def test_split_fragment_pairs_recombine_to_a_valid_entity():
    """The historical email/phone recall gap was entirely split values: two OCR fragments,
    neither valid alone (`karan.mehta3@` + `testcorp-3.test`, `95382` + `71605`). The
    frozen fixture regions carry the fragments in order -- their DIRECT or SPACED join must
    classify, which is what /analyze/scene's span reconstruction relies on. (The image-level
    end-to-end assertion lives in server/test_analyze_scene.py.)"""
    from server.span_reconstruct import noise_variants
    for fid_prefix, want in [('email', {'EMAIL_ADDRESS'}), ('phone', {'PHONE_NUMBER', 'IN_MOBILE'})]:
        by_fixture: dict[str, list[str]] = {}
        for fid, text in _regions(fid_prefix):
            by_fixture.setdefault(fid, []).append(text)
        split = {fid: frags for fid, frags in by_fixture.items() if len(frags) >= 2}
        assert split, f'expected at least one split {fid_prefix} fixture in the frozen set'
        for fid, frags in split.items():
            joins = {''.join(frags), ' '.join(frags)}
            joins |= {v for j in list(joins) for v in noise_variants(j)}
            hit = any(want & {t for t, *_ in analyze_pii(j, min_score=THRESHOLD)} for j in joins)
            assert hit, f'{fid}: fragments {frags} do not recombine to {want}'


def test_ambiguous_false_positive_rate_bounded():
    amb = _regions('ambiguous')
    flagged = sum(bool(analyze_pii(t, min_score=THRESHOLD, redactable_only=True)) for _f, t in amb)
    assert flagged / len(amb) <= 0.35, f'ambiguous fp {flagged}/{len(amb)}'

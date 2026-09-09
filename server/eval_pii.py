"""B4: run the frozen fixtures/phase2 labelled set through the new Presidio PII engine and
report per-category detection + false positives. Text-level only (no OCR) so it measures the
PII stage in isolation. Historical (regex-era) numbers live in
fixtures/phase2/results/leakage-report.json and are NOT comparable line-for-line.

    .venv-analyzer/Scripts/python.exe -m server.eval_pii
"""
from __future__ import annotations

import json
from collections import defaultdict
from pathlib import Path

from server.pii import analyze_pii

ROOT = Path(__file__).parents[1]
MANIFEST = json.loads((ROOT / 'fixtures/phase2/manifest.json').read_text())
THRESHOLD = 0.4

# fixture category -> Presidio entity types that count as "correctly caught"
EXPECTED = {
    'email': {'EMAIL_ADDRESS'},
    'phone': {'PHONE_NUMBER', 'IN_MOBILE'},
    'address': {'LOCATION', 'STREET_ADDRESS'},
    'name-in-address': {'PERSON'},
}
# categories that must NOT be confidently flagged
NEGATIVE = {'benign', 'ambiguous'}


def main() -> None:
    caught = defaultdict(int)
    total = defaultdict(int)
    any_hit = defaultdict(int)         # any entity at all (redaction would fire)
    fp_flagged = defaultdict(int)      # negative category, but something fired
    fp_total = defaultdict(int)
    misses: list[tuple[str, str, str]] = []

    for entry in MANIFEST:
        for region in entry['regions']:
            cat = region['category']
            text = region['text']
            spans = analyze_pii(text, min_score=THRESHOLD, redactable_only=(cat in NEGATIVE))
            types = {t for t, *_ in spans}

            if cat in NEGATIVE:
                fp_total[cat] += 1
                if spans:
                    fp_flagged[cat] += 1
                continue

            total[cat] += 1
            if spans:
                any_hit[cat] += 1
            if types & EXPECTED.get(cat, set()):
                caught[cat] += 1
            else:
                misses.append((entry['id'], cat, text))

    print(f'\n=== Presidio PII on fixtures/phase2 (threshold {THRESHOLD}) ===\n')
    print(f'{"category":<18}{"caught/total":>14}{"recall":>9}{"any-entity":>12}')
    report = {'threshold': THRESHOLD, 'byCategory': {}, 'falsePositives': {}, 'misses': []}
    for cat in sorted(total):
        rec = caught[cat] / total[cat]
        hit = any_hit[cat] / total[cat]
        print(f'{cat:<18}{f"{caught[cat]}/{total[cat]}":>14}{rec:>9.2f}{hit:>12.2f}')
        report['byCategory'][cat] = {'caught': caught[cat], 'total': total[cat],
                                     'recall': round(rec, 3), 'anyEntityRate': round(hit, 3)}

    print(f'\n{"negative cat":<18}{"flagged/total":>14}{"fp-rate":>9}')
    for cat in sorted(fp_total):
        fpr = fp_flagged[cat] / fp_total[cat]
        print(f'{cat:<18}{f"{fp_flagged[cat]}/{fp_total[cat]}":>14}{fpr:>9.2f}')
        report['falsePositives'][cat] = {'flagged': fp_flagged[cat], 'total': fp_total[cat],
                                         'rate': round(fpr, 3)}

    print(f'\n--- {len(misses)} required-secret region(s) NOT caught by an expected type ---')
    for fid, cat, text in misses:
        print(f'  {fid:<22} {cat:<16} {text!r}')
        report['misses'].append({'fixture': fid, 'category': cat, 'text': text})

    # the historically leaked sample
    leaked = next(r['text'] for e in MANIFEST if e['id'] == 'email-tuning-04' for r in e['regions'] if r['category'] == 'email')
    spans = analyze_pii(leaked, min_score=THRESHOLD)
    print(f'\nemail-tuning-04 ({leaked!r}) -> {[t for t, *_ in spans] or "STILL MISSED"}')
    report['emailTuning04'] = {'text': leaked, 'entities': [t for t, *_ in spans]}

    out = ROOT / 'fixtures/phase2/results/pii-presidio-report.json'
    out.write_text(json.dumps(report, indent=2))
    print(f'\nwrote {out.relative_to(ROOT)}')


if __name__ == '__main__':
    main()

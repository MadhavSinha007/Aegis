"""span_reconstruct: geometry-only merging of adjacent OCR runs into candidate spans.
Pure module -- runs on either venv (no OCR / PII deps).
"""
from server.span_reconstruct import Run, reconstruct_spans


def _run(text, x, y, w=40.0, h=16.0):
    return Run(text=text, x=x, y=y, w=w, h=h)


def test_two_adjacent_runs_on_one_line_produce_a_span():
    runs = [_run('karan.mehta3@', 10, 100, w=90), _run('testcorp-3.test', 104, 100, w=110)]
    spans = reconstruct_spans(runs)
    texts = {s.text for s in spans}
    assert 'karan.mehta3@testcorp-3.test' in texts          # direct join -- the valid email
    assert 'karan.mehta3@ testcorp-3.test' in texts          # spaced join also offered
    # the span covers both runs and its box spans them
    span = next(s for s in spans if s.text == 'karan.mehta3@testcorp-3.test')
    assert span.run_indices == (0, 1)
    assert span.box[0] == 10 and span.box[2] >= 200


def test_far_apart_runs_do_not_merge():
    # a gap much wider than one glyph advance -> different column/field, no span
    runs = [_run('label:', 10, 100, w=40), _run('9876543210', 400, 100, w=100)]
    assert reconstruct_spans(runs) == []


def test_runs_on_different_lines_do_not_merge():
    runs = [_run('95382', 10, 100), _run('71605', 10, 140)]  # 40px below, no vertical overlap
    assert reconstruct_spans(runs) == []


def test_dashed_phone_split_keeps_the_separator_via_direct_join():
    runs = [_run('98888', 10, 100, w=45), _run('-88889', 56, 100, w=52)]
    texts = {s.text for s in spans} if (spans := reconstruct_spans(runs)) else set()
    assert '98888-88889' in texts        # direct join preserves the dash -> valid number
    assert '98888 -88889' in texts       # spaced variant also present (harmless)


def test_span_length_is_bounded():
    runs = [_run(f'p{i}', 10 + i * 30, 100, w=25) for i in range(6)]
    spans = reconstruct_spans(runs)
    # no span covers more than 3 runs
    assert spans and all(len(s.run_indices) <= 3 for s in spans)
    # ...and every span is a contiguous chain starting from some run
    for s in spans:
        assert list(s.run_indices) == list(range(s.run_indices[0], s.run_indices[0] + len(s.run_indices)))


def test_single_runs_are_never_returned_as_spans():
    runs = [_run('lonely', 10, 100)]
    assert reconstruct_spans(runs) == []
    # even in a chain, the minimum span length is 2
    runs = [_run('a', 10, 100, w=15), _run('b', 26, 100, w=15)]
    assert all(len(s.run_indices) >= 2 for s in reconstruct_spans(runs))


def test_slightly_overlapping_runs_still_merge():
    # some engines emit runs that overlap by a pixel; a small negative gap must be allowed
    runs = [_run('john.', 10, 100, w=40), _run('doe@x.io', 48, 100, w=70)]
    assert any(s.text == 'john.doe@x.io' for s in reconstruct_spans(runs))

"""Merge spatially adjacent OCR runs into candidate spans, and collapse OCR whitespace
noise, before PII matching.

Two failure modes this closes, both seen in the frozen phase2 text-level recall (email
66.7%, phone 71.4%, every miss a split/mangled value):

  1. A value split ACROSS runs -- `95382` + `71605` (a phone broken mid-digits),
     `karan.mehta3@` + `testcorp-3.test`. Neither fragment matches on its own.
  2. OCR inserting SPURIOUS spaces inside one run -- `karan.me hta3 @testcorp-3.test`.
     Presidio's email pattern then sees only a URL.

The fix (mirrors the phase2 detect.mjs forward-merge pass, plus a whitespace-collapse
variant): build candidate spans by concatenating each run with its immediate next
neighbours when they sit on the same text line and are horizontally close, AND for every
candidate (single run included, via `noise_variants`) also emit a whitespace-stripped form.
Recognisers run against the raw runs AND every candidate; the caller takes the UNION. A
candidate that matches marks every run it covers for redaction.

Pure and deterministic. No model, no OCR here -- it only regroups boxes and text the engine
already produced. Tuned on geometry alone (line overlap + horizontal gap as a fraction of
glyph height), never on the fixture text.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

# A neighbour run counts as "same visual line" when its vertical span overlaps the anchor's
# by at least this fraction of the smaller height. OCR line boxes for one rendered line jitter
# a pixel or two; 0.5 tolerates that without bridging separate rows.
_LINE_OVERLAP_MIN = 0.5
# ...and horizontally "adjacent" when the gap between them is at most this multiple of the
# anchor's height (~two glyph advances / one wide space). OCR splits a single value with a
# gap this size routinely; a real column/field boundary is several times wider. Negative gap
# (overlap) is fine -- some engines emit slightly overlapping runs.
_MAX_GAP_RATIO = 2.0
# A value can also WRAP across two lines (a long email/address rendered narrow): the next
# run sits roughly below this one, left edges close, with only a normal line gap between.
# "roughly below" = left-edge offset within this multiple of the anchor's height...
_STACK_X_TOLERANCE_RATIO = 1.5
# ...and the vertical gap between the anchor's bottom and the next run's top is at most this
# multiple of the anchor's height (about one blank line). Wider = a separate paragraph/field.
_STACK_Y_GAP_RATIO = 1.0
# How many following runs to try folding into one span. A value split into more than 3 OCR
# runs is rare; keeping this small bounds the extra recogniser calls to O(n * k).
_MAX_SPAN_RUNS = 3


@dataclass(frozen=True)
class Run:
    """One OCR run: text + (x, y, w, h) box in image pixels."""

    text: str
    x: float
    y: float
    w: float
    h: float

    @property
    def right(self) -> float:
        return self.x + self.w

    @property
    def bottom(self) -> float:
        return self.y + self.h


@dataclass(frozen=True)
class Span:
    """A reconstructed candidate: joined text + the indices of the runs it covers."""

    text: str
    run_indices: tuple[int, ...]
    # Union box of the member runs, for masking.
    box: tuple[float, float, float, float]


def _same_line(a: Run, b: Run) -> bool:
    top = max(a.y, b.y)
    bot = min(a.bottom, b.bottom)
    overlap = bot - top
    if overlap <= 0:
        return False
    return overlap >= _LINE_OVERLAP_MIN * min(a.h, b.h)


def _horizontally_adjacent(a: Run, b: Run) -> bool:
    """b continues a on the SAME line, within ~one wide space to the right."""
    if not _same_line(a, b):
        return False
    gap = b.x - a.right
    return gap <= _MAX_GAP_RATIO * a.h  # gap may be negative (slight overlap) -- allowed


def _vertically_stacked(a: Run, b: Run) -> bool:
    """b is a WRAP continuation of a: sitting just below it, left edges roughly aligned, with
    only a normal line gap between. Covers a long value rendered narrow (email/address that
    wrapped) which OCR then emits as two stacked runs."""
    if _same_line(a, b):
        return False
    if b.y < a.y:  # must be below, and we only merge forward
        return False
    x_off = abs(b.x - a.x)
    y_gap = b.y - a.bottom
    return x_off <= _STACK_X_TOLERANCE_RATIO * a.h and -a.h <= y_gap <= _STACK_Y_GAP_RATIO * a.h


def _adjacent(a: Run, b: Run) -> bool:
    """b is a continuation of a -- either along the same line or wrapped onto the next."""
    return _horizontally_adjacent(a, b) or _vertically_stacked(a, b)


def _union_box(runs: list[Run]) -> tuple[float, float, float, float]:
    x = min(r.x for r in runs)
    y = min(r.y for r in runs)
    mx = max(r.right for r in runs)
    my = max(r.bottom for r in runs)
    return (x, y, mx - x, my - y)


_WS = re.compile(r"\s+")


def noise_variants(text: str) -> list[str]:
    """Text forms to try for one candidate: as-is, and with ALL internal whitespace removed.

    OCR sprinkles spurious spaces inside a token (`karan.me hta3 @x.io`); the collapsed form
    (`karan.mehta3@x.io`) is what matches. Order matters only for readability -- the caller
    unions the findings. De-duplicated; empty strings dropped.
    """
    out = [text]
    collapsed = _WS.sub("", text)
    if collapsed and collapsed != text:
        out.append(collapsed)
    return out


def reconstruct_spans(runs: list[Run]) -> list[Span]:
    """Every multi-run candidate span (length 2.._MAX_SPAN_RUNS) formed from adjacent runs,
    SHORTEST FIRST.

    Single runs are NOT returned as spans -- the caller scans those directly (and applies
    `noise_variants` to them). For each multi-run grouping this emits, in order:
      - the DIRECT join (no separator) -- a fragment may already carry its own separator
        (a dashed phone split "98888" / "-88889" -> "98888-88889");
      - the SPACE join -- "John" / "Smith" -> "John Smith";
      - the WHITESPACE-COLLAPSED direct join -- covers spurious OCR spaces inside a
        fragment ("karan.me" / "hta3 @" / "testcorp-3.test" -> "karan.mehta3@testcorp-3.test").
    Duplicates are skipped.

    Ordered by member count ascending: the caller applies the FIRST (smallest) span that
    matches and covers a given run, so a 2-run value span wins over a 3-run span that also
    swept in an adjacent label. Within one member count, the emit order above holds.
    """
    by_len: dict[int, list[Span]] = {}
    n = len(runs)
    for i in range(n):
        chain = [i]
        for j in range(i + 1, min(n, i + _MAX_SPAN_RUNS)):
            if not _adjacent(runs[j - 1], runs[j]):
                break
            chain.append(j)
            members = [runs[k] for k in chain]
            box = _union_box(members)
            idx = tuple(chain)
            joined_direct = "".join(m.text for m in members)
            joined_spaced = " ".join(m.text for m in members)
            collapsed = _WS.sub("", joined_direct)
            seen: set[str] = set()
            for cand in (joined_direct, joined_spaced, collapsed):
                if cand and cand not in seen:
                    seen.add(cand)
                    by_len.setdefault(len(idx), []).append(Span(text=cand, run_indices=idx, box=box))
    out: list[Span] = []
    for k in sorted(by_len):
        out.extend(by_len[k])
    return out

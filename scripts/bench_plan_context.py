"""Latency + acceptance bench for the Schema A -> /plan-context -> Qwen -> Schema B loop,
INFERENCE ONLY (no browser). Calls the REAL server.context_planner.plan_from_context, so it
exercises the exact prompt + parse + validate + ref-cross-check the live path uses.

Run on the machine that will present the demo, under realistic conditions (on battery, warm
machine, other demo software already open -- not a cold start):

    .venv/Scripts/python.exe scripts/bench_plan_context.py [runs] [fields]

Defaults: 15 runs, 3 fields. Reports min / median / p90 / max / worst-case, and how many
plans were accepted vs rejected (a rejection = fail closed, 0 fields filled).

The FULL browser scan->fill cycle is roughly inference + ~2s (capture + vision pass + DOM
writes); the @vlm e2e test 'plan-context loop' prints that end-to-end number.
"""
from __future__ import annotations

import asyncio
import os
import statistics
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from server.context_planner import ContextPlanRejected, plan_from_context  # noqa: E402
from server.contract import assert_sanitized_context  # noqa: E402

BASE = os.environ.get("VLM_BASE_URL", "http://127.0.0.1:8973")
RUNS = int(sys.argv[1]) if len(sys.argv) > 1 else 15
NFIELDS = int(sys.argv[2]) if len(sys.argv) > 2 else 3

_KINDS = ["email", "full_name", "postal_code", "phone", "given_name", "family_name",
          "street_address", "city", "region", "country"]


def _uuid(n: int) -> str:
    s = str(n)
    return (s * 8 + "-" + s * 4 + "-4" + s * 3 + "-8" + s * 3 + "-" + s * 12)[:36]


def _ctx(nfields: int):
    fields = [
        {
            "ref": _uuid(i + 2), "kind": _KINDS[i % len(_KINDS)], "sensitivity": "HIGH",
            "has_local_value": True, "confidence": 0.9, "resolution_source": "attributes",
            "necessity": "high", "necessity_score": 0.9, "disclosure_policy": "abstract",
            "unscored": False,
        }
        for i in range(nfields)
    ]
    return assert_sanitized_context({
        "schema_version": "1.2.1", "page_id": _uuid(1), "origin_class": "same_origin_form",
        "fields": fields, "constraints": ["fill"],
    })


def _pct(sorted_vals, p):
    return sorted_vals[min(len(sorted_vals) - 1, int(p * len(sorted_vals)))]


async def main() -> int:
    ctx = _ctx(NFIELDS)
    print(f"\nbench_plan_context  base={BASE}  runs={RUNS}  fields={NFIELDS}\n")
    times: list[float] = []
    accepted = 0
    reject_reasons: list[str] = []
    for i in range(RUNS):
        t0 = time.perf_counter()
        try:
            plan = await plan_from_context(ctx, base_url=BASE)
            ms = (time.perf_counter() - t0) * 1000
            times.append(ms)
            accepted += 1
            print(f"  run {i + 1:>2}:  {ms:>7.0f} ms   accepted ({len(plan.actions)} action(s))")
        except ContextPlanRejected as exc:
            ms = (time.perf_counter() - t0) * 1000
            times.append(ms)
            reject_reasons.append(str(exc)[:80])
            print(f"  run {i + 1:>2}:  {ms:>7.0f} ms   REJECTED — {str(exc)[:80]}")
        except Exception as exc:  # noqa: BLE001
            print(f"  run {i + 1:>2}:    ERROR  {exc}")

    if not times:
        print("\n  no calls completed\n")
        return 1

    s = sorted(times)
    print(f"\n  INFERENCE latency (ms), n={len(times)}:")
    print(f"    min {s[0]:.0f}   median {statistics.median(s):.0f}   p90 {_pct(s, 0.9):.0f}   max {s[-1]:.0f}")
    print(f"    WORST CASE for demo staging: {s[-1]:.0f} ms")
    print(f"  plan acceptance: {accepted}/{len(times)}  (a rejected plan = fail closed, 0 fields filled)")
    for r in sorted(set(reject_reasons)):
        print(f"    reject x{reject_reasons.count(r)}: {r}")
    print(f"\n  full browser scan->fill cycle ~= inference + ~2000 ms (capture + vision + DOM writes)\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))

"""Schema A -> planner -> Schema B for POST /plan-context.

Deterministic-mode tests run anywhere. The vlm-mode tests monkeypatch plan_with_vlm so no
model process is needed; they assert the PARSE + VALIDATE + ref-cross-check gate, which is
what protects the fill path from a real model's real malformed output.
"""
import pytest
from fastapi.testclient import TestClient

from server import context_planner
from server.context_planner import (
    ContextPlanRejected, deterministic_plan_from_context, plan_from_context,
)
from server.contract import assert_sanitized_context

UUID_A = "11111111-1111-4111-8111-111111111111"
REF1 = "22222222-2222-4222-8222-222222222222"
REF2 = "33333333-3333-4333-8333-333333333333"


def _ctx(**over):
    base = {
        "schema_version": "1.2.1",
        "page_id": UUID_A,
        "origin_class": "same_origin_form",
        "fields": [
            {
                "ref": REF1, "kind": "email", "sensitivity": "HIGH", "has_local_value": True,
                "confidence": 0.9, "resolution_source": "attributes", "necessity": "high",
                "necessity_score": 0.9, "disclosure_policy": "abstract", "unscored": False,
            },
            {
                "ref": REF2, "kind": "full_name", "sensitivity": "HIGH", "has_local_value": True,
                "confidence": 0.9, "resolution_source": "attributes", "necessity": "high",
                "necessity_score": 0.9, "disclosure_policy": "abstract", "unscored": False,
            },
        ],
        "constraints": ["fill"],
    }
    base.update(over)
    return assert_sanitized_context(base)


# --- deterministic mode ------------------------------------------------------------------

def test_deterministic_plan_fills_every_kept_field_with_a_value():
    plan = deterministic_plan_from_context(_ctx())
    assert plan.schema_version == "1.2.1"
    assert {a.ref for a in plan.actions} == {REF1, REF2}
    assert all(a.type == "fill" for a in plan.actions)
    assert all(a.value_ref and a.value_ref[0].isupper() for a in plan.actions)  # opaque handle
    assert all("@" not in (a.value_ref or "") for a in plan.actions)            # never a literal


def test_deterministic_skips_a_field_with_no_local_value():
    ctx = _ctx(fields=[{
        "ref": REF1, "kind": "email", "sensitivity": "HIGH", "has_local_value": False,
        "confidence": 0.9, "resolution_source": "attributes", "necessity": "high",
        "necessity_score": 0.9, "disclosure_policy": "abstract", "unscored": False,
    }])
    assert deterministic_plan_from_context(ctx).actions == []


# --- vlm mode: the parse + validate + ref cross-check gate --------------------------------

async def _fake_vlm(monkeypatch, raw: str):
    async def _fn(*_a, **_k):
        return raw
    monkeypatch.setattr(context_planner, "plan_with_vlm", _fn)


@pytest.mark.anyio
async def test_vlm_valid_plan_passes(monkeypatch):
    await _fake_vlm(monkeypatch,
        '{"schema_version":"1.2.1","actions":[{"type":"fill","ref":"' + REF1 +
        '","value_ref":"EMAIL_1","rationale":"email field has a stored value"}]}')
    plan = await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")
    assert [a.ref for a in plan.actions] == [REF1]
    assert plan.actions[0].value_ref == "EMAIL_1"


@pytest.mark.anyio
async def test_vlm_missing_rationale_is_tolerated(monkeypatch):
    # `rationale` is display/audit only. A small local model routinely omits it while getting
    # type/ref/value_ref right -- the adapter fills it in rather than failing the whole plan.
    await _fake_vlm(monkeypatch,
        '{"schema_version":"1.2.1","actions":[{"type":"fill","ref":"' + REF1 +
        '","value_ref":"EMAIL_1"}]}')
    plan = await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")
    assert [a.ref for a in plan.actions] == [REF1]
    assert plan.actions[0].rationale == ""


@pytest.mark.anyio
async def test_vlm_strips_markdown_fences(monkeypatch):
    await _fake_vlm(monkeypatch,
        '```json\n{"schema_version":"1.2.1","actions":[]}\n```')
    plan = await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")
    assert plan.actions == []


@pytest.mark.anyio
async def test_vlm_non_json_is_rejected(monkeypatch):
    await _fake_vlm(monkeypatch, "Sure! I'll fill the email field for you.")
    with pytest.raises(ContextPlanRejected):
        await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")


@pytest.mark.anyio
async def test_vlm_literal_value_in_value_ref_is_rejected(monkeypatch):
    await _fake_vlm(monkeypatch,
        '{"schema_version":"1.2.1","actions":[{"type":"fill","ref":"' + REF1 +
        '","value_ref":"ada.lovelace@example.com","rationale":"x"}]}')
    with pytest.raises(ContextPlanRejected):
        await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")


@pytest.mark.anyio
async def test_vlm_unknown_action_type_is_rejected(monkeypatch):
    await _fake_vlm(monkeypatch,
        '{"schema_version":"1.2.1","actions":[{"type":"navigate","ref":"' + REF1 +
        '","value_ref":null,"rationale":"x"}]}')
    with pytest.raises(ContextPlanRejected):
        await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")


@pytest.mark.anyio
async def test_vlm_hallucinated_ref_not_in_context_is_rejected(monkeypatch):
    ghost = "44444444-4444-4444-8444-444444444444"
    await _fake_vlm(monkeypatch,
        '{"schema_version":"1.2.1","actions":[{"type":"fill","ref":"' + ghost +
        '","value_ref":"EMAIL_1","rationale":"x"}]}')
    with pytest.raises(ContextPlanRejected, match="not in the sanitized context"):
        await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")


@pytest.mark.anyio
async def test_vlm_wrong_schema_version_is_rejected(monkeypatch):
    await _fake_vlm(monkeypatch, '{"schema_version":"9.9.9","actions":[]}')
    with pytest.raises(ContextPlanRejected):
        await plan_from_context(_ctx(), base_url="http://127.0.0.1:1")


# --- the route itself (deterministic mode, no model needed) ------------------------------

def test_route_deterministic_returns_a_schema_b_plan():
    from server.main import app
    c = TestClient(app)
    body = _ctx().model_dump()
    r = c.post("/plan-context", json=body)
    assert r.status_code == 200
    plan = r.json()
    assert plan["schema_version"] == "1.2.1"
    assert {a["ref"] for a in plan["actions"]} == {REF1, REF2}


def test_route_rejects_a_non_context_body():
    from server.main import app
    c = TestClient(app)
    r = c.post("/plan-context", json={"not": "a context"})
    assert r.status_code == 422


def test_route_ignores_a_redacted_screenshot_field_without_choking():
    from server.main import app
    c = TestClient(app)
    body = _ctx().model_dump()
    body["redacted_screenshot"] = "data:image/png;base64,AAAA"
    r = c.post("/plan-context", json=body)
    assert r.status_code == 200


def test_route_accepts_a_benign_instruction(monkeypatch):
    # deterministic mode ignores the instruction, but it must not be rejected.
    from server.main import app
    c = TestClient(app)
    body = _ctx().model_dump()
    body["instruction"] = "fill my shipping address"
    r = c.post("/plan-context", json=body)
    assert r.status_code == 200
    assert {a["ref"] for a in r.json()["actions"]} == {REF1, REF2}


@pytest.mark.anyio
async def test_instruction_with_a_value_is_dropped_before_the_model_sees_it(monkeypatch):
    # If the user types a real value into chat, the /plan-context PII gate strips the whole
    # instruction -- it never becomes a text path to the model.
    from server import main as main_mod

    seen: dict = {}

    async def _spy(ctx, *, planner_mode, base_url, instruction=None, redacted_image_data_url=None):
        seen["instruction"] = instruction
        from server.context_planner import deterministic_plan_from_context
        return deterministic_plan_from_context(ctx)

    monkeypatch.setattr(main_mod, "route_planner", _spy)
    monkeypatch.setattr(main_mod, "PLANNER_MODE", "vlm")
    from fastapi.testclient import TestClient
    c = TestClient(main_mod.app)

    for bad in [
        "my aadhaar is 2341 5678 9012",
        "use email jane.doe@example.com",
        "card 4111 1111 1111 1111",
        "call me on +91 98765 43210",
    ]:
        body = _ctx().model_dump()
        body["instruction"] = bad
        r = c.post("/plan-context", json=body)
        assert r.status_code == 200
        assert seen["instruction"] is None, f"{bad!r} leaked to the model"

    # a clean directive DOES pass through
    body = _ctx().model_dump()
    body["instruction"] = "fill only the email field"
    c.post("/plan-context", json=body)
    assert seen["instruction"] == "fill only the email field"


@pytest.mark.anyio
async def test_route_planner_is_the_single_seam(monkeypatch):
    # Every /plan-context request goes through route_planner -- the planner-agnostic seam.
    from server import main as main_mod
    called = {"n": 0}

    async def _spy(ctx, **_k):
        called["n"] += 1
        from server.context_planner import deterministic_plan_from_context
        return deterministic_plan_from_context(ctx)

    monkeypatch.setattr(main_mod, "route_planner", _spy)
    from fastapi.testclient import TestClient
    c = TestClient(main_mod.app)
    c.post("/plan-context", json=_ctx().model_dump())
    assert called["n"] == 1

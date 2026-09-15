"""Contract validators reject non-conforming payloads loudly (server/contract.py)."""
import copy

import pytest

from server.contract import (
    ActionPlan,
    ContractViolation,
    SanitizedContext,
    assert_action_plan,
    assert_sanitized_context,
)

UUID_A = "11111111-1111-4111-8111-111111111111"
UUID_B = "22222222-2222-4222-8222-222222222222"


def good_context() -> dict:
    return {
        "schema_version": "1.2.1",
        "page_id": UUID_A,
        "origin_class": "cross_origin_form",
        "fields": [
            {
                "ref": UUID_B,
                "kind": "email",
                "sensitivity": "LOW",
                "has_local_value": True,
                "confidence": 0.9,
                "resolution_source": "accessible_name",
                "necessity": "high",
                "necessity_score": 0.9,
                "disclosure_policy": "keep",
                "unscored": False,
            }
        ],
        "constraints": ["fill", "focus"],
    }


def good_plan() -> dict:
    return {
        "schema_version": "1.2.1",
        "actions": [
            {
                "type": "fill",
                "ref": UUID_B,
                "value_ref": "EMAIL_1",
            "rationale": "email field is empty and a value is held locally", "url": None,
            }
        ],
    }


def test_accepts_conforming_context():
    parsed = assert_sanitized_context(good_context())
    assert isinstance(parsed, SanitizedContext)
    assert parsed.fields[0].kind == "email"


def test_accepts_conforming_plan():
    parsed = assert_action_plan(good_plan())
    assert isinstance(parsed, ActionPlan)


@pytest.mark.parametrize(
    "extra",
    [
        {"url": "https://bank.example/login"},
        {"origin": "https://bank.example"},
        {"text": "Welcome to your account"},
        {"screenshot": "data:image/png;base64,AAAA"},
        {"selector": "#shipping-address"},
        {"label": "Aadhaar Number"},
        {"placeholder": "name@mail.com"},
        {"value": "Ada Lovelace"},
    ],
)
def test_rejects_forbidden_extra_key(extra):
    with pytest.raises(ContractViolation):
        assert_sanitized_context({**good_context(), **extra})


def test_rejects_forbidden_key_nested_in_field():
    ctx = good_context()
    ctx["fields"][0]["label"] = "Email"
    with pytest.raises(ContractViolation):
        assert_sanitized_context(ctx)


def test_rejects_missing_schema_version():
    ctx = good_context()
    del ctx["schema_version"]
    with pytest.raises(ContractViolation):
        assert_sanitized_context(ctx)


def test_rejects_wrong_schema_version():
    with pytest.raises(ContractViolation):
        assert_sanitized_context({**good_context(), "schema_version": "2.0.0"})


def test_rejects_out_of_vocab_kind():
    ctx = good_context()
    ctx["fields"][0]["kind"] = "aadhaar_number"
    with pytest.raises(ContractViolation):
        assert_sanitized_context(ctx)


def test_rejects_non_opaque_page_id():
    with pytest.raises(ContractViolation):
        assert_sanitized_context({**good_context(), "page_id": "https://bank.example"})


def test_rejects_confidence_out_of_range():
    ctx = good_context()
    ctx["fields"][0]["confidence"] = 1.5
    with pytest.raises(ContractViolation):
        assert_sanitized_context(ctx)


def test_does_not_mutate_input():
    ctx = good_context()
    snapshot = copy.deepcopy(ctx)
    assert_sanitized_context(ctx)
    assert ctx == snapshot


def test_plan_rejects_literal_value_property():
    plan = good_plan()
    plan["actions"][0]["value"] = "221B Baker Street"
    with pytest.raises(ContractViolation):
        assert_action_plan(plan)


def test_plan_rejects_literal_email_in_value_ref():
    plan = good_plan()
    plan["actions"][0]["value_ref"] = "ada@example.com"
    with pytest.raises(ContractViolation):
        assert_action_plan(plan)


def test_plan_rejects_literal_number_run_in_value_ref():
    plan = good_plan()
    plan["actions"][0]["value_ref"] = "9876543210"
    with pytest.raises(ContractViolation):
        assert_action_plan(plan)


def test_plan_accepts_null_value_ref_for_submit():
    plan = {
        "schema_version": "1.2.1",
        "actions": [
            {"type": "submit", "ref": UUID_B, "value_ref": None, "rationale": "all fields filled", "url": None}
        ],
    }
    assert_action_plan(plan)


def test_plan_rejects_unknown_action_type():
    plan = good_plan()
    plan["actions"][0]["type"] = "navigate"
    with pytest.raises(ContractViolation):
        assert_action_plan(plan)

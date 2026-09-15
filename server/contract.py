"""Planner contract -- Python side.

Pydantic models mirror contract/*.schema.json. ``extra='forbid'`` + ``strict=True`` mean an
unknown key, a wrong type, or a bad enum raises ``ValidationError`` rather than being coerced
or dropped. The two ``assert_*`` helpers wrap that into a single loud failure and add the
"no literal value" guard for ActionPlan. Nothing here ever repairs a payload.

See contract/README.md for the negative assertions this enforces.
"""
from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

CONTRACT_VERSION = "1.2.1"

_UUID = r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
_VALUE_REF = r"^[A-Z][A-Z0-9_]*_[0-9]+$"

OriginClass = Literal["same_origin_form", "cross_origin_form", "unknown"]
FieldKind = Literal[
    "given_name", "family_name", "full_name", "email", "phone",
    "street_address", "address_line2", "city", "region", "postal_code",
    "country", "organization", "coordinate", "org_defined", "otp", "password", "username", "unknown",
]
Sensitivity = Literal["NONE", "LOW", "HIGH", "CRITICAL"]
ResolutionSource = Literal[
    "autocomplete", "attributes", "accessible_name", "visual", "semantic", "unresolved"
]
ActionType = Literal["fill", "focus", "select", "submit", "none"]
PlanActionType = Literal["fill", "focus", "select", "submit", "click", "navigate", "none"]
Necessity = Literal["high", "low"]
# KEEP or ABSTRACT for a present element. REMOVE is not a value -- a removed element is absent.
DisclosurePolicy = Literal["keep", "abstract"]


class SanitizedField(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ref: str = Field(pattern=_UUID)
    kind: FieldKind
    sensitivity: Sensitivity
    has_local_value: bool
    confidence: float = Field(ge=0.0, le=1.0)
    resolution_source: ResolutionSource
    necessity: Necessity
    necessity_score: float = Field(ge=0.0, le=1.0)
    disclosure_policy: DisclosurePolicy
    # True when `sensitivity` HIGH is only the fail-safe floor, not an evidence-backed
    # verdict -- carried through so a planner does not over-trust it.
    unscored: bool


class SanitizedContext(BaseModel):
    """SCHEMA A -- local -> planner."""

    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["1.2.1"]
    page_id: str = Field(pattern=_UUID)
    origin_class: OriginClass
    fields: list[SanitizedField] = Field(max_length=80)
    constraints: list[ActionType] = Field(max_length=8)


class PlannedAction(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    type: PlanActionType
    ref: str = Field(pattern=rf"^(?:{_UUID[1:-1]}|\*)$")
    value_ref: str | None
    rationale: str = Field(max_length=200)
    url: str | None


class ActionPlan(BaseModel):
    """SCHEMA B -- planner -> local."""

    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: Literal["1.2.1"]
    actions: list[PlannedAction] = Field(max_length=80)


class ContractViolation(Exception):
    """A payload did not conform to the planner contract. Loud, not coerced."""


_LOOKS_LIKE_VALUE = re.compile(r"@|\d{6,}|\s")


def assert_sanitized_context(data: object) -> SanitizedContext:
    """Return the parsed SanitizedContext or raise ContractViolation. Never coerces."""
    try:
        return SanitizedContext.model_validate(data)
    except ValidationError as exc:
        raise ContractViolation(f"SanitizedContext: {exc.errors()[0]}") from exc


def assert_action_plan(data: object) -> ActionPlan:
    """Return the parsed ActionPlan or raise ContractViolation. Rejects any literal value."""
    try:
        plan = ActionPlan.model_validate(data)
    except ValidationError as exc:
        raise ContractViolation(f"ActionPlan: {exc.errors()[0]}") from exc
    for action in plan.actions:
        if action.type == "navigate":
            if action.ref != "*" or not action.url:
                raise ContractViolation("ActionPlan: navigate requires ref '*' and a URL")
        elif action.ref == "*" or action.url is not None:
            raise ContractViolation(f"ActionPlan: {action.type} requires an issued ref and url null")
        if action.value_ref is not None and not re.match(_VALUE_REF, action.value_ref):
            raise ContractViolation(f"ActionPlan: value_ref is not an opaque handle ({action.type})")
        if action.value_ref is not None and _LOOKS_LIKE_VALUE.search(action.value_ref):
            raise ContractViolation(f"ActionPlan: action carries a literal value in value_ref ({action.type})")
    return plan

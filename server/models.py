from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Id = Annotated[str, Field(pattern=r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')]

# --- Sanitized scene (protocol 2) -----------------------------------------------------------
# A bounded, enum-only description of the browser task. Carries NO private value, page text,
# label, URL/origin, OCR string, or pixels -- see docs/superpowers/specs/2026-09-09-sanitized-
# qwen-scene-design.md. Every model is extra='forbid' + strict so an unknown key or off-enum
# value is a hard reject before Qwen.


class SceneControl(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    target: Id
    fieldKind: Literal['shipping-address']
    state: Literal['empty', 'filled']


class SceneCapability(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    valueRef: Literal['ADDRESS_1']
    kind: Literal['address']
    available: bool


class SceneLocalVision(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    status: Literal['passed']
    textPresence: Literal['detected', 'not-detected']
    preview: Literal['local-only-best-effort']
    # Fixed protocol assertions, not client feature flags: they make the privacy property
    # visible to Qwen and checkable at both boundaries.
    pixelsShared: Literal[False]
    ocrTextShared: Literal[False]

    @field_validator('pixelsShared', 'ocrTextShared', mode='before')
    @classmethod
    def false_boolean_only(cls, value):
        if value is not False:
            raise ValueError('sharing assertions must be false booleans')
        return value


class Scene(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    pageKind: Literal['checkout', 'form', 'unknown']
    goal: Literal['fill-shipping-address']
    controls: Annotated[list[SceneControl], Field(min_length=1, max_length=1)]
    privateCapabilities: Annotated[list[SceneCapability], Field(min_length=1, max_length=1)]
    localVision: SceneLocalVision
    allowedActions: Annotated[list[Literal['fill']], Field(min_length=1, max_length=1)]


class PlannerRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[2]
    taskId: Id
    observationId: Id
    target: Id
    fieldKind: Literal['shipping-address']
    valueRef: Literal['ADDRESS_1']
    scene: Scene

    @model_validator(mode='after')
    def scene_matches_protocol(self):
        if self.scene is not None:
            # Cross-checks: the scene may only describe the ONE authorised binding, never a
            # different target/value than the request already commits to.
            c = self.scene.controls[0]
            cap = self.scene.privateCapabilities[0]
            if c.target != self.target or c.fieldKind != self.fieldKind:
                raise ValueError('scene control does not match the request binding')
            if cap.valueRef != self.valueRef:
                raise ValueError('scene capability does not match the request valueRef')
            if c.state != 'empty' or cap.available is not True:
                raise ValueError('fill requires an empty field and available capability')
        return self


class FillAction(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    action: Literal['fill']
    actionId: Id
    taskId: Id
    observationId: Id
    target: Id
    valueRef: Literal['ADDRESS_1']


# --- Phase 1 page-scan summary (protocol 1) ------------------------------------------------
# The merged extension's "Scan page" flow perceives the page ON DEVICE and sends the server
# only this: bounded, non-negative COUNTS and two pixel totals. No page text, element name,
# URL/origin, OCR string, label, or pixels -- same privacy posture as the protocol-2 scene.
# extra='forbid' + strict so an unknown key or a smuggled string is a hard 422 before any
# handler runs. The server never logs or echoes the body.

_COUNT = Annotated[int, Field(ge=0, le=1_000_000)]


class PageScanSummary(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    elements: _COUNT
    opaqueRegions: _COUNT
    sensitiveHigh: _COUNT
    sensitiveLow: _COUNT
    textRuns: _COUNT
    crossOriginFrames: _COUNT
    opaquePixels: Annotated[int, Field(ge=0, le=2_000_000_000)]
    viewportPixels: Annotated[int, Field(ge=1, le=2_000_000_000)]

    @model_validator(mode='after')
    def pixels_plausible(self):
        # Opaque regions can overlap and be sub-pixel-scaled, so allow generous headroom;
        # a value far beyond the viewport means a malformed client, not a real page.
        if self.opaquePixels > self.viewportPixels * 64:
            raise ValueError('opaquePixels implausible for viewport')
        return self


class ScanVerdict(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[1]
    pixelBudgetPct: float
    withinBudget: bool
    pixelPassRegions: int
    sensitiveFields: int
    note: Literal[
        'within pixel budget',
        'pixel budget exceeded: opaque-region filter likely too loose',
    ]


# --- Protocol 3: multi-field private autofill ---------------------------------------------
# Generalises the single shipping-address slice to a real form. The server still receives NO
# page text, label, URL/origin, value, OCR string, or pixels -- only a list of opaque field
# targets, each tagged with an HTML-autocomplete field kind, and a list of which value kinds
# the user has made available locally (as opaque refs). The planner pairs them; the extension
# holds and fills the real values. Every model is extra='forbid' + strict.

FieldKind = Literal[
    'given-name', 'family-name', 'name', 'email', 'tel',
    'address-line1', 'address-line2', 'address-level2', 'address-level1',
    'postal-code', 'country-name', 'organization',
]
ValueRef = Literal[
    'GIVEN_NAME_1', 'FAMILY_NAME_1', 'NAME_1', 'EMAIL_1', 'TEL_1',
    'ADDRESS_LINE1_1', 'ADDRESS_LINE2_1', 'ADDRESS_LEVEL2_1', 'ADDRESS_LEVEL1_1',
    'POSTAL_CODE_1', 'COUNTRY_NAME_1', 'ORGANIZATION_1',
]
# The one opaque ref that stands for each field kind's local value. Kept as an explicit map so
# a kind can never be paired with an unrelated ref.
REF_FOR_KIND: dict[str, str] = {
    'given-name': 'GIVEN_NAME_1', 'family-name': 'FAMILY_NAME_1', 'name': 'NAME_1',
    'email': 'EMAIL_1', 'tel': 'TEL_1',
    'address-line1': 'ADDRESS_LINE1_1', 'address-line2': 'ADDRESS_LINE2_1',
    'address-level2': 'ADDRESS_LEVEL2_1', 'address-level1': 'ADDRESS_LEVEL1_1',
    'postal-code': 'POSTAL_CODE_1', 'country-name': 'COUNTRY_NAME_1',
    'organization': 'ORGANIZATION_1',
}


class AutofillControl(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    target: Id
    fieldKind: FieldKind
    state: Literal['empty', 'filled']


class AutofillCapability(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    valueRef: ValueRef
    kind: FieldKind
    available: Literal[True]

    @model_validator(mode='after')
    def ref_matches_kind(self):
        if REF_FOR_KIND[self.kind] != self.valueRef:
            raise ValueError('valueRef does not match kind')
        return self


class AutofillScene(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    pageKind: Literal['checkout', 'signup', 'form', 'unknown']
    goal: Literal['fill-personal-fields']
    controls: Annotated[list[AutofillControl], Field(min_length=1, max_length=40)]
    privateCapabilities: Annotated[list[AutofillCapability], Field(min_length=1, max_length=12)]
    localVision: SceneLocalVision
    allowedActions: Annotated[list[Literal['fill']], Field(min_length=1, max_length=1)]

    @model_validator(mode='after')
    def internally_consistent(self):
        targets = [c.target for c in self.controls]
        if len(set(targets)) != len(targets):
            raise ValueError('duplicate control target')
        kinds = [c.kind for c in self.privateCapabilities]
        if len(set(kinds)) != len(kinds):
            raise ValueError('duplicate capability kind')
        return self


class AutofillRequest(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[3]
    taskId: Id
    observationId: Id
    scene: AutofillScene


class PlanFillAction(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    action: Literal['fill']
    actionId: Id
    target: Id
    valueRef: ValueRef


class AutofillPlan(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    protocol: Literal[3]
    planId: Id
    taskId: Id
    observationId: Id
    actions: Annotated[list[PlanFillAction], Field(min_length=0, max_length=40)]

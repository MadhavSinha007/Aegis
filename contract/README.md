# Planner contract

Two versioned JSON Schemas define the entire interface between the device-local
privacy pipeline and any planner. They are **planner-agnostic** — the local Qwen
VLM today, Claude or another MCP agent later, with no changes here.

| | file | direction |
|---|---|---|
| **Schema A** `SanitizedContext` | [`sanitized-context.schema.json`](sanitized-context.schema.json) | local → planner |
| **Schema B** `ActionPlan` | [`action-plan.schema.json`](action-plan.schema.json) | planner → local |

Generated artifacts, kept in sync by `scripts/generate-contract.mjs` (runs on
`pretypecheck`):

- `extension/generated/contract-validators.js` — Ajv standalone validators
- `extension/contract.ts` — TS types + `assertSanitizedContext()` / `assertActionPlan()`
- `server/contract.py` — Pydantic models + `assert_sanitized_context()` / `assert_action_plan()`

Both validation functions **reject non-conforming payloads loudly** (raise /
throw). Neither ever coerces, trims, drops unknown keys, or "fixes" a payload.

## Schema A — negative assertions

`SanitizedContext` is what the planner receives. It **must not** contain, in any
field, nested or encoded:

1. Raw page text, DOM dumps, text runs, or OCR strings.
2. Pixels, screenshots, image bytes, or `data:` URIs.
3. Actual field values, the user's stored values, or any private-capability value.
4. URLs, origins, hostnames, or the real domain. Only `origin_class`
   (`same_origin_form` | `cross_origin_form` | `unknown`).
5. Element selectors, XPaths, CSS paths, DOM `id`s, `name` attributes, or frame refs.
6. Label strings, placeholder strings, `aria-label` / `title` text, or any
   human-readable field caption.
7. `page_id` is an opaque per-scan UUID. It is **not** derived from a URL and does
   not encode one. A new one is minted per scan.
8. `ref` handles are opaque and valid **only** within the scan that issued them.

`additionalProperties: false` at every level makes any extra key a validation
failure, so a violation cannot ride along silently. The generator also runs a
string-content scan (`scripts/check-contract-negatives.mjs`) over a sample
payload in CI to catch a value that is structurally valid but semantically a leak
(e.g. a `rationale` that embeds an address).

## Schema B — hard rules

`ActionPlan` is what a planner may return.

1. **No literal values.** `value_ref` is an opaque handle
   (`^[A-Z][A-Z0-9_]*_[0-9]+$`) or `null`. A `value` property is rejected by
   `additionalProperties: false`; `assert_action_plan()` additionally rejects a
   `value_ref` that parses as a real-looking email / phone / long digit run.
2. `ref` must be one issued in the matching `SanitizedContext`. The schema
   enforces shape; the local side enforces membership.
3. `rationale` is display-and-audit only. Never parsed, never executed, never used
   to widen `constraints`.

## Versioning

`schema_version` is `"1.0.0"` and is a `const` in both schemas — a payload
carrying any other version fails validation. Bump it (and the `const`) on any
breaking change; add a migration note here.

# Real-site Qwen implementation plan

> **For agentic workers:** Use executing-plans to implement the assigned tasks. Parent owns backend/schema/docs; extension worker owns extension/tests. Preserve shared edits.

**Goal:** Let a user fill one supported real-site shipping-address field using local Qwen and sanitized scene context.

**Architecture:** User-invoked activeTab observation creates a local document/element binding. The extension sends only bounded enums and opaque references through FastAPI to Qwen. The validated action resolves a popup-provided address locally and fills the bound field without submitting.

**Tech Stack:** TypeScript, MV3 extension, JSON Schema/Ajv, FastAPI/Pydantic, local llama-server, Vitest, pytest, Playwright.

**Spec:** `docs/superpowers/specs/2026-09-09-sanitized-qwen-scene-design.md`, as extended by the user's real-site and fast-planning approvals.

## Global constraints

- No private values, URLs, DOM labels/text, OCR strings, or pixels sent to backend/Qwen.
- Required protocol-2 scene; old requests reject, no production downgrade.
- Local vision reports passed and actual text presence. Optional OCR preview never delays planning or claims completed masking.
- Only one unambiguous visible writable empty shipping street-address control; no submission.
- User supplies real-site address in ephemeral popup memory. Synthetic address is restricted to the exact local fixture.
- Same document, element, origin, version, and expiry checked before execution; single-use capability.

## Task 1: Required scene and backend prompt

Files: `shared/protocol.schema.json`, `server/models.py`, `server/vlm_planner.py`, `server/test_scene.py`, existing server request fixtures.

- [x] Add invalid-scene tests that prove no model invocation, and a transport test parsing the actual prompt's scene JSON.
- [x] Run `.venv/Scripts/python.exe -m pytest server/test_scene.py -q`; observe old scene-less acceptance and prompt mismatch failures.
- [x] Require scene/protocol 2, reject filled/unavailable action state, validate references, forbid unknown keys and boolean coercion.
- [x] Serialize the complete validated scene into the model prompt; preserve existing resolver and bound FillAction.
- [x] Re-run focused tests; update old server examples to valid scenes.

## Task 2: Active-page detection and local value

Files: `extension/content.ts`, `extension/background.ts`, `extension/protocol.ts`, popup HTML/TS/CSS, extension unit tests.

- [ ] Detect one eligible shipping-address input/textarea from explicit semantics; ambiguous or unsupported controls reject.
- [ ] Bind active HTTP(S) document locally; never include location in outbound payload.
- [ ] Require popup-supplied address for real sites; clear it after task capture and disclose that the target website can read filled data.
- [ ] Build scene from fixed fields and actual detector result; crosscheck target/value refs before fetch.
- [ ] Preserve existing viewport, mutation, element identity, expiry, and one-use checks.
- [ ] Display actual outbound scene and fixed explanation conditioned on real planner mode; keep preview independent.
- [ ] Run `npm.cmd run typecheck` and `npm.cmd test`.

## Task 3: Integrated proof and release

Files: `tests/e2e/privacy.spec.ts`, new real-site e2e, README.

- [ ] Test a second HTTPS origin with realistic markup and an explicit synthetic popup address.
- [ ] Test ambiguity, hidden/readonly controls, missing address, and stale navigation/mutation fail closed.
- [ ] Inspect actual extension-to-backend payload for scene and absence of private strings/images/URL.
- [ ] Run isolated default e2e and live Qwen e2e; keep assertions on returned binding and final field value.
- [ ] Run full server tests; backend transport test covers scene actually sent to model.
- [ ] Document supported forms and iframe/shadow limitations; rebuild current dist and restart owned backend after verification.
- [ ] Commit reviewed changes and report live state, test evidence, and manual Chrome reload requirement.

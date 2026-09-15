# Automated Organization Privacy Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:test-driven-development for each task and superpowers:verification-before-completion before reporting completion.

**Goal:** Route chat instructions automatically through one extension-owned privacy pipeline, apply administrator-defined sensitivity policy locally, generalize opaque value references to coordinates, exclude images by default, and report precise outcomes with a no-leak audit trace.

**Architecture:** A small extension-native `org-policy` module owns validated policy storage and deterministic matchers. The side panel and standalone bridge classify intent locally; inspect and act requests enter the existing autofill scan → Schema A → Qwen → validator → vault resolver path, while plain conversation remains page-free. Coordinate becomes a first-class contract and vault kind. Images never enter Schema A and appear only as local exclusion counts in the audit.

**Tech Stack:** Chrome Manifest V3, TypeScript, FastAPI/Pydantic, Ajv-generated schemas, Vitest, Pytest, Playwright.

---

### Task 1: Organization policy and extension settings

**Files:** create `extension/org-policy.ts`, `extension/options.html`, `extension/options.css`, `extension/options.ts`, `tests/org-policy.test.ts`; modify `extension/manifest.json`, `scripts/build-privacy-agent.mjs`.

1. Write failing tests for strict policy validation, safe regex compilation, coordinate defaults, content-type image rules, and storage round trips.
2. Implement the bounded policy model and local matcher with fail-closed invalid-rule handling.
3. Build an options page for category name, tier, matcher type, and matcher expression.
4. Add the options entry point and copied assets to the extension build.

### Task 2: Coordinate and image policy integration

**Files:** modify `extension/field-signals.ts`, `extension/autofill-discover.ts`, `extension/autofill-protocol.ts`, `extension/autofill-content.ts`, `extension/field-fingerprint.ts`, `extension/autofill-run.ts`; add tests in corresponding suites.

1. Add decimal-degree and DMS recognition tests, including prices, phone numbers, and dates as negative cases.
2. Add `coordinate` as HIGH and `org-defined` as a locally classified generic kind.
3. Load the organization policy once per run and pass it into the isolated content script.
4. Count non-chrome images as removed and carry only the exclusion count/reason into local audit output.

### Task 3: Generic opaque reference contract

**Files:** modify contract schemas, `extension/contract.ts`, `server/contract.py`, `server/context_planner.py`, `extension/schema-a-from-autofill.ts`, `extension/autofill-vault.ts`, `extension/local-validator.ts`, and generated validators.

1. Write a coordinate no-plaintext test spanning Schema A, Schema B, validator I/O, vault resolution, and audit serialization.
2. Extend the enum contracts with `coordinate` and `org_defined`; keep refs opaque and literal-value guards unchanged.
3. Add coordinate and generic org handles while preserving one-use local resolution.
4. Regenerate validators and confirm malformed/literal plans still fail closed.

### Task 4: Automatic chat intent routing

**Files:** create `extension/chat-intent.ts`; modify `extension/sidepanel.ts`, `web/app.js`, `extension/background.ts`, `extension/autofill-run.ts`; add unit and E2E tests.

1. Test deterministic classification into conversation, inspect, act, and navigation.
2. Route every side-panel and connected standalone turn from classification, without requiring checkboxes.
3. Run inspect requests through local observation and policy evaluation without any planner call or DOM write.
4. Run act requests through the existing sanitized Schema A/B and validator path.

### Task 5: Exact feedback and audit trace

**Files:** modify `extension/autofill-run.ts`, `extension/sidepanel.ts`, `web/app.js`; create `fixtures/org-policy/full-loop.html`, tests, and `fixtures/org-policy/results/full-loop-trace.json`.

1. Test three distinct outcomes: no controls, controls with missing saved kinds, and a genuine scan failure.
2. Remove generic wrapper text for these known outcomes.
3. Build a mixed PII/coordinate/image fixture and capture the bounded structured trace.
4. Assert sensitive literals are absent from Schema A, Schema B, validator messages, and audit trace.

### Task 6: Documentation and final verification

**Files:** create `docs/AUTOMATED-PRIVACY-PIPELINE.md`; update relevant architecture status documentation.

1. Document built behavior and the deferred image-content-classification work.
2. Run TypeScript, Vitest, Pytest, and focused Playwright suites.
3. Build `dist`, restart the local backend, and verify health.

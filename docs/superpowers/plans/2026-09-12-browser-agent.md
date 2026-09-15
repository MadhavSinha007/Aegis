# Shared Browser Agent Implementation Plan

> Execute the approved design task by task with focused regression tests.

**Goal:** Browser orders execute from either Qwen chat and share verified results.
**Architecture:** Extension tool executor and observe-plan-act loop; backend strict planner and shared-run lease; common UI protocol.
**Tech Stack:** TypeScript Chrome MV3, JavaScript web UI, Python FastAPI, local Qwen.
**Spec:** docs/superpowers/specs/2026-09-12-browser-agent-design.md

- [ ] Backend: server/browser_planner.py, server/chat.py; strict tool schema, local planner, exclusive start/plan/finish/cancel endpoints, shared history; Python regression tests.
- [ ] Browser tools: extension/browser-tools.ts, tests/browser-tools.test.ts; bounded observations, safe navigation, pinned element refs, form controls, tab operations, confirmation requirements.
- [ ] Orchestrator: extension/browser-agent.ts, background.ts; one run, step limits, confirmed actions, cancellation, history commit, progress messages.
- [ ] Interfaces: web/app.js, sidepanel.ts and labels; shared agent routing, automatic extension discovery, progress/confirmation/stop handling.
- [ ] Verify: typecheck, backend tests, isolated browser tests with controlled planner plus local-Qwen smoke test; rebuild normal extension and restart owned backend.

Do not revert unrelated workspace edits. No new dependencies or unrestricted script evaluation.

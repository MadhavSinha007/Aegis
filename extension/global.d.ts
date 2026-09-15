// Substituted at build time via esbuild's `define` (scripts/build.mjs) -- a literal, dead-code
// -eliminated replacement baked into the bundle, not a runtime-configurable value. Defaults to
// 8171 for every normal build; only an isolated e2e build (BUILD_PORT env var) uses another
// port, so the shipped/demo extension always has the port fixed at build time, never at
// runtime, preserving the fixed-origin trust boundary.
declare const PRIVACY_AGENT_PORT: number;

// Artificial per-region delay (ms) added to the local preview build. Substituted at build time
// like PRIVACY_AGENT_PORT; defaults to 0 for every normal/demo/production build (the `if
// (PREVIEW_PACE_MS > 0)` guard is then dead-code-eliminated). Only the isolated e2e build sets
// it, so lifecycle-race tests (Cancel / supersede while a build is genuinely still running) are
// deterministic on fast machines. Never read at runtime.
declare const PREVIEW_PACE_MS: number;

// Device-local analyzer service port (OCR/PII/secrets), same build-time `define` discipline
// as PRIVACY_AGENT_PORT. Default 8271. Never read from any runtime source.
declare const ANALYZER_PORT: number;

// Named PRADAN destination. Production/demo builds use the real portal; isolated E2E builds
// substitute the local replica so tests remain offline and repeatable.
declare const PRADAN_URL: string;

// Dev-only: when true, planner inputs may bypass the redaction chokepoint (planner-gate.ts).
// Build-time `define`, hard-wired `false` for every normal/e2e/release build (the check in
// planner-gate is then dead-code eliminated). Only BUILD_DEV=1 + BUILD_ALLOW_UNREDACTED_PLANNER=1
// flips it, and planner-gate logs a loud banner whenever it is on.
declare const ALLOW_UNREDACTED_PLANNER: boolean;

// Client-vision migration (docs/CLIENT-VISION-MIGRATION.md), OCR capability only so far.
// Build-time `define`, hard-wired `false` for every normal/e2e/release build -- the ENTIRE
// client-ocr.ts module tree is then unreachable and esbuild dead-code-eliminates it out of
// every bundle. Only BUILD_CLIENT_OCR=1 flips it on, and even then it is a self-contained,
// isolated scaffold that nothing in the real pipeline imports yet (see client-ocr.ts's own
// header comment for the exact scope of what "flag on" currently does).
declare const CLIENT_OCR_ENABLED: boolean;

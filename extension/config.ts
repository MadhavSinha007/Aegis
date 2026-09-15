// PRIVACY_AGENT_PORT is substituted by esbuild's `define` at build time (see
// scripts/build.mjs and extension/global.d.ts) -- fixed per build, never read from any
// runtime source (URL, storage, message, env). Production builds always get 8171.
export const ORIGIN = `http://localhost:${PRIVACY_AGENT_PORT}`;
export const FIXTURE_URL = `${ORIGIN}/fixture`;
export const PLANNER_URL = `${ORIGIN}/plan`;

// The device-local analyzer (OCR/PII/secrets) runs as a SEPARATE loopback process. It is not
// the planner boundary; its output feeds redaction only. Reached best-effort -- if it is not
// running, the scan still completes.
export const ANALYZER_ORIGIN = `http://localhost:${ANALYZER_PORT}`;
export const NAMED_PRADAN_URL = PRADAN_URL;

// The standalone chat page's "Connect to extension" flow drives sidepanel.html loaded AS an
// ordinary tab (see manifest.json's externally_connectable) -- that tab must never itself become
// an automation target.
export const STANDALONE_PORT_NAME = 'privacy-standalone';

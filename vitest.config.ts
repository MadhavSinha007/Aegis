import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['tests/*.test.ts'] },
  // extension/global.d.ts's build-time esbuild `define` constants. Most tests mock
  // extension/analyzer-io.ts (and thus never execute extension/config.ts's top-level code that
  // reads these), but a test exercising analyzer-io.ts's real logic (e.g.
  // analyzer-io-client-ocr.test.ts) needs them defined -- same fixed defaults
  // scripts/build-privacy-agent.mjs uses for a normal build, never read at runtime by product code.
  define: {
    PRIVACY_AGENT_PORT: '8171', ANALYZER_PORT: '8271',
    PRADAN_URL: JSON.stringify('https://pradan.issdc.gov.in/'),
    PRADAN_LOGIN_URL: JSON.stringify('https://pradan.issdc.gov.in/ch2/protected/payload.xhtml'),
    PREVIEW_PACE_MS: '0', ALLOW_UNREDACTED_PLANNER: 'false', CLIENT_OCR_ENABLED: 'false',
  },
});

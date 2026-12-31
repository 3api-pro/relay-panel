import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:17351',
    locale: 'en-US',
    ...(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {}),
  },
  webServer: [17351, 17352].map(port => ({
    command: 'node packages/orchestrator/dist/index.js',
    url: 'http://127.0.0.1:' + port + '/readyz',
    timeout: 90000,
    env: {
      PORT: String(port), RP_DB: 'pglite:memory', RP_HOST: '127.0.0.1',
      RP_MONITOR_INTERVAL_MS: '0', RP_SIGNUP_MODE: 'open', RP_DEMO: port === 17352 ? '1' : '0',
      RP_REQUIRE_EMAIL_VERIFICATION: '0',
    },
  })),
});

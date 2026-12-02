import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests of the public DEMO build (DAWA_ENV=demo, S2): `pnpm test:demo`. Like the test-build
 * suite it is not part of the default CI run (it needs its own build). Spike hooks are not needed.
 */
export default defineConfig({
  testDir: './e2e-demo',
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4176',
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { launchOptions: { executablePath: process.env['DAWA_CHROMIUM_PATH'] } }
      : {}),
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command:
      'DAWA_ENV=demo DAWA_PAGES_BUILD=1 pnpm --filter @dawa/web build && pnpm --filter @dawa/web exec vite preview --port 4176 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:4176',
    reuseExistingServer: false,
    timeout: 300_000,
  },
});

import { defineConfig, devices } from '@playwright/test';

/**
 * Browser tests of a TEST build (staging / preview, ADR-016): `pnpm test:testbuild`. A separate
 * config because the main E2E suite builds a PRODUCTION app (real-key mode, ephemeral key). It is
 * not part of the default CI run (no new heavy job): run it before changing test-mode behaviour,
 * and the reviewer can run it. Spike hooks are enabled only so the test can seed one stocked product.
 */
export default defineConfig({
  testDir: './e2e-testbuild',
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4174',
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { launchOptions: { executablePath: process.env['DAWA_CHROMIUM_PATH'] } }
      : {}),
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // DAWA_ENV=preview is what a Cloudflare preview deployment resolves to; the build trusts only
    // the built-in test licence key, so no key is passed or needed.
    command:
      'DAWA_ENV=preview DAWA_PAGES_BUILD=1 VITE_ENABLE_SPIKES=true pnpm --filter @dawa/web build && pnpm --filter @dawa/web exec vite preview --port 4174 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:4174',
    reuseExistingServer: false,
    timeout: 300_000,
  },
});

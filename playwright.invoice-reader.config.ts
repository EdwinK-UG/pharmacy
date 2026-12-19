import { defineConfig, devices } from '@playwright/test';

const config = defineConfig({
  testDir: './e2e',
  testMatch: /invoice-reader\.spec\.ts/,
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  failOnFlakyTests: !!process.env['CI'],
  reporter: process.env['CI'] ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4175',
    trace: 'on-first-retry',
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { launchOptions: { executablePath: process.env['DAWA_CHROMIUM_PATH'] } }
      : {}),
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    // Built as DAWA_ENV=staging (test mode): trusts the built-in test licence key and sends
    // cloud reads to reader-staging.dawatill.app (never the live reader).
    command:
      'pnpm --filter @dawa/licensing build && DAWA_ENV=staging pnpm --filter @dawa/invoice-reader build && pnpm --filter @dawa/invoice-reader preview --host 127.0.0.1',
    url: 'http://127.0.0.1:4175',
    reuseExistingServer: !process.env['CI'],
    timeout: 120_000,
  },
});

if (
  process.env['DAWA_E2E_PREBUILT'] === '1' &&
  config.webServer &&
  !Array.isArray(config.webServer)
) {
  config.webServer.command = 'pnpm --filter @dawa/invoice-reader preview --host 127.0.0.1';
}

export default config;

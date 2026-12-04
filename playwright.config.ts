import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 2 : 0,
  reporter: process.env['CI'] ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'on-first-retry',
    // Local/sandbox runs where the pinned Playwright's own Chromium is not installed can point at
    // another Chromium. CI leaves this unset.
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { launchOptions: { executablePath: process.env['DAWA_CHROMIUM_PATH'] } }
      : {}),
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: /phone\.spec\.ts/,
    },
    // PH1: the phone layouts. The device descriptors give the viewport, pixel ratio, touch and user
    // agent. The iPhone runs on Chromium too (CI installs only Chromium), so real Safari is checked
    // by hand.
    {
      name: 'pixel-7',
      use: { ...devices['Pixel 7'] },
      testMatch: /phone\.spec\.ts/,
    },
    {
      name: 'iphone-14',
      use: { ...devices['iPhone 14'], browserName: 'chromium', defaultBrowserType: 'chromium' },
      testMatch: /phone\.spec\.ts/,
    },
  ],
  webServer: {
    // E2E runs on the pilot brand (profile wholesale_and_retail, one stock pool, retail home
    // screen) so the retail POS and the wholesale desk are both exercised (HANDOFF §7).
    // The build trusts an EPHEMERAL licence public key (e2e/.keys, git-ignored); the tests sign
    // their licences with its secret half. No real signing key is ever involved (Q11).
    command:
      'pnpm --filter @dawa/licensing build && node scripts/e2e-licence-keys.mjs && DAWA_BRAND=titanium VITE_ENABLE_SPIKES=true VITE_LICENCE_PUBKEYS="$(cat e2e/.keys/public.hex)" pnpm --filter @dawa/web build && pnpm --filter @dawa/web preview --host 127.0.0.1',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env['CI'],
    timeout: 120_000,
  },
});

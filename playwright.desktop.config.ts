import { defineConfig } from '@playwright/test';

/**
 * The desktop smoke test (final review B, MUST 2). It drives the BUILT DawaTill app, installed from
 * the real installer on `windows-latest` (.github/workflows/desktop-windows.yml), through its
 * WebView2 window over the DevTools protocol. For a dry run without Windows it can instead drive
 * the same production web build in Chromium (`DAWA_SMOKE_URL`, see e2e-desktop/app.ts).
 *
 * Not part of `pnpm test:e2e` (that is the fast, browser-only suite): `pnpm test:desktop-smoke`.
 */
export default defineConfig({
  testDir: './e2e-desktop',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 20 * 60_000,
  expect: { timeout: 30_000 },
  reporter: process.env['CI'] ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    // fail a step in minutes, not at the 20-minute test timeout, when a control has moved
    actionTimeout: 120_000,
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { launchOptions: { executablePath: process.env['DAWA_CHROMIUM_PATH'] } }
      : {}),
  },
});

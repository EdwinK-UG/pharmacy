import { defineConfig, devices } from '@playwright/test';

/**
 * Two devices syncing through the REAL relay Worker (ADR-025 §7, ADR-026): `pnpm test:sync-worker`.
 * The Worker runs locally under `wrangler dev --local --env staging` (its Durable Objects in a local
 * SQLite, no Cloudflare account), and the web app is a TEST build (built-in test licence, as on
 * staging) pointed at it. Unlike `e2e/sync.spec.ts`, nothing on the cloud side is a stand-in:
 * authentication, pairing claims, the licence hand-over, batches and the WebSocket notices are the
 * Worker's own. Its own CI job.
 */
const WORKER_PORT = 8788;
const APP_PORT = 4175;
// A fixed ticket secret for the local Worker only (WebSocket notices); never used anywhere else.
const LOCAL_TICKET_SECRET = 'e2e0'.repeat(16);
// The Worker refuses every licence while no vendor key is configured (as on staging, where the owner
// sets LICENCE_PUBLIC_KEYS). The test licence is checked against the built-in test key; this one
// is a placeholder that signs nothing.
const PLACEHOLDER_VENDOR_KEY = '0e2e'.repeat(16);

export default defineConfig({
  testDir: './e2e-sync-worker',
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['github'], ['list']] : 'list',
  timeout: 240_000,
  use: {
    baseURL: `http://127.0.0.1:${String(APP_PORT)}`,
    trace: 'retain-on-failure',
    ...(process.env['DAWA_CHROMIUM_PATH']
      ? { launchOptions: { executablePath: process.env['DAWA_CHROMIUM_PATH'] } }
      : {}),
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: `rm -rf .wrangler-e2e && pnpm --filter @dawa/cloud-reader exec wrangler dev --env staging --local --ip 127.0.0.1 --port ${String(WORKER_PORT)} --persist-to ../../.wrangler-e2e --var SYNC_TICKET_SECRET:${LOCAL_TICKET_SECRET} --var LICENCE_PUBLIC_KEYS:${PLACEHOLDER_VENDOR_KEY}`,
      url: `http://127.0.0.1:${String(WORKER_PORT)}/v1/sync/heads`,
      // The Worker answers 401 without a licence: that is "up".
      ignoreHTTPSErrors: true,
      reuseExistingServer: process.env['DAWA_REUSE_SYNC_WORKER_SERVERS'] === '1',
      timeout: 120_000,
    },
    {
      command: `DAWA_ENV=preview DAWA_PAGES_BUILD=1 VITE_ENABLE_SPIKES=true VITE_CLOUD_READER_URL=http://127.0.0.1:${String(WORKER_PORT)} pnpm --filter @dawa/web build && pnpm --filter @dawa/web exec vite preview --port ${String(APP_PORT)} --strictPort --host 127.0.0.1`,
      url: `http://127.0.0.1:${String(APP_PORT)}`,
      reuseExistingServer: process.env['DAWA_REUSE_SYNC_WORKER_SERVERS'] === '1',
      timeout: 300_000,
    },
  ],
});

import { defineConfig } from '@playwright/test';

/**
 * Local-network sync (ADR-027): a real browser reaching the hub over WebRTC. `pnpm test:lan`.
 * The spec starts the Rust probe hub (apps/desktop/lan-hub, `probe` example; build it first with
 * `cargo build --manifest-path apps/desktop/lan-hub/Cargo.toml --example probe`) and serves the
 * probe page over https from an address the browser is told is public, as app.dawatill.app is.
 */
export default defineConfig({
  testDir: './e2e-lan',
  fullyParallel: false,
  forbidOnly: !!process.env['CI'],
  retries: 0,
  reporter: process.env['CI'] ? [['github'], ['list']] : 'list',
  timeout: 60_000,
});

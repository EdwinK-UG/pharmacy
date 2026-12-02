import { DEMO_STAMP, TEST_STAMP } from '@dawa/licensing';

/**
 * TEST BUILD helpers (ADR-016). A staging or preview build (`__DAWA_TEST_MODE__`, set by the build
 * from DAWA_ENV / the Cloudflare branch) uses a built-in test licence and stamps everything it
 * prints or exports. A production build is `false` here, so every function below is a no-op and the
 * bundler removes the branches behind them.
 */

/**
 * The stamp for a build in this mode: "TEST — NOT FOR SALE", or in the public demo
 * "DEMO, NOT A REAL RECEIPT", or null in production.
 */
export function stampForMode(testMode: boolean, demo = false): string | null {
  if (!testMode) return null;
  return demo ? DEMO_STAMP : TEST_STAMP;
}

/** The stamp every receipt, label, invoice, report and export of THIS build carries. */
export function testStamp(): string | null {
  return stampForMode(__DAWA_TEST_MODE__, __DAWA_DEMO__);
}

export function isTestBuild(): boolean {
  return __DAWA_TEST_MODE__;
}

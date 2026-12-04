import { expect, test } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * EX1 screenshots of each expiry banner tier in light and dark, on the Sell screen, written to
 * docs/screenshots/. Opt-in (they rewrite committed files):
 *   DAWA_SHOTS=1 pnpm test:e2e e2e/expiry-banner-shots.spec.ts
 */
test.skip(process.env['DAWA_SHOTS'] !== '1', 'opt-in: set DAWA_SHOTS=1');

const TIERS = ['expired', 'urgent', 'soon', 'watch'] as const;

for (const scheme of ['light', 'dark'] as const) {
  for (const tier of TIERS) {
    test(`expiry banner, ${tier}, ${scheme}`, async ({ page }) => {
      await page.setViewportSize({ width: 1100, height: 520 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'no-preference' });
      await openApp(page);
      await expect(page.getByTestId('pos-search-input')).toBeVisible();
      await page.evaluate(async (t) => {
        const win = window as unknown as {
          __DAWA_TEST_SEED_EXPIRY__?: (tiers?: string[]) => Promise<void>;
        };
        await win.__DAWA_TEST_SEED_EXPIRY__?.([t]);
      }, tier);
      await expect(page.getByTestId('expiry-banner')).toHaveAttribute('data-tier', tier, {
        timeout: 20_000,
      });
      await page.getByTestId('expiry-banner-toggle').click();
      await expect(page.getByTestId('expiry-banner-detail')).toBeVisible();
      await page.screenshot({
        path: `docs/screenshots/ex1/expiry-banner-${tier}-${scheme}.png`,
        clip: { x: 0, y: 0, width: 1100, height: 330 },
      });
    });
  }
}

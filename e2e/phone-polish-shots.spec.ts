import { test, type Page } from '@playwright/test';
import { openApp, openShiftOnPos, waitForSearchReady } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * Phone screenshots at 390 x 844 in light and dark: Sell (empty and with a cart), Receive, Products,
 * Patients. Made-up sample data only. Opt-in, and writes files outside the repo's tracked paths:
 *   PHONE_SHOTS_DIR=/some/dir DAWA_SHOTS=1 pnpm test:e2e e2e/phone-polish-shots.spec.ts --project=chromium
 */
test.skip(process.env['DAWA_SHOTS'] !== '1', 'opt-in: set DAWA_SHOTS=1');
const DIR = process.env['PHONE_SHOTS_DIR'] ?? 'phone-shots';

async function shot(page: Page, size: string, mode: string, name: string): Promise<void> {
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${DIR}/${size}-${mode}-${name}.png` });
}

const SIZES = [
  ['phone', 390, 844],
  ['desktop', 1280, 800],
] as const;

for (const [size, width, height] of SIZES) {
  for (const mode of ['light', 'dark'] as const) {
    test(`${size} shots, ${mode}`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: mode, reducedMotion: 'no-preference' });
      await page.addInitScript(() => {
        localStorage.setItem(
          'dawa.appearance.v1',
          JSON.stringify({ theme: 'system', effects: 'off' }),
        );
      });
      await openApp(page);
      await page.evaluate(async () => {
        const w = window as unknown as Record<string, (n?: number) => Promise<void>>;
        await w['__DAWA_TEST_SEED_POS__']?.();
        await w['__DAWA_TEST_SEED_PATIENTS__']?.(12);
      });
      await waitForSearchReady(page);
      await openShiftOnPos(page);
      await page
        .getByTestId('expiry-banner-slot')
        .waitFor({ state: 'detached' })
        .catch(() => undefined);
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot(page, size, mode, '1-sell-empty');

      const search = page.getByTestId('pos-search-input');
      for (const [text, hit] of [
        ['pcm', 'Panadol'],
        ['amox', 'Amoxyl'],
      ] as const) {
        await search.fill(text);
        await page.getByTestId('pos-search-results').getByText(hit).first().waitFor();
        await page.keyboard.press('Enter');
      }
      await search.fill('');
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot(page, size, mode, '2-sell-cart');

      if (size === 'phone') {
        // a collapsed line that still shows its unit, dose text and label warning
        const first = page.getByTestId('pos-cart-lines').locator('li').first();
        await first.locator('button.cl-name').click();
        await page.getByPlaceholder('Dose e.g. 1x3x5').first().fill('1x3x5');
        await page.getByTestId('warn-shake_well-0').click();
        await first.locator('button.cl-name').click();
        await page.evaluate(() => window.scrollTo(0, 0));
        await shot(page, size, mode, '2b-sell-cart-label');
      }

      await goTo(page, 'nav-receiving');
      await page.getByTestId('grn-add-line-btn').click();
      await page.evaluate(() => window.scrollTo(0, 0));
      await shot(page, size, mode, '3-receive');

      await goTo(page, 'nav-products');
      await page.getByTestId('catalogue-list').waitFor();
      await shot(page, size, mode, '4-products');

      await goTo(page, 'nav-patients');
      await page.waitForTimeout(800);
      await shot(page, size, mode, '5-patients');

      await page.getByTestId('nav-more').click();
      await shot(page, size, mode, '6-more');
    });
  }
}

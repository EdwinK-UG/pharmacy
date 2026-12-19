import { expect, test, type Page } from '@playwright/test';
import { goTo } from './nav-helpers.js';
import { openApp } from './auth-helpers.js';
import { OWNER } from './test-users.js';

/**
 * EX1: the expiry warning on every screen, coloured by the most urgent tier, until someone with the
 * right role answers it. Dates are seeded from today in Kampala (made-up products).
 */

async function boot(page: Page, tiers?: string[]): Promise<void> {
  await openApp(page);
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await page.evaluate(async (t) => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_EXPIRY__?: (tiers?: string[]) => Promise<void>;
    };
    if (!win.__DAWA_TEST_SEED_EXPIRY__) throw new Error('expiry seed hook not available');
    await win.__DAWA_TEST_SEED_EXPIRY__(t);
  }, tiers);
}

const banner = (page: Page) => page.getByTestId('expiry-banner');

test.describe('EX1 expiry banner', () => {
  test('shows on every page, never covers the sale controls, and clears once answered', async ({
    page,
  }) => {
    await boot(page);

    // The most urgent tier wins the colour; the counts are per tier.
    await expect(banner(page)).toBeVisible({ timeout: 20_000 });
    await expect(banner(page)).toHaveAttribute('data-tier', 'expired');
    await expect(page.getByTestId('expiry-banner-counts')).toHaveText(
      '1 batch expired · 1 expires within 1 month · 1 within 2 months · 1 within 3 months',
    );
    await expect(page.getByTestId('expiry-banner-headline')).toContainText('Expired stock');

    // Sell: one slim line, expandable, and the sale controls stay usable beneath it.
    const box = await banner(page).boundingBox();
    expect(box?.height ?? 999).toBeLessThan(60);
    await expect(page.getByTestId('expiry-banner-detail')).toHaveCount(0);
    await page.getByTestId('expiry-banner-toggle').click();
    await expect(page.getByTestId('expiry-banner-detail')).toBeVisible();
    await page.getByTestId('expiry-banner-toggle').click();
    await expect(page.getByTestId('expiry-banner-detail')).toHaveCount(0);
    const search = page.getByTestId('pos-search-input');
    await expect(search).toBeVisible();
    const searchBox = await search.boundingBox();
    expect(searchBox && box && searchBox.y >= box.y + box.height).toBe(true);
    await search.fill('zendol');
    await expect(search).toHaveValue('zendol');
    await search.fill('');

    // The same banner on other pages.
    for (const dest of ['nav-receiving', 'nav-products', 'nav-reports', 'nav-wholesale']) {
      await goTo(page, dest);
      await expect(banner(page), dest).toBeVisible();
      await expect(banner(page), dest).toHaveAttribute('data-tier', 'expired');
    }
    await goTo(page, 'nav-users');
    await expect(banner(page)).toBeVisible();
    await goTo(page, 'nav-retail-pos');

    // Review: opens the expiry list with all four batches.
    await page.getByTestId('expiry-banner-review').click();
    await expect(page.getByTestId('expiry-review')).toBeVisible();
    for (const t of ['expired', 'urgent', 'soon', 'watch']) {
      await expect(page.getByTestId(`expiry-row-batch-ex-${t}`)).toBeVisible();
    }
    // The banner is still there on the review screen: nothing has been answered yet.
    await expect(banner(page)).toBeVisible();

    // Expired stock cannot be left on the shelf or discounted.
    await expect(page.getByTestId('expiry-act-leave_on_shelf-batch-ex-expired')).toHaveCount(0);
    await expect(page.getByTestId('expiry-act-discount-batch-ex-expired')).toHaveCount(0);

    // Answer the three non-expired tiers: the banner drops to the expired tier only.
    for (const t of ['urgent', 'soon', 'watch']) {
      await page.getByTestId(`expiry-act-leave_on_shelf-batch-ex-${t}`).click();
      await expect(page.getByTestId(`expiry-ack-batch-ex-${t}`)).toContainText('Olivia Owner');
    }
    await expect(page.getByTestId('expiry-banner-counts')).toHaveText('1 batch expired');
    await expect(banner(page)).toHaveAttribute('data-tier', 'expired');

    // Expired: an answer is not enough, the stock must leave (quarantine, with a confirmation).
    await page.getByTestId('expiry-act-quarantine-batch-ex-expired').click();
    await page.getByTestId('expiry-act-quarantine-batch-ex-expired').click(); // "Confirm: ..."
    await expect(banner(page)).toHaveCount(0);

    // It stays cleared on other pages, and after a reload (it is in the ledger).
    await goTo(page, 'nav-products');
    await expect(banner(page)).toHaveCount(0);
    await page.reload();
    await page.getByTestId('login-user-Olivia Owner').click();
    await page.getByTestId('login-pin').fill(OWNER.pin);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('pos-search-input')).toBeVisible();
    await page.waitForTimeout(2500);
    await expect(banner(page)).toHaveCount(0);
  });

  test('the till does not move when the banner clears, and a cart survives Review', async ({
    page,
  }) => {
    await boot(page, ['urgent']);
    await page.evaluate(async () => {
      const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
      await win.__DAWA_TEST_SEED_POS__?.();
    });
    await expect(banner(page)).toHaveAttribute('data-tier', 'urgent', { timeout: 20_000 });
    const search = page.getByTestId('pos-search-input');
    await expect(async () => {
      await search.fill('pcm');
      await expect(page.getByTestId('pos-search-results')).toContainText('Panadol', {
        timeout: 1_000,
      });
    }).toPass({ timeout: 15_000 });
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');

    // Review from Sell, then back to Sell: the cart in progress is still there.
    await page.getByTestId('expiry-banner-review').click();
    await expect(page.getByTestId('expiry-review')).toBeVisible();
    await goTo(page, 'nav-retail-pos');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');

    // The banner clears (the batch leaves the shelf elsewhere) without moving the search box.
    const before = (await page.getByTestId('pos-search-input').boundingBox())?.y;
    await page.evaluate(async () => {
      const win = window as unknown as {
        __DAWA_TEST_EXPIRY_CLEAR__?: (id: string) => Promise<void>;
      };
      await win.__DAWA_TEST_EXPIRY_CLEAR__?.('batch-ex-urgent');
    });
    await expect(banner(page)).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByTestId('expiry-banner-slot')).toHaveCount(1);
    const after = (await page.getByTestId('pos-search-input').boundingBox())?.y;
    expect(before).toBeDefined();
    expect(after).toBe(before);
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  });

  test('a cashier sees the banner but cannot answer it', async ({ page }) => {
    await boot(page, ['urgent']);
    await expect(banner(page)).toHaveAttribute('data-tier', 'urgent', { timeout: 20_000 });
    await page.evaluate(async () => {
      const win = window as unknown as { __DAWA_TEST_SEED_USERS__?: () => Promise<void> };
      await win.__DAWA_TEST_SEED_USERS__?.();
    });
    await page.getByTestId('session-switch').click();
    await page.getByTestId('login-user-Cara Cashier').click();
    await page.getByTestId('login-pin').fill('4321');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('session-user')).toHaveText('Cara Cashier');
    await expect(banner(page)).toBeVisible({ timeout: 20_000 });
    await page.getByTestId('expiry-banner-review').click();
    await expect(page.getByTestId('expiry-review-readonly')).toBeVisible();
    await expect(page.getByTestId('expiry-act-leave_on_shelf-batch-ex-urgent')).toHaveCount(0);
    await expect(banner(page)).toBeVisible();
  });
});

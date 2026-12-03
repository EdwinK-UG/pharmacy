import { expect, test } from '@playwright/test';
import { CASHIER, openApp, seedUsers, switchTo, waitForSearchReady } from './auth-helpers.js';

/**
 * P1c: Sell search finds nothing in the shop's catalogue but the NDA register has it: the owner is
 * offered "Add product" (Quick Add filled from the register, no stock created); a cashier is told
 * to ask the owner.
 */
test('Sell: a product only in the NDA register is offered to the owner; a cashier is told to ask', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await seedUsers(page);
  await page.getByTestId('nav-retail-pos').click();
  await waitForSearchReady(page);

  const search = page.getByTestId('pos-search-input');
  await search.fill('panadol extra');
  const row = page.getByTestId('pos-not-in-products-row').first();
  await expect(row).toContainText('Not in your products');
  await expect(row).toContainText('Panadol Extra');
  // The catalogue results were never held back: a stocked product still shows at once.
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await expect(page.getByTestId('pos-not-in-products')).toHaveCount(0);

  await search.fill('panadol extra');
  await page.getByTestId('pos-not-in-products-add').first().click();
  await expect(page.getByTestId('qa-brand')).toHaveValue(/Panadol Extra/i);
  await expect(page.getByTestId('qa-nda-chip')).toBeVisible();
  await page.getByTestId('qa-price').fill('3000');
  await page.getByTestId('qa-submit').click();
  // The product now exists, but no stock was created by adding it.
  await expect(page.getByTestId('qa-brand')).toHaveCount(0);

  await switchTo(page, CASHIER.name, CASHIER.pin);
  await page.getByTestId('pos-search-input').fill('lydia postpil');
  await expect(page.getByTestId('pos-ask-owner')).toContainText('Ask the owner');
  await expect(page.getByTestId('pos-not-in-products-add')).toHaveCount(0);
  await expect(page.getByText('No match? Add product')).toHaveCount(0);
});

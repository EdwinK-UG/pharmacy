import { expect, test, type Page } from '@playwright/test';
import { openApp, waitForSearchReady } from './auth-helpers.js';

/**
 * P1c: removing, discontinuing and reactivating a product, the till's answer to a discontinued
 * barcode, editing a product's kind, the empty-price rule and Alt+N while Quick Add is open.
 */

const PANADOL_BARCODE = '6161100123456'; // seeded by __DAWA_TEST_SEED_POS__ (has stock and history)

async function seed(page: Page, hook: '__DAWA_TEST_SEED_POS__' | '__DAWA_TEST_SEED_NOEXPIRY__') {
  await page.evaluate(async (h) => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const fn = (window as unknown as Record<string, (() => Promise<void>) | undefined>)[h];
    if (!fn) throw new Error(`${h} not available`);
    await fn();
  }, hook);
}

async function openRowMenu(page: Page, name: string) {
  await page.getByTestId('products-search').fill(name);
  const row = page.getByTestId('catalogue-item').filter({ hasText: name }).first();
  await expect(row).toBeVisible();
  await row.getByTestId('item-more').click();
  return row;
}

test('remove a product with no history; discontinue and reactivate one with history; the till says "discontinued"', async ({
  page,
}) => {
  await openApp(page);
  await seed(page, '__DAWA_TEST_SEED_POS__');

  // --- A product made by mistake has no history: it can be removed.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Mistake Tabs');
  await page.getByTestId('qa-price').fill('1000');
  await page.getByTestId('qa-submit').click();
  await openRowMenu(page, 'Mistake Tabs');
  await page.getByTestId('item-remove').click();
  await expect(page.getByTestId('edit-product')).toContainText('no history');
  await expect(page.getByTestId('edit-product-remove')).toBeDisabled(); // a reason is required
  await page.getByTestId('edit-product-reason').fill('Added by mistake');
  await page.getByTestId('edit-product-remove').click();
  await expect(page.getByTestId('edit-product')).toHaveCount(0);
  await page.getByTestId('products-search').fill('Mistake');
  await expect(page.getByTestId('products-empty')).toBeVisible();
  // Not even "Show discontinued" brings a removed product back.
  await page.getByTestId('show-discontinued').check();
  await expect(page.getByTestId('products-empty')).toBeVisible();
  await page.getByTestId('show-discontinued').uncheck();

  // --- Panadol has stock and sales history: it can only be discontinued, with a typed confirmation.
  await openRowMenu(page, 'Panadol');
  await page.getByTestId('item-remove').click();
  await expect(page.getByTestId('edit-product-remove')).toHaveCount(0);
  await expect(page.getByTestId('edit-product-stock-warning')).toContainText('still on hand');
  await page.getByTestId('edit-product-reason').fill('Supplier stopped making it');
  await expect(page.getByTestId('edit-product-discontinue')).toBeDisabled(); // not typed yet
  await page.getByTestId('edit-product-typed').fill('DISCONTINUE');
  await page.getByTestId('edit-product-discontinue').click();
  await expect(page.getByTestId('edit-product')).toHaveCount(0);

  // Hidden from the list, shown again with the filter, marked "Discontinued".
  await page.getByTestId('products-search').fill('Panadol');
  await expect(page.getByTestId('products-empty')).toBeVisible();
  await page.getByTestId('show-discontinued').check();
  const row = page.getByTestId('catalogue-item').filter({ hasText: 'Panadol' }).first();
  await expect(row.getByTestId('item-discontinued')).toBeVisible();
  await page.getByTestId('show-discontinued').uncheck();

  // --- At the till: search finds nothing, and its barcode says "discontinued product".
  await page.getByTestId('nav-retail-pos').click();
  await waitForSearchReady(page, 'amox');
  const search = page.getByTestId('pos-search-input');
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).not.toContainText('Panadol');
  await search.fill(PANADOL_BARCODE);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pos-safety-alert')).toContainText('Discontinued product');
  await expect(page.getByTestId('pos-safety-alert')).toContainText('Panadol');
  await expect(page.getByTestId('pos-cart-lines')).toHaveCount(0); // nothing was added

  // --- Reactivate: it sells again.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('show-discontinued').check();
  await page.getByTestId('products-search').fill('Panadol');
  await page
    .getByTestId('catalogue-item')
    .filter({ hasText: 'Panadol' })
    .first()
    .getByTestId('item-more')
    .click();
  await page.getByTestId('item-remove').click();
  await expect(page.getByTestId('edit-product-discontinued')).toBeVisible();
  await expect(page.getByTestId('edit-product-reactivate')).toBeDisabled();
  await page.getByTestId('edit-product-reason').fill('Supplier is back');
  await page.getByTestId('edit-product-reactivate').click();
  await expect(page.getByTestId('edit-product')).toHaveCount(0);
  await page.getByTestId('show-discontinued').uncheck();
  await expect(
    page.getByTestId('catalogue-item').filter({ hasText: 'Panadol' }).first(),
  ).toBeVisible();

  await page.getByTestId('nav-retail-pos').click();
  await waitForSearchReady(page, 'pcm');
  await page.getByTestId('pos-search-input').fill(PANADOL_BARCODE);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pos-cart-lines')).toContainText('Panadol');

  // --- The audit trail has all three, with the reasons.
  await page.getByTestId('nav-more').click();
  await page.getByTestId('nav-audit').click();
  const audit = page.locator('body');
  await expect(audit).toContainText('Removed product');
  await expect(audit).toContainText('Added by mistake');
  await expect(audit).toContainText('Discontinued product');
  await expect(audit).toContainText('Supplier stopped making it');
  await expect(audit).toContainText('Reactivated product');
});

test('the kind of a product can be edited, but not to medicine while it holds stock with no expiry', async ({
  page,
}) => {
  await openApp(page);
  await seed(page, '__DAWA_TEST_SEED_NOEXPIRY__');
  await page.getByTestId('nav-products').click();
  await openRowMenu(page, 'E2E Gloves');
  await page.getByTestId('item-edit').click();
  await expect(page.getByTestId('edit-product-kind')).toHaveValue('medical_device_consumable');

  await page.getByTestId('edit-product-kind').selectOption('medicine');
  await expect(page.getByTestId('edit-product-kind-block')).toContainText('no expiry date');
  await expect(page.getByTestId('edit-product-save-kind')).toBeDisabled();

  // Another non-medicine kind is fine, and is saved as an op.
  await page.getByTestId('edit-product-kind').selectOption('other');
  await page.getByTestId('edit-product-save-kind').click();
  await expect(page.getByTestId('edit-product-notice')).toHaveText('Kind saved.');
  await page.getByTestId('edit-product-close').click();
  await page.getByTestId('products-search').fill('E2E Gloves');
  await expect(page.getByTestId('catalogue-item').first()).toContainText('Other');
});

test('Quick Add: an empty price is refused (or "No price yet" is ticked on purpose); Alt+N does not wipe an open form', async ({
  page,
}) => {
  await openApp(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Half typed');
  await page.keyboard.press('Alt+n'); // already open: must change nothing
  await expect(page.getByTestId('qa-brand')).toHaveValue('Half typed');

  await page.getByTestId('qa-submit').click();
  await expect(page.getByRole('alert')).toContainText('No price yet');
  await page.getByTestId('qa-no-price').check();
  await expect(page.getByTestId('qa-price')).toBeDisabled();
  await page.getByTestId('qa-submit').click();
  await page.getByTestId('products-search').fill('Half typed');
  const row = page.getByTestId('catalogue-item').first();
  await expect(row).toContainText('Half typed');
  await expect(row).toContainText('UGX 0');
});

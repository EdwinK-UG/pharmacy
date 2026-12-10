import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * T13, the Sell screen at the counter (review R3):
 *  - N9: a cart keeps the price it was quoted at, open, parked or restored alike. A price changed
 *    since is shown on the line, with one tap to take it; nothing is re-priced silently.
 *  - S9: + and - change the selected line from the empty search box (which always has the focus).
 *  - S8 / N5: plain result wording ("8 bottles in stock", "UGX 2,500 / bottle", "No product matches").
 */

const product = 'Test Syrup';
const supplier = 'Test Counter Supplier';

/** A goods receipt of `qty` bottles; `newPrice` also updates the sell price from it. */
async function receive(page: Page, invoice: string, qty: string, cost: string, newPrice = false) {
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-invoice-no').fill(invoice);
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption({
    label: `${product} 125mg (Paracetamol)`,
  });
  await page.getByTestId('grn-line-batch-0').fill(invoice);
  await page.getByTestId('grn-line-expiry-0').fill('08/2035');
  await page.getByTitle('Invoiced qty', { exact: true }).fill(qty);
  await page.locator('[data-cell="cost"] input').fill(cost);
  if (newPrice) await page.getByRole('checkbox', { name: 'Update sell price' }).check();
  await page.getByTestId('grn-line-verify-0').check();
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
}

test('a cart keeps its quoted price after a price change, open or parked, and takes the new one on a tap (R3-N9, S9, S8, N5)', async ({
  page,
}) => {
  await openApp(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill(product);
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('125');
  await page.getByTestId('qa-form').selectOption('syrup');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-item').filter({ hasText: product })).toContainText(
    'UGX 2,500',
  );
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill(supplier);
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText(supplier);
  await receive(page, 'TEST-COUNTER-1', '8', '1000');

  await page.getByTestId('nav-retail-pos').click();
  const search = page.getByTestId('pos-search-input');
  const results = page.getByTestId('pos-search-results');
  const total = page.getByTestId('cart-total');
  const note = page.getByTestId('cart-line-price-change');
  const parked = page.locator('[data-testid^="parked-cart-"]', { hasText: 'Customer #1' });

  // S8: the result says what is in stock and what the price is for, in plain words.
  await search.fill(product);
  await expect(results).toContainText('8 bottles in stock');
  await expect(results).toContainText('UGX 2,500 / bottle');
  await search.press('Enter');
  await expect(total).toHaveText('UGX 2,500');

  // Customer #1 is parked at UGX 2,500; customer #2 is on screen at the same price.
  await page.getByTestId('park-cart-btn').click();
  await expect(parked).toBeVisible();
  await expect(total).toHaveText('UGX 0');
  await search.fill(product);
  await search.press('Enter');
  await expect(total).toHaveText('UGX 2,500');

  // The price goes up to UGX 3,800 on another screen. Back at the till, the open cart (saved and
  // restored) is still at the price the customer was told, and the new one is shown on the line.
  await receive(page, 'TEST-COUNTER-2', '4', '3000', true);
  await page.getByTestId('nav-retail-pos').click();
  await expect(note).toContainText('Price changed to UGX 3,800 / bottle');
  await expect(total).toHaveText('UGX 2,500');

  // S9: + from the empty search box adds one more of the selected line, at the quoted price.
  await search.focus();
  await page.keyboard.type('+');
  await expect(total).toHaveText('UGX 5,000');
  await expect(search).toHaveValue('');
  await expect(note).toBeVisible();

  // One tap takes today's price for the whole line; the note goes.
  await page.getByTestId('cart-line-use-new-price').click();
  await expect(total).toHaveText('UGX 7,600');
  await expect(note).toHaveCount(0);
  await search.focus();
  await page.keyboard.type('-');
  await expect(total).toHaveText('UGX 3,800');

  // The parked cart follows the same rule when it is opened again.
  await parked.click();
  await expect(total).toHaveText('UGX 2,500');
  await expect(note).toContainText('Price changed to UGX 3,800 / bottle');

  // Typed into text, + is just a character; N5: nothing matching says so plainly.
  await search.fill('zzqx');
  await page.keyboard.type('+');
  await expect(search).toHaveValue('zzqx+');
  await expect(page.getByTestId('pos-no-match')).toContainText('No product matches “zzqx+”.');
  await expect(total).toHaveText('UGX 2,500');
});

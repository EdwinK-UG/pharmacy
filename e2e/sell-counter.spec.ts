import { expect, test, type Page } from '@playwright/test';
import { openApp, waitForSearchReady } from './auth-helpers.js';

/**
 * T13, the Sell screen at the counter (review R3):
 *  - N9 (as ruled on #189): an open cart keeps the price each line was scanned at, and another scan
 *    of the same product adds to its line at that price, never an average (unit-tested in
 *    cart-model.test.ts). A cart that comes back (parked, or saved and restored) is re-priced to
 *    today's price, and the cashier is told in plain words.
 *  - S9: + and - change the selected line from the empty search box (which always has the focus).
 *  - S8 / N5: plain result wording ("8 bottles in stock", "UGX 2,500 / bottle", "No product matches").
 *  - P2 (d): the one key listener always runs the handler of the screen as it is on screen: an F9
 *    pressed the instant a line appears sells that line.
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

test('a parked or restored cart comes back at today’s price and says so; + and a second search add to the line (R3-N9, S9, S8, N5)', async ({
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
  const banner = page.getByTestId('pos-status-banner');
  const lines = page.locator('li.cl');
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

  // The price goes up to UGX 3,800 on another screen. Back at the till, the cart saved when the
  // screen was left comes back at today's price, and the cashier is told.
  await receive(page, 'TEST-COUNTER-2', '4', '3000', true);
  await page.getByTestId('nav-retail-pos').click();
  await expect(total).toHaveText('UGX 3,800');
  await expect(banner).toContainText(
    "Prices changed since this cart was saved: it now has today's prices.",
  );
  await expect(note).toHaveCount(0);

  // S9: + from the empty search box adds one more of the selected line.
  await search.focus();
  await page.keyboard.type('+');
  await expect(total).toHaveText('UGX 7,600');
  await expect(search).toHaveValue('');
  await search.focus();
  await page.keyboard.type('-');
  await expect(total).toHaveText('UGX 3,800');

  // Searching the same product again adds to its line: one line, one price.
  await search.fill(product);
  await search.press('Enter');
  await expect(total).toHaveText('UGX 7,600');
  await expect(lines).toHaveCount(1);
  await search.focus();
  await page.keyboard.type('-');
  await expect(total).toHaveText('UGX 3,800');

  // The parked cart is re-priced the same way when it is opened again (the cart on screen is
  // parked first).
  await parked.click();
  await expect(total).toHaveText('UGX 3,800');
  await expect(banner).toContainText(
    "Prices changed since this cart was parked: it now has today's prices.",
  );
  await expect(banner).toContainText('Back to Customer #1');
  await expect(note).toHaveCount(0);

  // Typed into text, + is just a character; N5: nothing matching says so plainly.
  await search.fill('zzqx');
  await page.keyboard.type('+');
  await expect(search).toHaveValue('zzqx+');
  await expect(page.getByTestId('pos-no-match')).toContainText('No product matches “zzqx+”.');
  await expect(total).toHaveText('UGX 3,800');
});

test('F9 pressed the instant a line appears sells it: the key handler is never one render behind (R3-P2 d)', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  const search = page.getByTestId('pos-search-input');
  const total = page.getByTestId('cart-total');
  await expect(total).toHaveText('UGX 0');

  // F9 is sent from the same task that puts the line's total on screen (a MutationObserver runs
  // before the browser does anything else). The line is added on the async path: Enter comes
  // before the results for the typed text, so the till waits for the search, then adds the line,
  // outside any key event. Before, the listener was re-attached by a passive effect after that
  // render, so this F9 reached the old handler (an empty cart) and was silently ignored.
  await search.focus();
  await page.evaluate(async () => {
    const total = document.querySelector('[data-testid="cart-total"]');
    const box = document.querySelector<HTMLInputElement>('[data-testid="pos-search-input"]');
    if (!total || !box) throw new Error('cart total or search box missing');
    const obs = new MutationObserver(() => {
      if (total.textContent === 'UGX 0') return;
      obs.disconnect();
      (window as Window & { __f9SentAt?: string }).__f9SentAt = total.textContent ?? '';
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key: 'F9', bubbles: true, cancelable: true }),
      );
    });
    obs.observe(total, { childList: true, subtree: true, characterData: true });
    // "pcm" typed, then Enter in the same task: the search worker cannot have answered yet. (One
    // microtask between them lets the typed text render, as it would between two real keys.)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(box, 'pcm');
    box.dispatchEvent(new Event('input', { bubbles: true }));
    await Promise.resolve();
    box.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
  });

  await expect
    .poll(() => page.evaluate(() => (window as Window & { __f9SentAt?: string }).__f9SentAt))
    .toMatch(/^UGX [1-9]/);
  await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  await expect(total).toHaveText('UGX 0');
});

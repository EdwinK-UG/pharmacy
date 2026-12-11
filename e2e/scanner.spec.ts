import { expect, test, type Page } from '@playwright/test';
import { openApp, signInOwner, waitForSearchReady } from './auth-helpers.js';
import { armDbFault, installDbFaults, ledgerStats } from './db-faults.js';
import { scanLikeAScanner } from './scanner-helpers.js';

/**
 * T05, the USB scanner on the Sell screen (review R3). Keys are sent the way a scanner sends them:
 * all at once, the page handling them as fast as it can (scanner-helpers.ts).
 *  - M6: a scanned code adds its line; a word typed as fast is searched, not refused as a barcode;
 *    a scanner without Enter still leaves the whole code in the box.
 *  - S1: the scanner does nothing to the cart while the till is locked or a dialog is open.
 *  - S2: F9 and F4 do nothing to the cart behind an open dialog, or while the till is locked.
 * Timing itself (a slow page, gaps between keys) is unit-tested in apps/web/src/pos/hid-scanner.test.ts.
 */

const PANADOL = '6161100123456';

async function seedPos(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
}

test('M6: a scanned code adds its line and leaves the box empty; a word typed as fast is searched', async ({
  page,
  context,
}) => {
  await openApp(page);
  await seedPos(page);
  const cdp = await context.newCDPSession(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();

  await scanLikeAScanner(cdp, PANADOL);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(search).toHaveValue('');

  // Letters only, as fast as a scanner: a search for "coartem", which adds Coartem.
  await scanLikeAScanner(cdp, 'coartem');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 17,500');
  await expect(page.getByTestId('pos-safety-alert')).toHaveCount(0);
  await expect(search).toHaveValue('');
});

test('M6: a scanner set up without Enter leaves the whole code in the box; Enter then adds it', async ({
  page,
  context,
}) => {
  await openApp(page);
  await seedPos(page);
  const cdp = await context.newCDPSession(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();

  await scanLikeAScanner(cdp, PANADOL, { enter: false });
  await expect(search).toHaveValue(PANADOL);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
});

test('S1 and S2: while the till is locked, the scanner and F9 do nothing to the cart', async ({
  page,
  context,
}) => {
  await openApp(page);
  await seedPos(page);
  const cdp = await context.newCDPSession(page);
  await page.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, PANADOL);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');

  await page.getByTestId('session-lock').click();
  await expect(page.getByTestId('login-pin')).toBeVisible();
  // Someone scans packs and presses F9 at the lock screen.
  await scanLikeAScanner(cdp, '6161100123463');
  await page.keyboard.press('F9');
  await page.keyboard.press('F4');

  await signInOwner(page);
  await expect(page.getByTestId('pos-cart-lines').locator(':scope > li')).toHaveCount(1);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  expect(await ledgerStats(page)).toMatchObject({ sales: 0 });
  await expect(page.locator('[data-testid^="parked-cart-"]')).toHaveCount(0);
});

test('S1 and S2: behind the Add product dialog, a scan fills its barcode field and F9/F4 do nothing to the cart', async ({
  page,
  context,
}) => {
  await openApp(page);
  await seedPos(page);
  const cdp = await context.newCDPSession(page);
  await page.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, PANADOL);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');

  await page.keyboard.press('Alt+n');
  const dialog = page.getByRole('dialog', { name: 'Quick Add Product' });
  await expect(dialog).toBeVisible();
  const barcode = dialog.getByTestId('qa-barcode');
  await barcode.focus();
  // The pack is scanned into the dialog's barcode field: it is the field's, not the cart's.
  await scanLikeAScanner(cdp, '6161100123463', { enter: false });
  await expect(barcode).toHaveValue('6161100123463');
  await page.keyboard.press('F9');
  await page.keyboard.press('F4');
  expect(await ledgerStats(page)).toMatchObject({ sales: 0 });

  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('pos-cart-lines').locator(':scope > li')).toHaveCount(1);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(page.locator('[data-testid^="parked-cart-"]')).toHaveCount(0);
  expect(await ledgerStats(page)).toMatchObject({ sales: 0 });
});

test('R3-M4: scans that arrive while the catalogue is read again are queued, never dropped', async ({
  page,
  context,
}) => {
  await installDbFaults(page);
  await openApp(page);
  await seedPos(page);
  const cdp = await context.newCDPSession(page);

  // A product added from the Sell screen: the catalogue is read again, slowly here (a big shelf).
  await page.keyboard.press('Alt+n');
  const dialog = page.getByRole('dialog', { name: 'Quick Add Product' });
  await dialog.getByTestId('qa-brand').fill('Synthetic Balm');
  await dialog.getByTestId('qa-price').fill('1000');
  await armDbFault(page, {
    sql: 'from "products" where "active"',
    mode: 'delay',
    delayMs: 1_500,
    times: 3,
  });
  await dialog.getByTestId('qa-submit').click();
  await expect(dialog).toHaveCount(0);

  // Two packs scanned at once while it reads: the first waits, the second waits behind it.
  await page.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, PANADOL);
  await scanLikeAScanner(cdp, '6161100123463');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 11,000', { timeout: 15_000 });
  await expect(page.getByTestId('pos-cart-lines').locator(':scope > li')).toHaveCount(2);
  await expect(page.getByTestId('pos-rescan-reminder')).toHaveCount(0);
});

test('a pack scanned twice while the catalogue is read again counts twice on its line (review of #189)', async ({
  page,
  context,
}) => {
  await installDbFaults(page);
  await openApp(page);
  await seedPos(page);
  const cdp = await context.newCDPSession(page);
  const total = page.getByTestId('cart-total');

  // One pack already in the cart.
  await page.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, PANADOL);
  await expect(total).toHaveText('UGX 2,500');

  // The catalogue is read again, slowly (as above).
  await page.keyboard.press('Alt+n');
  const dialog = page.getByRole('dialog', { name: 'Quick Add Product' });
  await dialog.getByTestId('qa-brand').fill('Synthetic Balm');
  await dialog.getByTestId('qa-price').fill('1000');
  await armDbFault(page, {
    sql: 'from "products" where "active"',
    mode: 'delay',
    delayMs: 1_500,
    times: 3,
  });
  await dialog.getByTestId('qa-submit').click();
  await expect(dialog).toHaveCount(0);

  // The same pack twice behind the read: both are let go in one task and both add to its line, so
  // the second never acts on a cart that lacks the first (the cart is updated at once).
  await page.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, PANADOL);
  await scanLikeAScanner(cdp, PANADOL);
  await expect(total).toHaveText('UGX 7,500', { timeout: 15_000 });
  await expect(page.getByTestId('pos-cart-lines').locator(':scope > li')).toHaveCount(1);
  await expect(page.getByTestId('pos-rescan-reminder')).toHaveCount(0);
});

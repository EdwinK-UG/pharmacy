import { expect, test, type Page } from '@playwright/test';
import { openApp, waitForSearchReady } from './auth-helpers.js';

/**
 * T18 (review R3-P6): the Sell catalogue holds only batches with stock, or set aside by hand. A
 * scanned GS1 lot it does not hold is looked up on demand, so what the cashier is told is the same
 * as when every batch ever received was loaded: an empty lot "shows no stock", an empty recalled
 * lot is still blocked, an unknown lot is "not on record", and the lot on the shelf sells.
 */

/** A GS1 DataMatrix of the seeded paracetamol as a USB scanner types it: (01) GTIN, (17) expiry, (10) lot. */
const gs1 = (lot: string) => `]d2010616110012345617280630${'10'}${lot}`;

async function scan(page: Page, code: string): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill(code);
  await search.press('Enter');
}

test('a scanned lot with no stock is still told apart: empty, recalled, unknown (R3-P6)', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (o?: { emptyLots?: boolean }) => Promise<void>;
    };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__({ emptyLots: true });
  });
  await waitForSearchReady(page);
  const unknownBatch = page.getByTestId('pos-unknown-batch');
  const alert = page.getByTestId('pos-safety-alert');
  const total = page.getByTestId('cart-total');

  await scan(page, gs1('PCM-OLD'));
  await expect(unknownBatch).toContainText('Batch PCM-OLD');
  await expect(unknownBatch).toContainText('shows no stock on this system');
  await expect(total).toHaveText('UGX 0');

  await scan(page, gs1('PCM-RCL'));
  await expect(alert).toContainText('SAFETY BLOCK: Batch PCM-RCL cannot be sold (recalled)');
  await expect(total).toHaveText('UGX 0');

  await scan(page, gs1('NOPE-9'));
  await expect(unknownBatch).toContainText('Batch NOPE-9');
  await expect(unknownBatch).toContainText('is not on record here');

  // The lot on the shelf sells at once.
  await scan(page, gs1('PCM-2028'));
  await expect(total).not.toHaveText('UGX 0');
  await expect(unknownBatch).toHaveCount(0);
});

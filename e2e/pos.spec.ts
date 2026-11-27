import { expect, test } from '@playwright/test';

test('M05 Retail POS: offline keyboard-only 3-item cash sale (<10s), parked cart reload, and expired GS1 hard block', async ({
  page,
  context,
}) => {
  await page.goto('/');
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
    }
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) {
      throw new Error('__DAWA_TEST_SEED_POS__ not available');
    }
    await win.__DAWA_TEST_SEED_POS__();
  });

  // Go completely offline for all POS operations
  await context.setOffline(true);

  const search = page.getByTestId('pos-search-input');
  await search.focus();

  // 1. Keyboard-only 3-item cash sale (<10s, zero mouse clicks, F9 exact cash)
  const t0 = Date.now();
  await search.fill('pcm');
  await page.keyboard.press('Enter');
  await search.fill('amox');
  await page.keyboard.press('Enter');
  await search.fill('coartem');
  await page.keyboard.press('Enter');

  await expect(page.getByTestId('cart-total')).toHaveText('UGX 26,000');

  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 26,000');
  const elapsedMs = Date.now() - t0;
  expect(elapsedMs).toBeLessThan(10_000);

  // Cart cleared and background receipt print queued
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
  await expect(page.getByTestId('print-status')).toContainText('Receipt');

  // 2. Hard patient-safety block on expired GS1 DataMatrix (AI(17) day "00" -> 2025-01-31)
  await search.fill('(01)06161100123456(17)250100(10)EXP-LOT');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pos-safety-alert')).toContainText('SAFETY BLOCK');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');

  // 3. Park cart (F4), reload while still offline, and verify parked cart persists in OPFS SQLite
  await search.fill('pcm');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F4');
  await expect(page.getByTestId('pos-status-banner')).toContainText('Parked cart');

  await page.reload();
  await expect(page.getByText(/Customer #1 \(1 items\)/)).toBeVisible();
});

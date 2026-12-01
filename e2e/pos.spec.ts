import { expect, test } from '@playwright/test';
import { openApp, signInOwner, waitForSearchReady } from './auth-helpers.js';

// Minimal valid 1x1 white PNG for exercising offline zxing-wasm decoding
const MINIMAL_1X1_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

test('M05 Retail POS: offline keyboard-only 3-item cash sale (<10s), parked cart reload, expired GS1 hard block, and offline zxing-wasm', async ({
  page,
  context,
}) => {
  const externalRequests: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (
      url.startsWith('http://127.0.0.1') ||
      url.startsWith('http://localhost') ||
      url.startsWith('data:') ||
      url.startsWith('blob:')
    ) {
      return route.continue();
    }
    externalRequests.push(url);
    return route.abort();
  });

  await openApp(page);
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

  await waitForSearchReady(page);
  // Go completely offline for all POS operations
  await context.setOffline(true);

  const search = page.getByTestId('pos-search-input');
  await search.focus();

  // 1. Keyboard-only 3-item cash sale (<10s, zero mouse clicks, F9 exact cash)
  const t0 = Date.now();
  // (Enter is pressed once the worker's hits for the typed text are on screen: the search runs in a
  // worker, and Enter on a stale list adds nothing. Still no mouse.)
  for (const [text, hit] of [
    ['pcm', 'Panadol'],
    ['amox', 'Amoxyl'],
    ['coartem', 'Coartem'],
  ] as const) {
    await search.fill(text);
    await expect(page.getByTestId('pos-search-results')).toContainText(hit);
    await page.keyboard.press('Enter');
  }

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

  // 3. Offline camera barcode decoder loads /zxing/reader/zxing_reader.wasm with zero external calls
  await page.locator('input[type="file"]').setInputFiles({
    name: 'blank.png',
    mimeType: 'image/png',
    buffer: MINIMAL_1X1_PNG,
  });
  await expect(page.getByTestId('pos-safety-alert')).toContainText(
    'No DataMatrix or barcode detected in image.',
  );

  // 4. Park cart (F4), reload while still offline, and verify parked cart persists in OPFS SQLite
  await search.fill('pcm');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F4');
  await expect(page.getByTestId('pos-status-banner')).toContainText('Parked cart');

  await page.reload();
  await signInOwner(page);
  await expect(page.getByText(/Customer #1 \(1 items\)/)).toBeVisible();
  expect(externalRequests).toEqual([]);
});

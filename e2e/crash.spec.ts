import { expect, test } from '@playwright/test';
import { openApp, signInOwner, waitForSearchReady } from './auth-helpers.js';

/**
 * M14: the browser half of the crash test (HANDOFF §4 rule 10, PLAN §4.1). The renderer process is
 * killed with Chromium's own crash command while a sale is half built, then the app is opened again
 * in a fresh tab on the same browser profile:
 *  - the sale that had been committed before the crash is still there, and the ledger verifies;
 *  - the cart that was being built is restored line for line.
 * The database half (SIGKILL of a native process, WAL + synchronous = FULL) is
 * packages/core/src/crash-recovery.test.ts.
 */
declare global {
  interface Window {
    __DAWA_TEST_SEED_POS__?: () => Promise<void>;
    __DAWA_TEST_LEDGER_STATS__?: () => Promise<{
      sales: number;
      saleLines: number;
      ops: number;
      integrityValid: boolean;
    }>;
  }
}

test('a crashed tab loses no committed sale and restores the cart being built', async ({
  page,
  context,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    await window.__DAWA_TEST_SEED_POS__?.();
  });
  await waitForSearchReady(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();

  // 1. a completed sale (committed)
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('print-status')).toContainText('Receipt');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
  const before = await page.evaluate(() => window.__DAWA_TEST_LEDGER_STATS__?.());
  expect(before).toMatchObject({ sales: 1, saleLines: 1, integrityValid: true });

  // 2. a second cart, half built and never paid
  for (const [text, hit] of [
    ['amox', 'Amoxyl'],
    ['coartem', 'Coartem'],
  ] as const) {
    await search.fill(text);
    await expect(page.getByTestId('pos-search-results')).toContainText(hit);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByTestId('pos-cart-lines').locator('li')).toHaveCount(2);
  const totalBefore = await page.getByTestId('cart-total').innerText();
  expect(totalBefore).toBe('UGX 23,500');

  // 3. the tab dies with no chance to clean up
  const dead = new Promise<void>((resolve) => page.once('crash', () => resolve()));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Page.crash').catch(() => undefined);
  await dead;
  await page.close({ runBeforeUnload: false });

  // 4. "restart": a new tab on the same profile
  const again = await context.newPage();
  await again.goto('/');
  await signInOwner(again);
  await expect(again.getByTestId('pos-cart-lines').locator('li')).toHaveCount(2, {
    timeout: 20_000,
  });
  await expect(again.getByTestId('cart-total')).toHaveText(totalBefore);

  const after = await again.evaluate(() => window.__DAWA_TEST_LEDGER_STATS__?.());
  expect(after).toMatchObject({ sales: 1, saleLines: 1, integrityValid: true });
  expect(after?.ops).toBeGreaterThanOrEqual(before?.ops ?? 0);

  // and the till still sells: pay the restored cart
  await again.getByTestId('pos-search-input').focus();
  await again.keyboard.press('F9');
  await expect(again.getByTestId('print-status')).toContainText('Receipt');
  const final = await again.evaluate(() => window.__DAWA_TEST_LEDGER_STATS__?.());
  expect(final).toMatchObject({ sales: 2, saleLines: 3, integrityValid: true });
});

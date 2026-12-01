import { expect, test } from '@playwright/test';
import { openApp, openShiftOnPos } from './auth-helpers.js';

/**
 * Final review B (item 3 regression): the POS catalogue lives for the whole session, so stock taken
 * on the wholesale desk (the same stock pool) must reach it when the cashier goes back to the till,
 * without a reload. Otherwise FEFO allocates a batch that is gone and the sale is refused.
 */
test('stock taken by a wholesale invoice shows on the retail POS at once, and the sale after it works', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (o?: { openShift?: boolean }) => Promise<void>;
    };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('seed hook missing');
    // the till opens its own shift below, through the screen
    await win.__DAWA_TEST_SEED_POS__({ openShift: false });
  });
  const search = page.getByTestId('pos-search-input');
  const onHand = async (): Promise<number> => {
    let n = Number.NaN;
    await expect(async () => {
      await search.fill('');
      await search.fill('pcm');
      const text = (await page.getByTestId('pos-search-results').textContent()) ?? '';
      const m = /(\d+) base in stock/.exec(text);
      expect(m).not.toBeNull();
      n = Number(m?.[1]);
    }).toPass({ timeout: 20_000 });
    await search.fill('');
    return n;
  };
  const before = await onHand();
  expect(before).toBeGreaterThan(50);
  // the till has an open shift for the whole test
  await openShiftOnPos(page);

  // wholesale: a credit invoice for 5 strips of the same product (no reload anywhere)
  await page.keyboard.press('Alt+w');
  await expect(page.getByTestId('wholesale-desk')).toBeVisible();
  await page.getByTestId('ws-tab-customers').click();
  await page.getByTestId('ws-cust-name').fill('Kisenyi Pharmacy');
  await page.getByTestId('ws-cust-credit-limit').fill('1000000');
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-saved')).toContainText('Kisenyi Pharmacy');
  await page.getByTestId('ws-tab-invoice').click();
  await page.getByTestId('ws-customer-select').selectOption({ label: 'Kisenyi Pharmacy' });
  await page.getByTestId('ws-search-input').fill('5*pcm');
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByTestId('ws-pay-credit').check();
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await page.getByTestId('ws-doc-close').click();

  // back to the till: the shelf shows what is really left
  await page.keyboard.press('Alt+r');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await expect.poll(onHand, { timeout: 15_000 }).toBe(before - 50);

  // and a sale of the same product goes through (no stale batch, no refusal). The cashier scans
  // and pays as fast as they can after coming back: the till may still be reading the shift, and
  // must then wait (never offer to open a second shift while one is open).
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(async () => {
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed', {
      timeout: 2_000,
    });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId('pos-safety-alert')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Shift & Z-Report' })).toHaveCount(0);
});

test('returning to the till right after a wholesale invoice never offers a second shift', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (o?: { openShift?: boolean }) => Promise<void>;
    };
    await win.__DAWA_TEST_SEED_POS__?.({ openShift: false });
  });
  await openShiftOnPos(page);
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press('Alt+w');
    await expect(page.getByTestId('wholesale-desk')).toBeVisible();
    await page.keyboard.press('Alt+r');
    // straight onto a payment attempt, as fast as the keyboard goes
    await page.getByTestId('pos-search-input').fill('pcm');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500'); // the cart is not empty
    await expect(async () => {
      await page.keyboard.press('F9');
      await expect(page.getByTestId('pos-status-banner')).toContainText('completed', {
        timeout: 2_000,
      });
    }).toPass({ timeout: 20_000 });
    await expect(page.getByRole('dialog', { name: 'Shift & Z-Report' })).toHaveCount(0);
    await expect(page.getByTestId('shift-zreport-btn')).toContainText('Shift Open');
  }
});

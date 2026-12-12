import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  CASHIER,
  openApp,
  seedUsers,
  signIn,
  signInOwner,
  waitForSearchReady,
} from './auth-helpers.js';
import { armDbFault, installDbFaults, ledgerStats } from './db-faults.js';
import { goTo } from './nav-helpers.js';

/**
 * T03, counter cart safety (review R3): the cart on the Sell screen belongs to one customer.
 *  - M1: a paid cart never comes back on screen (here: clearing its saved copy failed, then the
 *    cashier switched desk); crash.spec.ts kills the browser right after F9 for the same rule.
 *  - M2: opening a parked cart while another is in progress parks that one first.
 *  - M3: tender lines (MoMo refs, notes) never carry over to another cart or another cashier.
 *  - S3: a void, refund or shift close the till refuses says so on screen.
 *  - N8: a refund that cannot return every item says so before the PIN is asked.
 */

async function seedPos(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
}

async function addItem(page: Page, text: string, hit: string): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill(text);
  await expect(page.getByTestId('pos-search-results')).toContainText(hit);
  await page.keyboard.press('Enter');
  await expect(search).toHaveValue('');
}

const cartLines = (page: Page): Locator =>
  page.getByTestId('pos-cart-lines').locator(':scope > li');
const parkedTab = (page: Page, label: string): Locator =>
  page.locator('[data-testid^="parked-cart-"]', { hasText: label });

async function addMomo(page: Page, amount: string, ref: string): Promise<void> {
  const tender = page.getByRole('dialog', { name: 'Tender Payment' });
  await tender.locator('input[type="number"]').fill(amount);
  await tender.getByPlaceholder('TXN ID').fill(ref);
  await tender.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(tender).toContainText(ref);
}

test('M1: a sold cart does not come back after a desk switch when clearing its saved copy failed', async ({
  page,
}) => {
  await installDbFaults(page);
  await openApp(page);
  await seedPos(page);
  await addItem(page, 'amox', 'Amoxyl');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 8,500');

  // The database refuses to clear the saved cart after the sale (busy, worker restarted, ...).
  await armDbFault(page, { sql: '^delete from "parked_carts"', mode: 'fail' });
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 8,500');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
  expect(await ledgerStats(page)).toMatchObject({ sales: 1 });

  // Another desk, then back to Sell: the paid cart stays gone, and the till says why.
  await goTo(page, 'nav-products');
  await goTo(page, 'nav-retail-pos');
  await expect(page.getByTestId('pos-status-banner')).toContainText(/RCP-\S+ is already/);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
  await expect(page.getByTestId('pos-cart-lines')).toHaveCount(0);

  // A page reload (the app opened again) does not bring it back either.
  await page.reload();
  await signInOwner(page);
  await expect(page.getByTestId('pos-status-banner')).toContainText(/RCP-\S+ is already/);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
  expect(await ledgerStats(page)).toMatchObject({ sales: 1, saleLines: 1 });
});

test('M2: opening a parked cart while another is in progress parks that one first', async ({
  page,
}) => {
  await openApp(page);
  await seedPos(page);

  // Customer A: one item, parked.
  await addItem(page, 'pcm', 'Panadol');
  await page.keyboard.press('F4');
  await expect(parkedTab(page, 'Customer #1 (1 items)')).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');

  // Customer B: two items scanned, then A comes back.
  await addItem(page, 'amox', 'Amoxyl');
  await addItem(page, 'coartem', 'Coartem');
  await expect(cartLines(page)).toHaveCount(2);
  await parkedTab(page, 'Customer #1').click();

  // A is on screen, and B is parked, not thrown away.
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(cartLines(page)).toHaveCount(1);
  await expect(parkedTab(page, 'Customer #2 (2 items)')).toBeVisible();
  await expect(parkedTab(page, 'Customer #1')).toHaveCount(0);

  // And back to B: A is parked in turn.
  await parkedTab(page, 'Customer #2').click();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 23,500');
  await expect(cartLines(page)).toHaveCount(2);
  await expect(parkedTab(page, 'Customer #3 (1 items)')).toBeVisible();
  await expect(parkedTab(page, 'Customer #2')).toHaveCount(0);

  // What is saved matches the screen: after a reload, B is on screen and A is parked.
  await page.reload();
  await signInOwner(page);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 23,500');
  await expect(parkedTab(page, 'Customer #3 (1 items)')).toBeVisible();
  await expect(page.locator('[data-testid^="parked-cart-"]')).toHaveCount(1);
});

test('M3: tender lines never carry over to another cart or another cashier', async ({ page }) => {
  await openApp(page);
  await seedUsers(page);
  await seedPos(page);
  const tender = page.getByRole('dialog', { name: 'Tender Payment' });
  const remaining = page.getByTestId('tender-change');

  // Customer A (UGX 8,500): a MoMo line is typed in, then the cashier backs out and parks A.
  await addItem(page, 'amox', 'Amoxyl');
  await page.keyboard.press('F8');
  await addMomo(page, '2000', 'TXN-A1');
  await expect(remaining).toHaveText('UGX 6,500');
  await page.keyboard.press('Escape');
  await expect(tender).toHaveCount(0);
  await page.keyboard.press('F4');
  await expect(parkedTab(page, 'Customer #1')).toBeVisible();

  // Customer B (UGX 15,000): the tender starts empty, A's MoMo payment is not counted.
  await addItem(page, 'coartem', 'Coartem');
  await page.keyboard.press('F8');
  await expect(tender).toBeVisible();
  await expect(remaining).toHaveText('UGX 15,000');
  await expect(tender).not.toContainText('TXN-A1');
  // Esc right after the tender opens (the focus is on the dialog itself) closes it.
  await page.keyboard.press('Escape');
  await expect(tender).toHaveCount(0);

  // Back to A: nothing was kept for A either (the cashier asks again).
  await parkedTab(page, 'Customer #1').click();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 8,500');
  await page.keyboard.press('F8');
  await expect(remaining).toHaveText('UGX 8,500');
  await expect(tender).not.toContainText('TXN-A1');

  // Another cashier takes over the till while a MoMo line is typed in: it is not theirs.
  await addMomo(page, '1000', 'TXN-A2');
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-testid="session-switch"]')?.click();
  });
  await signIn(page, CASHIER.name, CASHIER.pin);
  await expect(tender).toHaveCount(0);
  await page.getByTestId('pos-search-input').focus();
  await page.keyboard.press('F8');
  await expect(tender).toBeVisible();
  await expect(remaining).toHaveText('UGX 8,500');
  await expect(tender).not.toContainText('TXN-A2');
});

test('S3: a void or a shift close the till refuses is shown in the Shift dialog', async ({
  page,
}) => {
  await installDbFaults(page);
  await openApp(page);
  await seedPos(page);
  await addItem(page, 'pcm', 'Panadol');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 2,500');

  await page.getByTestId('shift-zreport-btn').click();
  const shift = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await expect(shift).toBeVisible();

  // The void is approved, then the database refuses to write it.
  await armDbFault(page, {
    sql: '^insert into "ops"',
    params: '"sale\\.voided"',
    mode: 'fail',
    message: 'database is locked',
    times: 1,
  });
  await shift.getByTestId('sale-void-btn').first().click();
  await page.getByTestId('approval-reason').fill('wrong item');
  await page.getByTestId('approval-submit').click();
  await expect(page.getByTestId('approval-dialog')).toHaveCount(0);
  await expect(shift.getByTestId('shift-error')).toContainText('was not voided');
  await expect(shift.getByTestId('shift-error')).toContainText('database is locked');
  // Nothing changed: the sale is still there to void.
  await expect(shift.getByTestId('sale-void-btn')).toHaveCount(1);

  // Closing the shift, refused the same way, says so too (the dialog does not just sit there).
  await armDbFault(page, {
    sql: '^insert into "ops"',
    params: '"shift\\.closed"',
    mode: 'fail',
    message: 'database is locked',
    times: 1,
  });
  await shift.locator('input[type="number"]').fill('2500');
  await shift.getByRole('button', { name: 'Close Shift', exact: true }).click();
  await expect(shift.getByTestId('shift-error')).toContainText('was not closed');
  await expect(shift.getByTestId('shift-error')).toContainText('database is locked');
  await expect(page.getByTestId('shift-zreport-btn')).toContainText('Shift Open');
});

test('N8: a refund that cannot return every item says so before any PIN is asked', async ({
  page,
}) => {
  await openApp(page);
  await seedPos(page);

  // 201 tablets of a product with 200 in stock: one tablet is sold with no stock on record.
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('201*pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('approval-dialog')).toBeVisible();
  await page.getByTestId('approval-submit').click();
  await expect(cartLines(page)).toHaveCount(2);
  await expect(page.getByTestId('pos-cart-lines')).toContainText('UNALLOCATED');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('completed');

  await page.getByTestId('shift-zreport-btn').click();
  const shift = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await shift.getByTestId('sale-refund-btn').first().click();
  await expect(shift.getByTestId('shift-error')).toContainText('no stock on record');
  await expect(shift.getByTestId('shift-error')).toContainText('Void');
  await expect(page.getByTestId('approval-dialog')).toHaveCount(0);
  // Nothing was refunded.
  await expect(shift.getByTestId('sale-refund-btn')).toHaveCount(1);
});

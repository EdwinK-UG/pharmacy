import { openWholesaleSettings } from './nav-helpers.js';
import { expect as playwrightExpect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  DISPENSER,
  openApp,
  openShiftOnPos,
  OWNER,
  seedUsers,
  signInOwner,
  switchTo,
} from './auth-helpers.js';

// The short-dated guard test failed on CI without a trace of the failing attempt (the config
// traces only the retry, which passed). Here the first attempt of each test is recorded, and the
// trace is kept only when it fails, so the next failure shows what happened (CI uploads it in the
// Playwright report). Set in the file, this also applies when `--trace off` is passed.
test.use({ trace: 'retain-on-first-failure' });

// These tests save many times in a row. When a CI machine was slow for a while, a save took 2 to 4 s
// instead of 0.1 s, and the longest test, 18 s on a good day, ran out of its 30 s in the middle of
// a save. More time for the test and for each wait; what they check stays the same.
test.describe.configure({ timeout: 120_000 });
const expect = playwrightExpect.configure({ timeout: 20_000 });

async function guardExternalRequests(page: Page): Promise<string[]> {
  const external: string[] = [];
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
    external.push(url);
    return route.abort();
  });
  return external;
}

async function boot(page: Page, withWholesaleSeed = false, openShift = false): Promise<void> {
  await openApp(page);
  // The retail POS is the home screen (pilot profile wholesale_and_retail).
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await page.evaluate(
    async ({ wholesale, shift }) => {
      if ('serviceWorker' in navigator) {
        await navigator.serviceWorker.ready;
      }
      const win = window as unknown as {
        __DAWA_TEST_SEED_POS__?: (opts?: { openShift?: boolean }) => Promise<void>;
        __DAWA_TEST_SEED_WHOLESALE__?: () => Promise<void>;
      };
      if (!win.__DAWA_TEST_SEED_POS__ || !win.__DAWA_TEST_SEED_WHOLESALE__) {
        throw new Error('test seed hooks not available');
      }
      // By default no open shift: the wholesale tests check what cash does without one.
      await win.__DAWA_TEST_SEED_POS__({ openShift: shift });
      if (wholesale) await win.__DAWA_TEST_SEED_WHOLESALE__();
    },
    { wholesale: withWholesaleSeed, shift: openShift },
  );
}

async function openWholesale(page: Page): Promise<void> {
  await page.keyboard.press('Alt+w');
  await expect(page.getByTestId('wholesale-desk')).toBeVisible();
}

async function addCustomer(
  page: Page,
  name: string,
  opts: { creditLimit?: string } = {},
): Promise<void> {
  await page.getByTestId('ws-tab-customers').click();
  await page.getByTestId('ws-cust-name').fill(name);
  if (opts.creditLimit) await page.getByTestId('ws-cust-credit-limit').fill(opts.creditLimit);
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-saved')).toContainText(name);
}

async function setOwnerSetting(page: Page, testId: string, value: string): Promise<void> {
  await openWholesaleSettings(page);
  await page.getByTestId(testId).selectOption(value);
  // the value is persisted through a ledger op; wait for the UI to reflect it
  await expect(page.getByTestId(testId)).toHaveValue(value);
}

async function addToOrder(page: Page, text: string): Promise<void> {
  await page.getByTestId('ws-tab-invoice').click();
  const search = page.getByTestId('ws-search-input');
  await search.fill(text);
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.keyboard.press('Enter');
}

async function goOffline(context: BrowserContext): Promise<void> {
  await context.setOffline(true);
}

test('M07 wholesale desk: price list breaks, batch+expiry invoice, credit limit PIN, payment, return to quarantine - offline', async ({
  page,
  context,
}) => {
  const external = await guardExternalRequests(page);
  await boot(page);
  await goOffline(context);
  await openWholesale(page);

  // 1. B2B account: only the business name + credit limit. No licence, no TIN.
  await addCustomer(page, 'Kisenyi Pharmacy', { creditLimit: '20000' });

  // 2. Price list with quantity breaks, assigned to the customer
  await page.getByTestId('ws-tab-pricelists').click();
  await page.getByTestId('ws-pl-name').fill('Wholesale');
  await page.getByTestId('ws-pl-create').click();
  await page.getByTestId('ws-pl-search').fill('pcm');
  await page.getByTestId('ws-pl-hit').first().click();
  for (const [min, price] of [
    ['1', '2200'],
    ['5', '2000'],
  ] as const) {
    await page.getByTestId('ws-pl-minqty').fill(min);
    await page.getByTestId('ws-pl-price').fill(price);
    await page.getByTestId('ws-pl-add').click();
    await expect(
      page.getByTestId('ws-pl-items').getByText(`UGX ${Number(price).toLocaleString('en-UG')}`),
    ).toBeVisible();
  }
  await expect(page.getByTestId('ws-pl-items').locator('tbody tr')).toHaveCount(2);

  await page.getByTestId('ws-tab-customers').click();
  await page.getByRole('button', { name: 'Kisenyi Pharmacy' }).click();
  await page.getByTestId('ws-cust-pricelist').selectOption({ label: 'Wholesale' });
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-saved')).toBeVisible();

  // 3. Credit invoice: 5 strips hits the 5+ break (2,000 each)
  await page.getByTestId('ws-tab-invoice').click();
  await page.getByTestId('ws-customer-select').selectOption({ label: 'Kisenyi Pharmacy' });
  await addToOrder(page, '5*pcm');
  await expect(page.getByTestId('ws-total')).toHaveText('UGX 10,000');
  const batchLine = page.getByTestId('ws-line-batch').first();
  await expect(batchLine).toContainText('PCM-2028');
  await expect(batchLine).toContainText('12/2028');
  // compliance is off by default: no prompt of any kind
  await expect(page.getByTestId('ws-compliance-block')).toHaveCount(0);
  await expect(page.getByTestId('ws-compliance-warn')).toHaveCount(0);
  await expect(page.getByTestId('ws-signed-order')).toHaveCount(0);

  await page.getByTestId('ws-pay-credit').check();
  await expect(page.getByTestId('ws-credit-amount')).toContainText('UGX 10,000');
  await page.getByTestId('ws-issue-btn').click();

  // Invoice + delivery note carry batch and expiry on every line
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await expect(page.getByTestId('ws-doc-number')).toContainText('INV-');
  await expect(page.getByTestId('ws-doc-batch').first()).toHaveText('PCM-2028');
  await expect(page.getByTestId('ws-doc-expiry').first()).toHaveText('12/2028');
  await expect(page.getByTestId('ws-doc-total')).toHaveText('UGX 10,000');
  await expect(page.getByTestId('ws-doc-balance')).toContainText('UGX 10,000');
  await page.getByTestId('ws-doc-tab-delivery').click();
  await expect(page.getByTestId('ws-doc-number')).toContainText('DN-');
  await expect(page.getByTestId('ws-doc-batch').first()).toHaveText('PCM-2028');
  await page.getByTestId('ws-doc-close').click();

  // 4. Second credit invoice breaches the 20,000 limit -> manager PIN (default mode). A dispenser
  // may issue invoices but only REQUEST a credit override: the owner approves with their PIN.
  await seedUsers(page);
  await switchTo(page, DISPENSER.name, DISPENSER.pin);
  await expect(page.getByTestId('ws-order-row')).toHaveCount(0);
  await addToOrder(page, '1*coartem');
  await expect(page.getByTestId('ws-total')).toHaveText('UGX 15,000');
  await page.getByTestId('ws-pay-credit').check();
  await expect(page.getByTestId('ws-credit-limit-alert')).toBeVisible();
  await expect(page.getByTestId('ws-issue-btn')).toBeDisabled();
  await page.getByTestId('ws-credit-pin-btn').click();
  await page.getByTestId('approval-pin').fill('9999'); // a wrong PIN is refused
  await page.getByTestId('approval-submit').click();
  await expect(page.getByTestId('approval-error')).toContainText('Wrong PIN');
  await page.getByTestId('approval-pin').fill(OWNER.pin);
  await page.getByTestId('approval-submit').click();
  await expect(page.getByTestId('ws-issue-btn')).toBeEnabled();
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await page.getByTestId('ws-doc-close').click();
  await switchTo(page, OWNER.name, OWNER.pin);

  // 5. Receivables: balance, payment oldest-first, statement
  await page.getByTestId('ws-tab-receivables').click();
  await page.getByTestId('ws-recv-customer').selectOption({ label: 'Kisenyi Pharmacy' });
  await expect(page.getByTestId('ws-recv-balance')).toHaveText('UGX 25,000');
  await page.getByTestId('ws-pay-amount').fill('12000');
  // Cash goes into a till: with no open shift the screen says so instead of recording it
  // (final review A, item 8). Mobile money needs no shift.
  await page.getByTestId('ws-pay-submit').click();
  await expect(page.getByTestId('ws-pay-error')).toContainText('open shift');
  await page.getByTestId('ws-pay-method').selectOption('momo_mtn');
  await page.getByTestId('ws-pay-submit').click();
  await expect(page.getByTestId('ws-pay-notice')).toContainText('Payment recorded');
  await expect(page.getByTestId('ws-recv-balance')).toHaveText('UGX 13,000');
  await expect(page.getByTestId('ws-statement').locator('tbody tr')).toHaveCount(3);

  // 6. Return: reason required; goods go to quarantine; released after inspection
  await page.getByTestId('ws-tab-returns').click();
  await page.getByTestId('ws-ret-customer').selectOption({ label: 'Kisenyi Pharmacy' });
  await page.getByTestId('ws-ret-invoice').selectOption({ index: 2 }); // the Panadol invoice
  await page.getByTestId('ws-ret-qty').first().fill('1');
  // Q23: the screen says what the credit does. This invoice is on credit, so it reduces the debt
  // and there is nothing to pay back; the owner's default (pay back) is pre-selected.
  await expect(page.getByTestId('ws-ret-excess')).toHaveValue('pay_back');
  await expect(page.getByTestId('ws-ret-summary')).toContainText(
    'reduces what the invoice still owes',
  );
  await page.getByTestId('ws-ret-submit').click();
  await expect(page.getByTestId('ws-ret-error')).toContainText('reason is required');
  await page.getByTestId('ws-ret-reason').fill('Wrong strength ordered');
  // Q23: this invoice was paid at the desk, so the return is PAID BACK by default; cash comes out of
  // an open shift and there is none, so the screen says so instead of posting.
  await page.getByTestId('ws-ret-submit').click();
  await expect(page.getByTestId('ws-ret-error')).toContainText('open shift');
  // A per-return choice: keep the excess as credit on the account instead.
  await page.getByTestId('ws-ret-excess').selectOption('account_credit');
  await page.getByTestId('ws-ret-submit').click();
  await expect(page.getByTestId('ws-ret-notice')).toContainText('quarantine');
  await expect(page.getByTestId('ws-quarantine-list')).toContainText('Panadol');
  await page.getByTestId('ws-q-release').click();
  await expect(page.getByTestId('ws-quarantine-list')).toContainText('Nothing in quarantine');

  // 7. An in-progress wholesale order survives a restart and never leaks into retail parked carts
  await page.getByTestId('ws-tab-invoice').click();
  await addToOrder(page, '1*coartem');
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await page.keyboard.press('Alt+r');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await expect(page.getByText('Wholesale draft')).toHaveCount(0);
  await page.reload();
  await signInOwner(page);
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await expect(page.getByText(/undefined/)).toHaveCount(0);
  await openWholesale(page);
  await expect(page.getByTestId('ws-order-row')).toHaveCount(1);
  await expect(page.getByTestId('ws-order-row')).toContainText('Coartem');

  // 8. The retail POS is one key away and shares the same stock pool
  await page.keyboard.press('Alt+r');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();

  expect(external).toEqual([]);
});

test('M07 wholesale desk: compliance checks are opt-in, short-dated guard needs a reason', async ({
  page,
}) => {
  // These invoices are paid in cash at the desk: cash goes into this computer's open shift.
  await boot(page, true, true);
  await openWholesale(page);
  await addCustomer(page, 'Plain Clinic');

  // Default: a Class B item to an account with no licence and no TIN completes with no prompt.
  await addToOrder(page, '1*amoxyl forte');
  await expect(page.getByTestId('ws-total')).toHaveText('UGX 40,000');
  await expect(page.getByTestId('ws-compliance-block')).toHaveCount(0);
  await expect(page.getByTestId('ws-compliance-warn')).toHaveCount(0);
  await expect(page.getByTestId('ws-signed-order')).toHaveCount(0);
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await page.getByTestId('ws-doc-close').click();

  // Owner switches Class B to "require": blocked while there is no licence on file
  await setOwnerSetting(page, 'ws-set-licence-classB', 'require');
  await addToOrder(page, '1*amoxyl forte');
  await expect(page.getByTestId('ws-compliance-block')).toBeVisible();
  await expect(page.getByTestId('ws-issue-btn')).toBeDisabled();

  // "warn": one-key acknowledgement
  await setOwnerSetting(page, 'ws-set-licence-classB', 'warn');
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-compliance-warn')).toBeVisible();
  await expect(page.getByTestId('ws-issue-btn')).toBeDisabled();
  await page.getByTestId('ws-ack-warn').check();
  await expect(page.getByTestId('ws-issue-btn')).toBeEnabled();

  // checks off again + signed order "require": needs an order reference
  await setOwnerSetting(page, 'ws-set-licence-classB', 'off');
  await setOwnerSetting(page, 'ws-set-signed-order', 'require');
  await page.getByTestId('ws-tab-invoice').click();
  await expect(page.getByTestId('ws-compliance-block')).toHaveCount(0);
  await expect(page.getByTestId('ws-signed-order')).toBeVisible();
  await expect(page.getByTestId('ws-issue-btn')).toBeDisabled();
  await page.getByTestId('ws-signed-ref').fill('LPO-2026-0042');
  await expect(page.getByTestId('ws-issue-btn')).toBeEnabled();
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await page.getByTestId('ws-doc-close').click();

  // everything off again: silent
  await setOwnerSetting(page, 'ws-set-signed-order', 'off');
  await addToOrder(page, '2*amoxyl forte');
  await expect(page.getByTestId('ws-signed-order')).toHaveCount(0);

  // 2 boxes: only 1 long-dated box is left, so the 2nd comes from the short-dated batch
  await expect(page.getByTestId('ws-short-dated')).toBeVisible();
  await expect(page.getByTestId('ws-issue-btn')).toBeDisabled();
  await page.getByTestId('ws-short-reason').fill('Customer accepts short dating');
  await expect(page.getByTestId('ws-issue-btn')).toBeEnabled();
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-doc-batch').first()).toHaveText('AMF-LONG');
  await expect(page.getByTestId('ws-doc-batch').nth(1)).toHaveText('AMF-SHORT');
});

test('wholesale desk: a lower price needs a manager PIN, cash needs a shift on this computer, numbers are whole (R4)', async ({
  page,
}) => {
  await boot(page);
  await openWholesale(page);
  // R4-N2 on the customer form: a credit limit of "2.5" is refused, never saved as 2.
  await page.getByTestId('ws-tab-customers').click();
  await page.getByTestId('ws-cust-name').fill('Decimal Clinic');
  await page.getByTestId('ws-cust-credit-limit').fill('2.5');
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-error')).toContainText('whole UGX amount');
  await expect(page.getByTestId('ws-cust-saved')).toHaveCount(0);

  await seedUsers(page);
  // A dispenser may issue invoices but only ASK for a discount.
  await switchTo(page, DISPENSER.name, DISPENSER.pin);
  await addToOrder(page, '2*pcm');
  await expect(page.getByTestId('ws-total')).toHaveText('UGX 5,000');
  await expect(page.getByTestId('ws-price-pin-note')).toHaveCount(0);

  // R4-N2: "2.5" is not quietly read as 2: the box says so and the invoice waits.
  const qty = page.getByTestId('ws-qty-input');
  await qty.fill('2.5');
  await expect(qty).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByTestId('ws-blockers')).toContainText('whole numbers');
  await expect(page.getByTestId('ws-issue-btn')).toBeDisabled();
  await qty.fill('2');
  await expect(qty).toHaveAttribute('aria-invalid', 'false');
  await expect(page.getByTestId('ws-issue-btn')).toBeEnabled();

  // R4-M1: typing a lower unit price is a discount, so a manager PIN will be asked.
  await page.getByTestId('ws-price-input').fill('1500');
  await expect(page.getByTestId('ws-total')).toHaveText('UGX 3,000');
  await expect(page.getByTestId('ws-price-pin-note')).toBeVisible();

  // R4-M3: cash goes into a drawer; no shift is open on this computer, so it is refused.
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-error')).toContainText('open shift on this computer');
  await expect(page.getByTestId('approval-dialog')).toHaveCount(0);

  // Mobile money needs no drawer: the PIN is asked, and the owner approves the lower price.
  await page.getByTestId('ws-pay-method').selectOption('momo_mtn');
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('approval-dialog')).toContainText('lower than the usual price');
  await page.getByTestId('approval-approver').selectOption({ label: 'Olivia Owner (Owner)' });
  await page.getByTestId('approval-pin').fill(OWNER.pin);
  await page.getByTestId('approval-submit').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await expect(page.getByTestId('ws-doc-total')).toHaveText('UGX 3,000');
  await page.getByTestId('ws-doc-close').click();

  // With a shift open on this computer's till, cash at the usual price needs nothing more.
  await page.keyboard.press('Alt+r');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await openShiftOnPos(page);
  await openWholesale(page);
  await addToOrder(page, '1*pcm');
  await page.getByTestId('ws-pay-method').selectOption('cash');
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await expect(page.getByTestId('ws-doc-total')).toHaveText('UGX 2,500');
});

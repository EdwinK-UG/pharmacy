import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * Review R4-M2, R4-M4, R4-S5: a wholesale invoice and delivery note print (not a blank page), with
 * Kampala dates in dd/mm/yyyy, and can be opened and printed again later from Receivables. The
 * recovery-key sheet still prints on its own. Print is checked by emulating print media: what is
 * visible then is what goes on paper.
 */

async function boot(page: Page): Promise<void> {
  await openApp(page);
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('test seed hook not available');
    // The seeded till has an open shift on this computer.
    await win.__DAWA_TEST_SEED_POS__();
  });
}

/** Today's date in Kampala as dd/mm/yyyy, whatever the test machine's time zone. */
function kampalaToday(): string {
  const d = new Date(Date.now() + 3 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear())}`;
}

async function printed(page: Page, check: () => Promise<void>): Promise<void> {
  await page.emulateMedia({ media: 'print' });
  try {
    await check();
  } finally {
    await page.emulateMedia({ media: 'screen' });
  }
}

test('a wholesale invoice and delivery note print, in Kampala time, and can be printed again from Receivables', async ({
  page,
}) => {
  await boot(page);
  await page.keyboard.press('Alt+w');
  await expect(page.getByTestId('wholesale-desk')).toBeVisible();

  // An account customer, an invoice on credit.
  await page.getByTestId('ws-tab-customers').click();
  await page.getByTestId('ws-cust-name').fill('Print Test Clinic');
  await page.getByTestId('ws-cust-credit-limit').fill('1000000');
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-saved')).toContainText('Print Test Clinic');
  await page.getByTestId('ws-tab-invoice').click();
  await page.getByTestId('ws-customer-select').selectOption({ label: 'Print Test Clinic' });
  await page.getByTestId('ws-search-input').fill('3*pcm');
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByTestId('ws-pay-credit').check();
  await page.getByTestId('ws-issue-btn').click();

  const doc = page.getByTestId('ws-document');
  await expect(doc).toBeVisible();
  const number = (await page.getByTestId('ws-doc-number').textContent())?.trim() ?? '';
  expect(number).toMatch(/^INV-/);
  // R4-M2: on paper the document is there, and only the document (no buttons, no app around it).
  await printed(page, async () => {
    await expect(doc).toBeVisible();
    await expect(page.getByTestId('ws-doc-number')).toBeVisible();
    await expect(page.getByTestId('ws-doc-line').first()).toBeVisible();
    await expect(page.getByTestId('ws-doc-print')).toBeHidden();
    await expect(page.getByTestId('ws-tab-invoice')).toBeHidden();
  });
  // R4-M4: dd/mm/yyyy HH:mm, Kampala; the due date too.
  await expect(page.getByTestId('ws-doc-date')).toHaveText(
    new RegExp(`^${kampalaToday().replace(/\//g, '\\/')} \\d{2}:\\d{2}$`),
  );
  await expect(page.getByTestId('ws-doc-balance')).toContainText(/due \d{2}\/\d{2}\/\d{4}/);

  await page.getByTestId('ws-doc-tab-delivery').click();
  await printed(page, async () => {
    await expect(page.getByTestId('ws-doc-number')).toHaveText(/^DN-/);
    await expect(page.getByTestId('ws-doc-batch').first()).toBeVisible();
  });
  await page.getByTestId('ws-doc-close').click();
  await expect(doc).toHaveCount(0);

  // R4-S5: later, the same invoice opens again from Receivables, to view or print.
  await page.getByTestId('ws-tab-receivables').click();
  await page.getByTestId('ws-recv-customer').selectOption({ label: 'Print Test Clinic' });
  await page.getByTestId('ws-recv-view').first().click();
  await expect(doc).toBeVisible();
  await expect(page.getByTestId('ws-doc-number')).toHaveText(number);
  await expect(page.getByTestId('ws-doc-balance')).toContainText('On account UGX 7,500');
  await printed(page, async () => {
    await expect(doc).toBeVisible();
    await expect(page.getByTestId('ws-recv-customer')).toBeHidden();
  });
  await page.getByTestId('ws-doc-tab-delivery').click();
  await expect(page.getByTestId('ws-doc-number')).toHaveText(/^DN-/);
  await page.getByTestId('ws-doc-close').click();
  await expect(doc).toHaveCount(0);
  await expect(page.getByTestId('ws-recv-balance')).toHaveText('UGX 7,500');

  // With no document open, printing a screen prints the screen (nothing is blanked).
  await printed(page, async () => {
    await expect(page.getByTestId('ws-recv-balance')).toBeVisible();
  });
});

test('the recovery key sheet still prints on its own', async ({ page }) => {
  await page.addInitScript(() => {
    // Cheap Argon2 for the browser test only; the cost is stored in every backup header.
    (window as unknown as { __DAWA_TEST_KDF_COST__?: unknown }).__DAWA_TEST_KDF_COST__ = {
      m: 64,
      t: 1,
      p: 1,
    };
  });
  await openApp(page);
  await goTo(page, 'nav-backup');
  await page.getByTestId('bk-pass').fill('correct horse battery staple');
  await page.getByTestId('bk-pass2').fill('correct horse battery staple');
  await page.getByTestId('bk-create-keys').click();
  await expect(page.getByTestId('recovery-key-step')).toBeVisible();

  await printed(page, async () => {
    await expect(page.getByTestId('recovery-sheet')).toBeVisible();
    await expect(page.getByTestId('recovery-words')).toBeVisible();
    // the warning, the buttons and the app around the sheet stay off the paper
    await expect(page.getByTestId('loss-warning')).toBeHidden();
    await expect(page.getByTestId('recovery-print')).toBeHidden();
    await expect(page.getByTestId('recovery-continue')).toBeHidden();
  });
});

import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * T56: a walk-in cash invoice has no account to pick in Receivables, and is not open there once
 * paid. It still opens again from the "Recent invoices" list, to print the invoice or its delivery
 * note later.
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

test('a paid walk-in invoice opens again from Recent invoices to print', async ({ page }) => {
  await boot(page);
  await page.keyboard.press('Alt+w');
  await expect(page.getByTestId('wholesale-desk')).toBeVisible();

  // Walk-in, paid in cash (the defaults).
  await page.getByTestId('ws-tab-invoice').click();
  await page.getByTestId('ws-search-input').fill('2*pcm');
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByTestId('ws-issue-btn').click();
  const doc = page.getByTestId('ws-document');
  await expect(doc).toBeVisible();
  const number = (await page.getByTestId('ws-doc-number').textContent())?.trim() ?? '';
  expect(number).toMatch(/^INV-/);
  await page.getByTestId('ws-doc-close').click();
  await expect(doc).toHaveCount(0);

  // Later: Receivables, no customer picked, the invoice is at the top of the list.
  await page.getByTestId('ws-tab-receivables').click();
  const first = page.getByTestId('ws-recent-invoices').locator('tr').first();
  await expect(first).toContainText(number);
  await expect(first).toContainText('Walk-in');
  await expect(first).toContainText('paid');
  await first.getByTestId('ws-recent-view').click();
  await expect(doc).toBeVisible();
  await expect(page.getByTestId('ws-doc-number')).toHaveText(number);
  await page.getByTestId('ws-doc-tab-delivery').click();
  await expect(page.getByTestId('ws-doc-number')).toHaveText(/^DN-/);
  await page.getByTestId('ws-doc-close').click();
  await expect(page.getByTestId('ws-recent-invoices')).toBeVisible();
});

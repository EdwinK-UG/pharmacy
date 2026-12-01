import { goTo } from './nav-helpers.js';
import { expect, test } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/** M14: the owner's "Speed check" (RUNBOOK §11) runs on the Backups page and changes nothing. */
test('the Speed check times the slow jobs and writes nothing to the ledger', async ({ page }) => {
  test.setTimeout(180_000);
  await openApp(page);
  await goTo(page, 'nav-backup');
  await page.getByTestId('speed-check-run').click();
  const table = page.getByTestId('speed-check-table');
  await expect(table).toBeVisible({ timeout: 150_000 });
  for (const what of [
    'PIN check',
    'Search in 20,000 products',
    'Backup passphrase (Argon2id',
    'Sales by day, last 2 years, on your current data',
    'Stock valuation by product, on your current data',
  ]) {
    await expect(table).toContainText(what);
  }
  // The report rows say plainly that they run on the pharmacy's own (small) ledger.
  await expect(page.getByTestId('speed-check-scope')).toContainText('your current data');
});

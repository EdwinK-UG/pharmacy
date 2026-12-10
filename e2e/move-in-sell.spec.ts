import { writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { openApp, OWNER } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * Review R3-M5: on switch-over day the owner moves the old system in, goes to Sell and scans a
 * pack. The till's catalogue was loaded at start-up, before the import: it must be refreshed by
 * the move-in, so the imported products are found at once (no restart, no other edit needed).
 * Synthetic data only. (Apart from e2e/move-in.spec.ts, which another change is editing.)
 */

const BARCODE = '6009998887776';
const CSV = [
  'Product name,Form / type,Sell price,Barcode,Quantity,Expiry',
  `Zentavir 500mg Tabs,Tablet,1500,${BARCODE},20,2028-06-30`,
  'Aurolax Syrup 100ml,Syrup,4200,,6,2028-03-31',
].join('\n');

/** A real signed licence needs a recent file backup before a move-in. */
async function passBackupGate(page: Page, testInfo: TestInfo): Promise<void> {
  const step = page.getByTestId('move-in-step-before');
  await expect(step).toBeVisible();
  const continueBtn = step.getByTestId('move-in-continue-before');
  if (!(await continueBtn.isEnabled())) {
    const passInput = step.getByTestId('bk-pass');
    if (await passInput.isVisible()) {
      const passphrase = 'move in sell test passphrase';
      await passInput.fill(passphrase);
      await step.getByTestId('bk-pass2').fill(passphrase);
      await step.getByTestId('bk-create-keys').click();
      await step.getByTestId('recovery-saved').check();
      await step.getByTestId('recovery-continue').click();
    }
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      step.getByTestId('move-in-backup-now').click(),
    ]);
    await download.saveAs(testInfo.outputPath('move-in-pre-backup.dawabak'));
    await expect(step.getByTestId('move-in-backup-ok')).toBeVisible({ timeout: 20_000 });
  }
  await expect(continueBtn).toBeEnabled({ timeout: 20_000 });
  await continueBtn.click();
}

/** A keyboard-mode scanner: the code, then Enter, wherever the focus is. */
async function scan(page: Page, code: string): Promise<void> {
  await page.evaluate((barcode) => {
    for (const key of [...barcode, 'Enter']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
  }, code);
}

test('after a move-in, Sell finds the imported products at once, by search and by scan', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_KDF_COST__?: unknown }).__DAWA_TEST_KDF_COST__ = {
      m: 64,
      t: 1,
      p: 1,
    };
  });
  await openApp(page, '/');

  // The till is open first: its catalogue is loaded now, before anything is moved in.
  const search = page.getByTestId('pos-search-input');
  await expect(search).toBeVisible();
  await search.fill('Zentavir');
  await expect(page.getByTestId('pos-search-results')).not.toContainText('Zentavir');
  await search.fill('');

  // Move in from the old system's spreadsheet.
  await goTo(page, 'nav-backup');
  await page.getByTestId('move-in-open').click();
  await passBackupGate(page, testInfo);
  const csvPath = testInfo.outputPath('synthetic-old-system.csv');
  writeFileSync(csvPath, CSV);
  await expect(page.getByTestId('move-in-step-choose')).toBeVisible();
  await page.getByTestId('move-in-file-input').setInputFiles(csvPath);
  const mapping = page.getByTestId('move-in-step-mapping');
  const asOf = page.getByTestId('move-in-step-as-of');
  await expect(mapping.or(asOf)).toBeVisible({ timeout: 30_000 });
  if (await mapping.isVisible()) await page.getByTestId('move-in-apply-mapping').click();
  await expect(asOf).toBeVisible({ timeout: 30_000 });
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  await page
    .getByTestId('move-in-as-of-input')
    .fill(
      `${String(yesterday.getFullYear())}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}T18:00`,
    );
  await page.getByTestId('move-in-to-review').click();
  await expect(page.getByTestId('move-in-step-review')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('move-in-pin').fill(OWNER.pin);
  await page.getByTestId('move-in-start').click();
  const done = page.getByTestId('move-in-step-done');
  await expect(done).toBeVisible({ timeout: 90_000 });
  await expect(done).toContainText('Brought in 2 products');

  // Straight to Sell, no restart: the imported products are there.
  await page.getByTestId('move-in-close').click();
  await expect(page.getByTestId('move-in-wizard')).toHaveCount(0);
  await goTo(page, 'nav-retail-pos');
  await expect(search).toBeVisible();
  await search.fill('Zentavir');
  await expect(page.getByTestId('pos-search-results')).toContainText('Zentavir 500mg Tabs', {
    timeout: 15_000,
  });
  await search.fill('Aurolax');
  await expect(page.getByTestId('pos-search-results')).toContainText('Aurolax Syrup 100ml');
  await search.fill('');

  // A pack scanned at the counter is found, not "Barcode not found in catalogue".
  await scan(page, BARCODE);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 1,500');
  await expect(page.getByTestId('pos-safety-alert')).toHaveCount(0);
});

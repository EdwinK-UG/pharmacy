import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { openApp, OWNER } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const SMALL_SQL_FIXTURE = resolve(
  REPO_ROOT,
  'packages/ingest/test-fixtures/legacy/synthetic-layout-a-small.sql',
);
const requireFromIngest = createRequire(resolve(REPO_ROOT, 'packages/ingest/package.json'));
const XLSX = requireFromIngest('xlsx') as typeof import('xlsx');

async function createPreImportBackup(page: Page, testInfo: TestInfo): Promise<void> {
  const step = page.getByTestId('move-in-step-before');
  await expect(step).toBeVisible();
  // Judge the gate only once it has read when the last backup was made: until then it says
  // "Checking your last backup…" and offers neither key setup, "Back up now" nor Continue.
  await expect(step.getByTestId('move-in-backup-checking')).toHaveCount(0);
  const passInput = step.getByTestId('bk-pass');
  await expect(passInput).toBeVisible();
  await expect(step.getByTestId('move-in-continue-before')).toBeDisabled();
  const passphrase = 'move in test backup passphrase';
  await passInput.fill(passphrase);
  await step.getByTestId('bk-pass2').fill(passphrase);
  await step.getByTestId('bk-create-keys').click();
  await step.getByTestId('recovery-saved').check();
  await step.getByTestId('recovery-continue').click();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    step.getByTestId('move-in-backup-now').click(),
  ]);
  await download.saveAs(testInfo.outputPath('move-in-pre-backup.dawabak'));
}

async function continueWithRecentBackup(page: Page): Promise<void> {
  const step = page.getByTestId('move-in-step-before');
  await expect(step.getByTestId('move-in-backup-ok')).toBeVisible({ timeout: 20_000 });
  // The read has landed: the recent backup is shown as ready and "Back up now" is not offered.
  await expect(step.getByTestId('move-in-backup-checking')).toHaveCount(0);
  await expect(step.getByTestId('move-in-backup-now')).toHaveCount(0);
  const continueBtn = step.getByTestId('move-in-continue-before');
  await expect(continueBtn).toBeEnabled({ timeout: 20_000 });
  await continueBtn.click();
}

test('move in from synthetic layout-A SQL dump, verify imported product, and block re-import', async ({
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

  await goTo(page, 'nav-backup');
  await page.getByTestId('move-in-open').click();
  await createPreImportBackup(page, testInfo);
  await continueWithRecentBackup(page);

  await expect(page.getByTestId('move-in-step-choose')).toBeVisible();
  await page.getByTestId('move-in-file-input').setInputFiles(SMALL_SQL_FIXTURE);

  await expect(page.getByTestId('move-in-step-as-of')).toBeVisible({ timeout: 30_000 });
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const pastAsOf = `${String(yesterday.getFullYear())}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}T18:00`;
  await page.getByTestId('move-in-as-of-input').fill(pastAsOf);
  await page.getByTestId('move-in-to-review').click();

  await expect(page.getByTestId('move-in-step-review')).toBeVisible({ timeout: 30_000 });

  // Fix one missing-price product inline before unticking remaining blocking groups
  const priceGroup = page.getByTestId('move-in-group-no_selling_price');
  if (await priceGroup.isVisible()) {
    const firstPriceInput = priceGroup.locator('input[type="number"]').first();
    await firstPriceInput.fill('4500');
  }

  // Untick any remaining Needs-attention groups so import is unblocked
  const attentionPanel = page.getByTestId('move-in-attention-panel');
  for (let i = 0; i < 12; i++) {
    const untickBtn = attentionPanel
      .getByRole('button', { name: 'Untick all in this group' })
      .first();
    if (!(await untickBtn.isVisible())) break;
    await untickBtn.click();
  }

  await expect(page.getByTestId('move-in-pin')).toBeVisible();
  await page.getByTestId('move-in-pin').fill(OWNER.pin);
  await page.getByTestId('move-in-start').click();

  await expect(page.getByTestId('move-in-step-done')).toBeVisible({ timeout: 90_000 });
  await expect(page.getByTestId('move-in-step-done')).toContainText('All done');
  await expect(page.getByTestId('move-in-step-done')).toContainText(
    'Other devices will receive this over the next few minutes',
  );

  // Navigate to Products via the Done screen button and verify an imported product is present
  await page.getByTestId('move-in-spot-check').click();
  await expect(page.getByTestId('catalogue-list')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId('catalogue-item').first()).toBeVisible();

  // Reuse the backup and verify the exact same file is detected as already imported.
  await goTo(page, 'nav-backup');
  await page.getByTestId('move-in-open').click();
  await continueWithRecentBackup(page);
  await page.getByTestId('move-in-file-input').setInputFiles(SMALL_SQL_FIXTURE);
  await expect(page.getByTestId('move-in-already-imported')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('move-in-already-imported')).toContainText(
    'This file was already brought in',
  );
});

test('move in template .xlsx round-trip imports products, stock and suppliers', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_KDF_COST__?: unknown }).__DAWA_TEST_KDF_COST__ = {
      m: 64,
      t: 1,
      p: 1,
    };
  });
  await openApp(page, '/');

  await goTo(page, 'nav-backup');
  await page.getByTestId('move-in-open').click();
  await createPreImportBackup(page, testInfo);
  await continueWithRecentBackup(page);

  // Verify the template download works
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('move-in-download-template').click(),
  ]);
  expect(download.suggestedFilename()).toBe('Move-in template.xlsx');

  // Build a synthetic workbook matching the template columns
  const wb = XLSX.utils.book_new();
  const prodSheet = XLSX.utils.aoa_to_sheet([
    [
      'Product name',
      'Generic name',
      'Strength',
      'Form / type',
      'Kind',
      'Selling unit',
      'Sell price',
      'Wholesale price',
      'Barcode',
      'Shelf',
      'Batch number',
      'Expiry',
      'Quantity',
      'Cost price',
      'Supplier',
    ],
    [
      'Virexol 500mg Tabs',
      'Paracetamol',
      '500mg',
      'Tablet',
      'Medicine',
      'Strip',
      '3500',
      '2800',
      '',
      'A-1',
      'VX-2026-01',
      '31/12/2028',
      '25',
      '2100',
      'Synthetic Meds Wholesale',
    ],
    [
      'Aloe Care Lotion 200ml',
      '',
      '',
      'Cosmetic',
      'Cosmetic',
      'Bottle',
      '12000',
      '',
      '',
      'C-2',
      'AC-09',
      '',
      '10',
      '8500',
      'Synthetic Meds Wholesale',
    ],
  ]);
  const supSheet = XLSX.utils.aoa_to_sheet([
    ['Name', 'Phone', 'Email', 'Address', 'TIN'],
    ['Synthetic Meds Wholesale', '0700000111', '', 'Industrial Area, Kampala', ''],
  ]);
  XLSX.utils.book_append_sheet(wb, prodSheet, 'Products and stock');
  XLSX.utils.book_append_sheet(wb, supSheet, 'Suppliers');

  const xlsxPath = testInfo.outputPath('synthetic-template-upload.xlsx');
  XLSX.writeFile(wb, xlsxPath);

  await page.getByTestId('move-in-file-input').setInputFiles(xlsxPath);
  await expect(page.getByTestId('move-in-step-as-of')).toBeVisible({ timeout: 20_000 });
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  const pastAsOf = `${String(yesterday.getFullYear())}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}T18:00`;
  await page.getByTestId('move-in-as-of-input').fill(pastAsOf);
  await page.getByTestId('move-in-to-review').click();
  await expect(page.getByTestId('move-in-step-review')).toBeVisible({ timeout: 20_000 });

  await page.getByTestId('move-in-pin').fill(OWNER.pin);
  await page.getByTestId('move-in-start').click();

  await expect(page.getByTestId('move-in-step-done')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('move-in-step-done')).toContainText('Brought in 2 products');
  await expect(page.getByTestId('move-in-step-done')).toContainText('2 stock batches');
  await expect(page.getByTestId('move-in-step-done')).toContainText('1 suppliers');

  await page.getByTestId('move-in-spot-check').click();
  await expect(page.getByTestId('catalogue-list')).toContainText('Virexol 500mg Tabs');
  await expect(page.getByTestId('catalogue-list')).toContainText('Aloe Care Lotion 200ml');
});

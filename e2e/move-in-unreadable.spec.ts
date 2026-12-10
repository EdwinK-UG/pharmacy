import { writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { openApp, OWNER } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * Review R5-M1: a stock row whose quantity is not a bare number never vanishes on switch-over day.
 * "12 tabs" is read as 12; "1O" and "#VALUE!" are kept, the review says in plain words how many
 * rows could not be read, and the move-in waits until the owner types those quantities. Synthetic
 * data only. (Kept apart from e2e/move-in.spec.ts, which another change is editing.)
 */

const CSV = [
  'Product name,Form / type,Sell price,Quantity,Expiry',
  'Zentamol 500mg,Tablet,1000,12 tabs,2027-06-30',
  'Aurexol 250mg,Tablet,500,1O,2027-06-30',
  'Kovarin Syrup,Syrup,3000,#VALUE!,2027-06-30',
].join('\n');

async function passBackupGate(page: Page, testInfo: TestInfo): Promise<void> {
  const step = page.getByTestId('move-in-step-before');
  await expect(step).toBeVisible();
  const continueBtn = step.getByTestId('move-in-continue-before');
  if (await continueBtn.isEnabled()) {
    await continueBtn.click();
    return;
  }
  // A real signed licence needs a recent file backup first.
  const passInput = step.getByTestId('bk-pass');
  if (await passInput.isVisible()) {
    const passphrase = 'move in unreadable test passphrase';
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
  await expect(continueBtn).toBeEnabled({ timeout: 20_000 });
  await continueBtn.click();
}

test('rows whose quantity could not be read are shown, and wait for the owner to type them', async ({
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
  await passBackupGate(page, testInfo);

  const csvPath = testInfo.outputPath('synthetic-stock.csv');
  writeFileSync(csvPath, CSV);
  await expect(page.getByTestId('move-in-step-choose')).toBeVisible();
  await page.getByTestId('move-in-file-input').setInputFiles(csvPath);

  // A plain spreadsheet may ask to confirm its columns first.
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

  // In plain words, and the rows are in Needs attention with what was in the cell.
  await expect(page.getByTestId('move-in-unreadable-rows')).toHaveText(
    '2 rows could not be read: type the quantity, or leave them out.',
  );
  const group = page.getByTestId('move-in-group-unreadable_quantity');
  await expect(group).toBeVisible();
  await expect(group).toContainText('Quantity could not be read');
  await expect(group).toContainText('Qty in the file: "1O"');
  await expect(group).toContainText('Qty in the file: "#VALUE!"');

  // The owner types the real quantities: nothing is left waiting.
  const boxes = group.locator('[data-testid^="move-in-fix-qty-"]');
  await expect(boxes).toHaveCount(2);
  // a row leaves the group as soon as its quantity is typed
  await boxes.first().fill('10');
  await expect(boxes).toHaveCount(1);
  await boxes.first().fill('4');
  await expect(page.getByTestId('move-in-group-unreadable_quantity')).toHaveCount(0);

  await page.getByTestId('move-in-pin').fill(OWNER.pin);
  await page.getByTestId('move-in-start').click();
  const done = page.getByTestId('move-in-step-done');
  await expect(done).toBeVisible({ timeout: 90_000 });
  await expect(done).toContainText('Brought in 3 products');
  await expect(done).toContainText('3 stock batches');
});

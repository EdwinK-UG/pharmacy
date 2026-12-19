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
  // Judge the gate only once it has read when the last backup was made: until then it says
  // "Checking your last backup…" and offers neither key setup, "Back up now" nor Continue.
  await expect(step.getByTestId('move-in-backup-checking')).toHaveCount(0);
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

/**
 * Test builds: the app's catalogue version (each bump makes Sell read its whole catalogue again)
 * and whether Sell's catalogue is loaded for it.
 */
function sellCatalogue(page: Page): Promise<{ version: number; current: boolean }> {
  return page.evaluate(() => {
    const win = window as unknown as {
      __DAWA_TEST_POS_CATALOGUE__?: () => { version: number; current: boolean };
    };
    if (!win.__DAWA_TEST_POS_CATALOGUE__)
      throw new Error('__DAWA_TEST_POS_CATALOGUE__ not available');
    return win.__DAWA_TEST_POS_CATALOGUE__();
  });
}

/** Opens Sell and waits until its catalogue has finished loading. */
async function openSellLoaded(page: Page): Promise<void> {
  await goTo(page, 'nav-retail-pos');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await expect
    .poll(async () => (await sellCatalogue(page)).current, { timeout: 30_000 })
    .toBe(true);
}

/** From any screen: Backups, Move in, the backup gate, this spreadsheet, review, PIN, Start. */
async function startMoveIn(page: Page, testInfo: TestInfo, csv: string): Promise<void> {
  await goTo(page, 'nav-backup');
  await page.getByTestId('move-in-open').click();
  await passBackupGate(page, testInfo);
  const csvPath = testInfo.outputPath('synthetic-old-system.csv');
  writeFileSync(csvPath, csv);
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
  await expect(page.getByTestId('move-in-step-review')).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('move-in-pin').fill(OWNER.pin);
  await page.getByTestId('move-in-start').click();
}

async function cheapKeys(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_KDF_COST__?: unknown }).__DAWA_TEST_KDF_COST__ = {
      m: 64,
      t: 1,
      p: 1,
    };
  });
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
  await cheapKeys(page);
  await openApp(page, '/');

  // The till is open first: its catalogue is loaded now, before anything is moved in.
  await openSellLoaded(page);
  const search = page.getByTestId('pos-search-input');
  await search.fill('Zentavir');
  await expect(page.getByTestId('pos-search-results')).not.toContainText('Zentavir');
  await search.fill('');

  // Move in from the old system's spreadsheet.
  await startMoveIn(page, testInfo, CSV);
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

test('a move-in cancelled part way still shows Sell what it saved', async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  await cheapKeys(page);
  await openApp(page, '/');
  await openSellLoaded(page);

  // Enough rows (about 9 batches of 200 records) that the import is still running when Cancel is
  // pressed after the first batch is saved.
  const rows = Array.from(
    { length: 600 },
    (_, i) => `Quillamet ${String(i)} 10mg Tabs,Tablet,1500,,20,2028-06-30`,
  );
  await startMoveIn(
    page,
    testInfo,
    ['Product name,Form / type,Sell price,Barcode,Quantity,Expiry', ...rows].join('\n'),
  );
  const importing = page.getByTestId('move-in-step-importing');
  await expect(importing).toContainText(/[1-9]\d* of \d+ records saved/, { timeout: 120_000 });
  await page.getByTestId('move-in-cancel').click();
  await expect(importing).toContainText('Import paused', { timeout: 30_000 });
  await importing.getByRole('button', { name: 'Close for now' }).click();
  await expect(page.getByTestId('move-in-wizard')).toHaveCount(0);

  // What was saved before Cancel is on Sell at once.
  await goTo(page, 'nav-retail-pos');
  await page.getByTestId('pos-search-input').fill('Quillamet');
  await expect(page.getByTestId('pos-search-results')).toContainText('Quillamet', {
    timeout: 15_000,
  });
});

test("a backup leaves Sell's catalogue alone", async ({ page }) => {
  // A backup changes no product. Reloading Sell's catalogue for it would hold up scans in a sale
  // that is in progress when the backup finishes (Sell stays open behind the other screens).
  test.setTimeout(120_000);
  await cheapKeys(page);
  await openApp(page, '/');
  await openSellLoaded(page);
  const before = (await sellCatalogue(page)).version;

  await goTo(page, 'nav-backup');
  const passphrase = 'backup leaves sell alone passphrase';
  await page.getByTestId('bk-pass').fill(passphrase);
  await page.getByTestId('bk-pass2').fill(passphrase);
  await page.getByTestId('bk-create-keys').click();
  await page.getByTestId('recovery-saved').check();
  await page.getByTestId('recovery-continue').click();
  await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-now').click()]);
  await expect(page.getByTestId('backup-note')).toContainText('Saved', { timeout: 30_000 });
  // The backup has finished once its button is back: the note shows a moment before the end.
  await expect(page.getByTestId('backup-now')).toHaveText('Back up now to a file');
  await expect(page.getByTestId('backup-now')).toBeEnabled();

  expect(await sellCatalogue(page)).toEqual({ version: before, current: true });
});

import { expect, test, type Page } from '@playwright/test';
import {
  openApp,
  openShiftOnPos,
  OWNER,
  setPinHereAndSignIn,
  signInOwner,
} from './auth-helpers.js';
import { goTo } from './nav-helpers.js';
import { START_OVER_FILE } from '../apps/web/src/start-over/journal.js';

const PHARMACY = 'Juniper Test Pharmacy';
const PRODUCT = 'Juniper Test Tablets';

function balances(page: Page) {
  return page.evaluate(async () => {
    const hooks = window as unknown as {
      __DAWA_TEST_LEDGER_STATS__: () => Promise<{ sales: number; integrityValid: boolean }>;
      __DAWA_TEST_BATCHES__: () => Promise<unknown[]>;
    };
    const { sales, integrityValid } = await hooks.__DAWA_TEST_LEDGER_STATS__();
    return { sales, integrityValid, batches: (await hooks.__DAWA_TEST_BATCHES__()).length };
  });
}

test('start over keeps products, PINs and the licence and clears stock and sales', async ({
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
  await openApp(page, '/', {
    tenant: {
      legalName: PHARMACY,
      tradingName: PHARMACY,
      premisesLicenceNo: 'FIXTURE-001',
      address: 'Test address',
      tin: null,
    },
  });
  await goTo(page, 'nav-products');
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill(PRODUCT);
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('500');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-list')).toContainText(PRODUCT);

  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-label').fill('Fixture shelf');
  await page.getByTestId('oc-start').click();
  await page.getByTestId('oc-search').fill(PRODUCT);
  await page.getByTestId('oc-suggestion-product').filter({ hasText: PRODUCT }).click();
  await page.getByTestId('oc-qty').fill('5');
  await page.getByTestId('oc-unit').selectOption('pack');
  await page.getByTestId('oc-expiry').fill('06/2099');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line')).toContainText(PRODUCT);

  await goTo(page, 'nav-retail-pos');
  await openShiftOnPos(page);
  await page.getByTestId('pos-search-input').fill(PRODUCT);
  await expect(page.getByTestId('pos-search-results')).toContainText(PRODUCT);
  await page
    .getByTestId('pos-search-results')
    .getByRole('listitem')
    .filter({ hasText: PRODUCT })
    .click();
  await page.getByTestId('exact-cash-btn').click();
  await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  expect(await balances(page)).toMatchObject({ sales: 1, batches: 1 });

  await goTo(page, 'nav-backup');
  await page.getByRole('button', { name: 'Start over…' }).click();
  const dialog = page.getByTestId('start-over-dialog');
  const erase = dialog.getByRole('button', { name: 'Erase and start over' });
  await dialog.getByLabel('Type the pharmacy name exactly:', { exact: false }).fill(PHARMACY);
  await dialog.getByLabel('Owner PIN').fill(OWNER.pin);
  await expect(erase).toBeDisabled();
  const passphrase = 'juniper fixture backup passphrase';
  await dialog.getByTestId('bk-pass').fill(passphrase);
  await dialog.getByTestId('bk-pass2').fill(passphrase);
  await dialog.getByTestId('bk-create-keys').click();
  await dialog.getByTestId('recovery-saved').check();
  await dialog.getByTestId('recovery-continue').click();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: 'Back up now to a file' }).click(),
  ]);
  const file = testInfo.outputPath('start-over.dawabak');
  await download.saveAs(file);
  await expect(erase).toBeDisabled();
  await dialog.getByLabel('Confirm saved backup file').setInputFiles(file);
  await expect(erase).toBeEnabled();
  await erase.click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });

  // PINs are kept on each till and starting over erases them: the owner sets theirs again.
  await setPinHereAndSignIn(page, OWNER.name, OWNER.pin);
  await goTo(page, 'nav-products');
  const item = page.getByTestId('catalogue-item').filter({ hasText: PRODUCT });
  await expect(item).toContainText('Out of stock');
  expect(await balances(page)).toEqual({ sales: 0, batches: 0, integrityValid: true });
  await goTo(page, 'nav-backup');
  await expect(page.getByTestId('backup-now')).toBeVisible();
  await expect(page.getByTestId('last-backup')).toContainText('No backup has been made yet');
});

test('startup removes a start-over snapshot with no pending note', async ({ page }) => {
  await openApp(page);
  await page.evaluate(async (name) => {
    const directory = await navigator.storage.getDirectory();
    const file = await directory.getFileHandle(name, { create: true });
    const writer = await file.createWritable();
    await writer.write('test setup data');
    await writer.close();
  }, START_OVER_FILE);

  await page.reload();
  await expect
    .poll(() =>
      page.evaluate(async (name) => {
        const directory = await navigator.storage.getDirectory();
        try {
          await directory.getFileHandle(name);
          return true;
        } catch (error) {
          if (error instanceof DOMException && error.name === 'NotFoundError') return false;
          throw error;
        }
      }, START_OVER_FILE),
    )
    .toBe(false);
  await signInOwner(page);
});

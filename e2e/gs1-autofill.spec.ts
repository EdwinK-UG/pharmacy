import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * P2b-1: a scanned GS1 DataMatrix fills the batch and expiry of the line it is counted or received
 * on, marked "from the pack code" and still editable. A serial (AI 21) is never a batch.
 * Panadol (GTIN 06161100123456) is seeded by __DAWA_TEST_SEED_POS__.
 */

const GS = '\u001d';
// Real-format strings. USB wedge: leading ]d2 and FNC1 (GS) between variable-length fields.
const WEDGE_WITH_SERIAL = `]d201061611001234561728063010B24017${GS}21SN0099887`;
// A camera decoder returns the data without the symbology identifier, same FNC1 separators.
const CAMERA_PLAIN = `010616110012345617271100${'10'}CAM-55${GS}2100123`;
const PRINTED_FORM = '(01)06161100123456(17)290200(10)PF-1(21)777';
// A scanner that drops FNC1: serial, expiry and batch run together (review R5-S6).
const NO_SEPARATORS = '0106161100123456' + '21SN0099887' + '17280630' + '10B24017';

async function seed(page: Page): Promise<void> {
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
}

async function openCount(page: Page): Promise<void> {
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();
  await expect(page.getByTestId('oc-search')).toBeVisible();
}

test('count screen: a scanned GS1 pack fills batch and expiry (wedge, camera and printed forms), never the serial', async ({
  page,
}) => {
  await seed(page);
  await openCount(page);

  // USB wedge: the string is typed into the box, then Enter.
  await page.getByTestId('oc-search').fill(WEDGE_WITH_SERIAL);
  await page.getByTestId('oc-search').press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('B24017');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('06/2028');
  await expect(page.getByTestId('oc-batch-from-pack')).toBeVisible();
  await expect(page.getByTestId('oc-expiry-from-pack')).toBeVisible();
  await expect(page.getByTestId('oc-batch')).not.toHaveValue(/SN0099887/);

  // Still editable; editing removes the mark for that field only.
  await page.getByTestId('oc-batch').fill('B24018');
  await expect(page.getByTestId('oc-batch-from-pack')).toHaveCount(0);
  await expect(page.getByTestId('oc-expiry-from-pack')).toBeVisible();

  // Save the line: the typed batch and the scanned expiry are what is counted.
  await page.getByTestId('oc-qty').fill('2');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line').first()).toContainText('batch B24018');
  await expect(page.getByTestId('oc-line').first()).toContainText('exp 06/2028');

  // Second pack, day 00 means the end of the month; no ]d2 prefix.
  await page.getByTestId('oc-search').fill(CAMERA_PLAIN);
  await page.getByTestId('oc-search').press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('CAM-55');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('11/2027');
  await page.getByRole('button', { name: 'Pick another item' }).click();

  // Printed (AI) form, with a leap-year end of month.
  await page.getByTestId('oc-search').fill(PRINTED_FORM);
  await page.getByTestId('oc-search').press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('PF-1');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('02/2029');
  await page.getByRole('button', { name: 'Pick another item' }).click();

  // A plain barcode fills nothing and shows no mark.
  await page.getByTestId('oc-search').fill('6161100123456');
  await page.getByTestId('oc-search').press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('');
  await expect(page.getByTestId('oc-batch-from-pack')).toHaveCount(0);
});

test('count screen: a serial with no batch leaves the batch empty', async ({ page }) => {
  await seed(page);
  await openCount(page);
  await page.getByTestId('oc-search').fill(`0106161100123456172806302155512${GS}`);
  await page.getByTestId('oc-search').press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('');
  await expect(page.getByTestId('oc-batch-from-pack')).toHaveCount(0);
  await expect(page.getByTestId('oc-expiry')).toHaveValue('06/2028');
});

test('count screen: a scanner that drops the separators still fills batch and expiry, marked "check it"', async ({
  page,
}) => {
  await seed(page);
  await openCount(page);
  // Serial, expiry and batch run together with no FNC1 between them (review R5-S6).
  await page
    .getByTestId('oc-search')
    .fill('0106161100123456' + '21SN0099887' + '17280630' + '10B24017');
  await page.getByTestId('oc-search').press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('B24017');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('06/2028');
  await expect(page.getByTestId('oc-batch-from-pack')).toHaveText('from the pack code: check it');
  await expect(page.getByTestId('oc-expiry-from-pack')).toHaveText('from the pack code: check it');
});

test('receive: a scanned GS1 pack fills the blank batch and expiry of its line, marked from the pack code', async ({
  page,
}) => {
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('');

  await page.getByTestId('grn-scan-tick').fill(WEDGE_WITH_SERIAL);
  await page.getByTestId('grn-scan-tick').press('Enter');
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('B24017');
  await expect(page.getByTestId('grn-line-expiry-0')).toHaveValue('2028-06-30');
  await expect(page.getByTestId('grn-line-batch-frompack-0')).toBeVisible();
  await expect(page.getByTestId('grn-line-expiry-frompack-0')).toBeVisible();

  await page.getByTestId('grn-line-batch-0').fill('B24099');
  await expect(page.getByTestId('grn-line-batch-frompack-0')).toHaveCount(0);
  await expect(page.getByTestId('grn-line-expiry-frompack-0')).toBeVisible();
});

test('receive: a scanner that drops the separators still fills batch and expiry, marked "check it"', async ({
  page,
}) => {
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  // Serial, expiry and batch run together with no FNC1 between them (review R5-S6).
  await page.getByTestId('grn-scan-tick').fill(NO_SEPARATORS);
  await page.getByTestId('grn-scan-tick').press('Enter');
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('B24017');
  await expect(page.getByTestId('grn-line-expiry-0')).toHaveValue('2028-06-30');
  await expect(page.getByTestId('grn-line-batch-frompack-0')).toHaveText(
    'from the pack code: check it',
  );
  await expect(page.getByTestId('grn-line-expiry-frompack-0')).toHaveText(
    'from the pack code: check it',
  );
});

test('sell: a scanner that drops the separators still blocks an expired pack, and says the date was a guess', async ({
  page,
}) => {
  await seed(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('0106161100123456' + '21SN0099887' + '17250131' + '10EXP-LOT');
  await search.press('Enter');
  const alert = page.getByTestId('pos-safety-alert');
  await expect(alert).toContainText('SAFETY BLOCK');
  await expect(alert).toContainText('the expiry date was worked out by a guess');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
});

test('count screen: a real wedge sends FNC1 as Ctrl+], so the serial never becomes the batch; the exact expiry day is kept', async ({
  page,
}) => {
  await seed(page);
  await openCount(page);
  const search = page.getByTestId('oc-search');
  await search.click();
  // The way a USB scanner types: characters, then Ctrl+] for FNC1, then the serial, then Enter.
  await page.keyboard.type('01061611001234561728061510B24017');
  await page.keyboard.press('Control+BracketRight');
  await page.keyboard.type('21SN0099887');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('oc-batch')).toHaveValue('B24017');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('15/06/2028');
  await page.getByTestId('oc-qty').fill('1');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line').first()).toContainText('batch B24017');
  expect(
    await page.evaluate(() =>
      (
        window as unknown as { __DAWA_TEST_BATCHES__: () => Promise<{ expiryDate: string }[]> }
      ).__DAWA_TEST_BATCHES__(),
    ),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ batchNo: 'B24017', expiryDate: '2028-06-15' }),
    ]),
  );
});

import { devices, expect, test, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openApp } from './auth-helpers.js';

/**
 * Counting with phones (P1d): the computer makes a count pack, a phone (Pixel viewport, no licence,
 * offline) counts three lines including an unknown barcode and sends a count file, and the computer
 * reviews and imports it. The same file is refused the second time.
 */

const dir = mkdtempSync(join(tmpdir(), 'dawa-phone-count-'));

async function addProduct(page: Page, brand: string, price: string, barcode: string) {
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill(brand);
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('500');
  await page.getByTestId('qa-price').fill(price);
  await page.getByTestId('qa-barcode').fill(barcode);
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-list')).toContainText(brand);
}

test('phone count: pack out, count on a phone offline, count file back, review, import once', async ({
  page,
  browser,
}) => {
  // ---- computer: two products, then "Count with phones" ----------------------------------------
  await openApp(page);
  await page.getByTestId('nav-products').click();
  await addProduct(page, 'Panadol Extra', '2500', '6161100123456');
  await addProduct(page, 'Zincovit', '4000', '6161100123999');
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('pc-open-export').click();
  await expect(page.getByTestId('pc-export-url')).toHaveText(/\/\?count=phone$/);
  await expect(page.getByTestId('pc-export-once')).toContainText('Open it once with internet');
  await expect(page.getByTestId('pc-export-qr').locator('svg')).toBeVisible();
  const [packDownload] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('pc-export-save').click(),
  ]);
  const packPath = join(dir, packDownload.suggestedFilename());
  await packDownload.saveAs(packPath);
  expect(packDownload.suggestedFilename()).toMatch(
    /^count-pack-\d{4}-\d{2}-\d{2}\.dawapack\.json$/,
  );

  // ---- phone: a separate browser profile, a phone screen, NO licence ----------------------------
  const phoneCtx = await browser.newContext({
    ...devices['Pixel 7'],
    baseURL: 'http://127.0.0.1:4173',
  });
  const phone = await phoneCtx.newPage();
  const external: string[] = [];
  await phone.route('**/*', (route) => {
    const url = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)|data:|blob:)/.test(url)) return route.continue();
    external.push(url);
    return route.abort();
  });
  await phone.goto('/?count=phone');
  await expect(phone.getByTestId('phone-count')).toBeVisible({ timeout: 30_000 });
  // No licence screen, no sign-in, nothing to sell with.
  await expect(phone.getByTestId('fr-name')).toHaveCount(0);
  await expect(phone.locator('[data-testid^="nav-"]')).toHaveCount(0);
  await expect(phone.getByText(/cannot sell, print receipts or change prices/)).toBeVisible();
  // The home-screen icon must open the counting page, not the whole app.
  await expect(phone.locator('link[rel="manifest"]')).toHaveAttribute('href', '/count.webmanifest');
  const manifest = (await (await phone.request.get('/count.webmanifest')).json()) as {
    start_url: string;
    id: string;
  };
  expect(manifest).toMatchObject({ start_url: '/?count=phone', id: '/?count=phone' });
  // Both manifests carry real icons (192, 512 and maskable), so "Add to Home screen" installs an app.
  const main = (await (await phone.request.get('/manifest.webmanifest')).json()) as {
    icons: Array<{ src: string; sizes: string; purpose?: string }>;
  };
  for (const m of [main, manifest as unknown as typeof main]) {
    expect(m.icons.map((i) => `${i.sizes}/${i.purpose}`)).toEqual([
      '192x192/any',
      '512x512/any',
      '512x512/maskable',
    ]);
    for (const icon of m.icons) {
      const res = await phone.request.get(icon.src);
      expect(res.status()).toBe(200);
      expect(res.headers()['content-type']).toContain('image/png');
    }
  }
  await phone.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
  });

  await phone.getByTestId('pc-pack-file').setInputFiles(packPath);
  await expect(phone.getByTestId('pc-pack-status')).toContainText('Loaded: 2 products');
  await phone.getByTestId('pc-start').click();
  await expect(phone.getByTestId('pc-error')).toContainText('Type your name');
  await phone.getByTestId('pc-counter').fill('Grace');
  await phone.getByTestId('pc-section').fill('Shelf A');
  await phone.getByTestId('pc-start').click();
  await expect(phone.getByTestId('pc-who')).toContainText('Grace · Shelf A');

  await phoneCtx.setOffline(true); // from here on, no signal in the back store

  // Line 1: a GS1 pack code: the product is found by its barcode and batch and expiry fill in.
  await phone.getByTestId('pc-search').fill('(01)06161100123456(17)280630(10)B-100(21)777');
  await phone.getByTestId('pc-search').press('Enter');
  await expect(phone.getByTestId('pc-form')).toContainText('Panadol Extra');
  await expect(phone.getByTestId('oc-expiry')).toHaveValue('06/2028');
  await expect(phone.getByTestId('oc-batch')).toHaveValue('B-100');
  await expect(phone.getByTestId('oc-batch-from-pack')).toBeVisible();
  await phone.getByTestId('oc-qty').fill('3');
  await phone.getByTestId('oc-unit').selectOption({ index: 0 });
  await phone.getByTestId('pc-save').click();
  await expect(phone.getByTestId('pc-line')).toHaveCount(1);

  // Line 2: by name; an expired pack is counted, with a note.
  await phone.getByTestId('pc-search').fill('zinco');
  await phone.getByTestId('pc-suggestion-product').first().click();
  await phone.getByTestId('oc-qty').fill('5');
  await phone.getByTestId('pc-save').click();
  await expect(phone.getByTestId('pc-error')).toContainText('Expiry is required');
  await phone.getByTestId('oc-expiry').fill('01/2020');
  await expect(phone.getByTestId('oc-expired-note')).toBeVisible();
  await phone.getByTestId('pc-save').click();
  await expect(phone.getByTestId('pc-line')).toHaveCount(2);

  // Line 3: a barcode that is not in the pack becomes a "new item" line with a typed name.
  await phone.getByTestId('pc-search').fill('6000000000017');
  await phone.getByTestId('pc-search').press('Enter');
  await expect(phone.getByTestId('pc-notice')).toContainText('recorded as a new item');
  await phone.getByTestId('pc-new-name').fill('Mystery Syrup');
  await phone.getByTestId('oc-qty').fill('2');
  await phone.getByTestId('oc-expiry').fill('03/2029');
  await phone.getByTestId('pc-save').click();
  await expect(phone.getByTestId('pc-line')).toHaveCount(3);
  await expect(phone.getByTestId('pc-new-badge')).toHaveCount(1);

  // Everything survives a reload, offline.
  await phone.reload();
  await expect(phone.getByTestId('pc-line')).toHaveCount(3);
  await expect(phone.getByTestId('pc-who')).toContainText('Grace · Shelf A');

  const [countDownload] = await Promise.all([
    phone.waitForEvent('download'),
    phone.getByTestId('pc-send').click(),
  ]);
  expect(countDownload.suggestedFilename()).toMatch(/^count-shelf-a-grace-.*\.dawacount\.json$/);
  const countPath = join(dir, countDownload.suggestedFilename());
  await countDownload.saveAs(countPath);
  expect(external).toEqual([]);
  // After a send nothing is unsent, and the new-section warning says so; a later change is unsent again.
  const asked: string[] = [];
  phone.on('dialog', (d) => {
    asked.push(d.message());
    void d.dismiss();
  });
  // Deleting a line that was already sent asks first and says how to correct the computer.
  await phone.getByTestId('pc-delete').first().click();
  expect(asked[0]).toContain('already sent');
  expect(asked[0]).toContain('stock adjustment');
  await expect(phone.getByTestId('pc-line')).toHaveCount(3);
  await phone.getByTestId('pc-new-section').click();
  await phone.getByTestId('pc-edit').first().click();
  await phone.getByTestId('oc-qty').fill('7');
  await phone.getByTestId('pc-save').click();
  await phone.getByTestId('pc-new-section').click();
  expect(asked[1]).toContain('The lines already sent are removed');
  expect(asked[2]).toContain('1 line has not been sent');
  await expect(phone.getByTestId('pc-line')).toHaveCount(3);
  await phoneCtx.close();

  // ---- computer: review, create the new item, import -------------------------------------------
  await page.getByTestId('pc-open-import').click();
  await page.getByTestId('pc-import-file').setInputFiles(countPath);
  await expect(page.getByTestId('pc-import-summary')).toContainText('Grace');
  const rows = page.getByTestId('pc-import-row');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Panadol Extra');
  await expect(rows.nth(1)).toContainText('Zincovit');
  await expect(rows.nth(1).getByTestId('pc-flag-expired')).toBeVisible();
  await expect(rows.nth(2)).toContainText('Mystery Syrup');
  await expect(rows.nth(2).getByTestId('pc-flag-new_item')).toBeVisible();
  await expect(rows.nth(2).getByTestId('pc-import-accept')).not.toBeChecked();

  await rows.nth(2).getByTestId('pc-import-create').click();
  await expect(page.getByTestId('qa-brand')).toHaveValue('Mystery Syrup');
  await expect(page.getByTestId('qa-barcode')).toHaveValue('6000000000017');
  await page.getByTestId('qa-price').fill('1500');
  await page.getByTestId('qa-submit').click();
  await expect(rows.nth(2).getByTestId('pc-flag-new_item')).toHaveCount(0);
  await expect(rows.nth(2).getByTestId('pc-import-accept')).toBeChecked();

  await expect(page.getByTestId('pc-import-go')).toHaveText('Import 3 lines');
  await page.getByTestId('pc-import-go').click();
  await expect(page.getByTestId('pc-import-result')).toContainText('Imported 3 lines');

  const batches = await page.evaluate(() =>
    (
      window as unknown as {
        __DAWA_TEST_BATCHES__: () => Promise<
          Array<{ batchNo: string; qtyBase: number; expiryDate: string }>
        >;
      }
    ).__DAWA_TEST_BATCHES__(),
  );
  const byExpiry = Object.fromEntries(batches.map((b) => [b.expiryDate, b]));
  expect(byExpiry['2028-06-30']).toMatchObject({ batchNo: 'B-100' });
  expect(byExpiry['2020-01-31']).toBeDefined();
  expect(byExpiry['2029-03-31']).toBeDefined();
  expect(batches).toHaveLength(3);

  // The same file a second time is refused, and nothing doubles.
  await page.getByRole('button', { name: 'Import another file' }).click();
  await page.getByTestId('pc-import-file').setInputFiles(countPath);
  await expect(page.getByTestId('pc-import-error')).toContainText('already imported');
  await page.getByTestId('pc-import-close').click();
  await page.getByTestId('pc-open-import').click();
  await page.getByTestId('pc-import-file').setInputFiles(countPath);
  await expect(page.getByTestId('pc-import-error')).toContainText('already imported');
});

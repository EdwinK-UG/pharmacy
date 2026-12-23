import { expect, test, type Page } from '@playwright/test';
import {
  openApp,
  seedUsers,
  signIn,
  signInOwner,
  STOCK_CLERK,
  CASHIER,
  switchTo,
} from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/** Pilot onboarding (P1): the drug dictionary, the opening stock count, in-store barcodes and no-batch invoices. */

interface Printed {
  kind: string;
  html: string;
}

/** Nothing may leave the machine: any request to another host fails the test. */
async function blockExternal(page: Page): Promise<string[]> {
  const external: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)|data:|blob:)/.test(url)) return route.continue();
    external.push(url);
    return route.abort();
  });
  return external;
}

const printed = (page: Page): Promise<Printed[]> =>
  page.evaluate(() => (window as unknown as { __dawaPrinted?: Printed[] }).__dawaPrinted ?? []);

test('opening count: pick from the NDA dictionary, create inline, count with no batch, survive a restart, edit, delete, finish', async ({
  page,
  context,
}) => {
  const external = await blockExternal(page);
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
  });
  await context.setOffline(true); // the dictionary is bundled: no network is needed

  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await expect(page.getByTestId('opening-count')).toBeVisible();

  // Work shelf by shelf, with an optional label.
  await page.getByTestId('oc-label').fill('Shelf A');
  await page.getByTestId('oc-start').click();
  await expect(page.getByTestId('oc-active-section')).toHaveText('Shelf A');

  // Search the NDA register: Diamide is not in the catalogue, so it is offered as new.
  await page.getByTestId('oc-search').fill('diamide');
  const suggestion = page.getByTestId('oc-suggestion-nda').first();
  await expect(suggestion).toContainText('Diamide');
  await expect(suggestion).toContainText('NDA/MAL/HDP/0006');
  await suggestion.click();

  // Quick Add opens prefilled from the register; the person confirms and sets the price.
  await expect(page.getByTestId('qa-nda-chip')).toContainText('NDA/MAL/HDP/0006');
  await expect(page.getByTestId('qa-brand')).toHaveValue('Diamide');
  await expect(page.getByTestId('qa-form')).toHaveValue('tablet');
  await expect(page.getByTestId('qa-base-qty')).toHaveValue('120');
  await expect(page.getByTestId('qa-strip-qty')).toHaveValue('12');
  await expect(page.getByTestId('qa-mfr')).toHaveValue('Hovid Berhad');
  await expect(page.getByTestId('qa-price')).toHaveValue(''); // never prefilled
  await page.getByTestId('qa-price').fill('12000');
  await page.getByTestId('qa-submit').click();

  // The new product goes straight into the count form.
  const form = page.getByTestId('oc-form');
  await expect(form).toContainText('Diamide');
  await page.getByTestId('oc-qty').fill('2');
  await page.getByTestId('oc-unit').selectOption('pack');
  // Expiry is required.
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-error')).toContainText('Expiry is required');
  await page.getByTestId('oc-expiry').fill('06/2028');
  await page.getByTestId('oc-save').click();

  const line = page.getByTestId('oc-line').first();
  await expect(line).toContainText('Diamide');
  await expect(line).toContainText('2 pack');
  await expect(line).toContainText('exp 06/2028');
  await expect(page.getByTestId('oc-auto-badge')).toBeVisible(); // no batch typed: flagged automatic
  expect(
    await page.evaluate(() =>
      (
        window as unknown as { __DAWA_TEST_BATCHES__: () => Promise<unknown[]> }
      ).__DAWA_TEST_BATCHES__(),
    ),
  ).toEqual([
    {
      batchNo: expect.stringMatching(/^NB-OPEN-\d{8}-1$/),
      batchAuto: true,
      qtyBase: 240,
      expiryDate: '2028-06-30',
    },
  ]);

  // A restart in the middle of the count loses nothing: the section and its lines come from the ledger.
  await page.reload();
  await signInOwner(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await expect(page.getByTestId('oc-active-section')).toHaveText('Shelf A');
  await expect(page.getByTestId('oc-line')).toHaveCount(1);

  // Edit before the section is finished.
  await page.getByTestId('oc-edit').click();
  await expect(page.getByTestId('oc-qty')).toHaveValue('2');
  // A saved count belongs to its unit, even if this session did not dictate it.
  await page.getByTestId('oc-unit').selectOption('strip');
  await expect(page.getByTestId('oc-qty')).toHaveValue('');
  await page.getByTestId('oc-unit').selectOption('pack');
  await page.getByTestId('oc-qty').fill('3');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line')).toHaveCount(1);
  await expect(page.getByTestId('oc-line').first()).toContainText('3 pack');

  // Delete, then count it again with a real batch number.
  await page.getByTestId('oc-delete').click();
  await expect(page.getByTestId('oc-empty')).toBeVisible();
  await page.getByTestId('oc-search').fill('diamide');
  await page.getByTestId('oc-suggestion-product').first().click();
  await expect(page.getByTestId('oc-double-warning')).toHaveCount(0);
  await page.getByTestId('oc-qty').fill('1');
  await page.getByTestId('oc-unit').selectOption('pack');
  await page.getByTestId('oc-expiry').fill('07/2028');
  await page.getByTestId('oc-batch').fill('HV-778');
  await page.getByTestId('oc-cost').fill('9000');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line')).toHaveCount(1);
  await expect(page.getByTestId('oc-line').first()).toContainText('batch HV-778');
  await expect(page.getByTestId('oc-auto-badge')).toHaveCount(0);

  // The same product again warns before it is double counted.
  await page.getByTestId('oc-search').fill('diamide');
  await page.getByTestId('oc-suggestion-product').first().click();
  await expect(page.getByTestId('oc-double-warning')).toContainText(
    'Already counted: 1 pack in Shelf A',
  );
  await page.getByRole('button', { name: 'Pick another item' }).click();

  // Finish the section: it closes, and Products shows the stock.
  await page.getByTestId('oc-finish-section').click();
  await expect(page.getByTestId('oc-sections')).toBeVisible();
  await expect(page.getByTestId('oc-finished-list')).toBeAttached();
  await page.getByTestId('oc-close').click();
  await expect(page.getByTestId('catalogue-list')).toContainText('120 on hand');

  expect(external).toEqual([]);
});

test('in-store barcodes: make one for a product, give them to all, print stickers and the scan book', async ({
  page,
}) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('dawa.print.capture', 'html');
  });
  const external = await blockExternal(page);
  await openApp(page);
  await page.getByTestId('nav-products').click();

  for (const [name, price] of [
    ['Zinc Sulphate', '1500'],
    ['Cough Linctus', '4000'],
    ['Vitamin C Chewable', '2500'],
  ] as const) {
    await page.getByTestId('quick-add-product-btn').click();
    await page.getByTestId('qa-brand').fill(name);
    await page.getByTestId('qa-price').fill(price);
    await page.getByTestId('qa-submit').click();
    await expect(page.getByTestId('qa-brand')).toHaveCount(0);
  }
  await expect(page.getByTestId('item-no-barcode')).toHaveCount(3);

  // One product: its "…" menu.
  const zinc = page.getByTestId('catalogue-item').filter({ hasText: 'Zinc Sulphate' });
  await zinc.getByTestId('item-more').click();
  await page.getByTestId('item-make-barcode').click();
  const code = (await zinc.getByTestId('item-barcode').textContent()) ?? '';
  expect(code).toMatch(/^2\d{12}$/); // GS1 restricted circulation (20 to 29)
  await expect(zinc).toContainText('in-store');
  await expect(page.getByTestId('item-no-barcode')).toHaveCount(2);

  // Searching by the scanned code finds the product, and by name still works.
  await page.getByTestId('products-search').fill(code);
  await expect(page.getByTestId('catalogue-item')).toHaveCount(1);
  await expect(page.getByTestId('catalogue-item')).toContainText('Zinc Sulphate');
  await page.getByTestId('products-search').fill('linctus');
  await expect(page.getByTestId('catalogue-item')).toContainText('Cough Linctus');
  await page.getByTestId('products-search').fill('');

  // All the rest at once, behind the "…" menu, after a confirmation.
  await page.getByTestId('products-more').click();
  await page.getByTestId('menu-assign-all').click();
  await expect(page.getByTestId('assign-all-confirm')).toContainText('2 products have no barcode');
  await page.getByTestId('assign-all-go').click();
  await expect(page.getByTestId('assign-all-done')).toContainText(
    '2 products now have an in-store barcode',
  );
  await expect(page.getByTestId('item-no-barcode')).toHaveCount(0);
  const codes = await page.getByTestId('item-barcode').allTextContents();
  expect(codes).toHaveLength(3);
  expect(new Set(codes).size).toBe(3);
  for (const c of codes) expect(c).toMatch(/^2\d{12}$/);

  // Stickers for the products just given a barcode (label printer path; here the browser fallback, captured).
  await page.getByTestId('print-new-stickers').click();
  await expect(page.getByTestId('sticker-job')).toContainText('printed');
  const stickers = (await printed(page)).filter((p) => p.kind === 'sticker');
  expect(stickers).toHaveLength(1);
  expect(stickers[0]?.html.match(/class="sticker"/g)).toHaveLength(2);
  expect(stickers[0]?.html).toContain('<svg');
  for (const c of codes.filter((x) => x !== code))
    expect(stickers[0]?.html).toContain(`data-code="${c}"`);

  // The A4 scan book: every in-store barcode, alphabetical, with its name.
  await page.getByTestId('products-more').click();
  await page.getByTestId('menu-print-scanbook').click();
  await expect
    .poll(async () => (await printed(page)).filter((p) => p.kind === 'scanbook').length)
    .toBe(1);
  const book = (await printed(page)).find((p) => p.kind === 'scanbook');
  expect(book?.html).toContain('size: A4 portrait');
  expect(book?.html.match(/class="cell"/g)).toHaveLength(3);
  for (const c of codes) expect(book?.html).toContain(`data-code="${c}"`);
  expect(book?.html.indexOf('Cough Linctus')).toBeLessThan(
    book?.html.indexOf('Zinc Sulphate') ?? 0,
  );

  // A single sticker from one product's menu.
  await zinc.getByTestId('item-more').click();
  await page.getByTestId('item-print-sticker').click();
  await expect
    .poll(async () => (await printed(page)).filter((p) => p.kind === 'sticker').length)
    .toBe(2);

  expect(external).toEqual([]);
});

test('roles: a stock clerk may count the opening stock, a cashier may not', async ({ page }) => {
  await openApp(page);
  await seedUsers(page);
  await switchTo(page, STOCK_CLERK.name, STOCK_CLERK.pin);
  await page.getByTestId('nav-products').click();
  await expect(page.getByTestId('count-opening-stock-btn')).toBeVisible();
  await page.getByTestId('count-opening-stock-btn').click();
  await expect(page.getByTestId('oc-start')).toBeVisible();

  await page.getByTestId('session-switch').click();
  await signIn(page, CASHIER.name, CASHIER.pin);
  await page.getByTestId('nav-products').click();
  await expect(page.getByTestId('quick-add-product-btn')).toBeVisible();
  await expect(page.getByTestId('count-opening-stock-btn')).toHaveCount(0);
  await goTo(page, 'nav-products');
});

test('receiving: a line with no batch on the invoice says how to fix it, then posts with a flagged automatic batch', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill('Kampala Pharma Distributors');
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Kampala Pharma Distributors');
  await page.getByTestId('grn-invoice-no').fill('INV-NB-1');

  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-0').getByPlaceholder('Item description').fill('PANADOL 500MG');
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-line-expiry-0').fill('08/2028');
  await page.getByTestId('grn-line-verify-0').check();

  // No batch anywhere: BLOCKED, and the message says what to do.
  const panel = page.getByTestId('grn-validation-panel');
  await expect(panel).toContainText('batch number is required');
  await expect(panel).toContainText('scan the pack');
  await expect(panel).toContainText('No batch on invoice');
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();

  // Mark the line: the block becomes a flagged warning, and the expiry is still required.
  await page.getByTestId('grn-line-nobatch-0').check();
  await expect(panel).toContainText('automatic batch id');
  await expect(panel).toContainText('A recall cannot find an automatic batch by number');
  await expect(page.getByTestId('grn-line-autobatch-0')).toContainText('auto id when posted');
  await expect(page.getByTestId('grn-post-btn')).toBeEnabled();
  await page.getByTestId('grn-line-expiry-0').fill('');
  await expect(panel).toContainText('valid expiry date is required');
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();
  await page.getByTestId('grn-line-expiry-0').fill('08/2028');

  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
  const batches = await page.evaluate(() =>
    (
      window as unknown as {
        __DAWA_TEST_BATCHES__: () => Promise<Array<{ batchNo: string; batchAuto: boolean }>>;
      }
    ).__DAWA_TEST_BATCHES__(),
  );
  const auto = batches.filter((b) => b.batchAuto);
  expect(auto).toHaveLength(1);
  expect(auto[0]?.batchNo).toMatch(/^NB-KAMP-\d{8}-1$/);
  // The seeded, typed batches are not flagged.
  expect(batches.filter((b) => !b.batchAuto).length).toBeGreaterThan(0);
});

test('non-medicines: built-in item list, no generic or dose fields, optional expiry, counted, received and sold with no dose row', async ({
  page,
}) => {
  const external = await blockExternal(page);
  await openApp(page);
  await page.getByTestId('nav-products').click();

  // Quick Add: "cannula" offers the built-in list only (a consumable is never matched to a drug).
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('cannula');
  await expect(page.getByTestId('non-drug-suggestion').first()).toContainText('IV cannula');
  await expect(page.getByTestId('non-drug-suggestion').first()).toContainText(
    'Common non-drug item',
  );
  await expect(page.getByTestId('nda-suggestion')).toHaveCount(0);
  await page.getByTestId('non-drug-suggestion').filter({ hasText: '22G' }).click();

  await expect(page.getByTestId('qa-nondrug-chip')).toBeVisible();
  await expect(page.getByTestId('qa-brand')).toHaveValue('IV cannula 22G');
  await expect(page.getByTestId('qa-kind')).toHaveValue('medical_device_consumable');
  // No generic, strength, dose form or class for a non-medicine; no invented pack size.
  for (const id of ['qa-generic', 'qa-form', 'qa-strength', 'qa-class']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await expect(page.getByTestId('qa-base-unit')).toHaveValue('piece');
  await expect(page.getByTestId('qa-base-qty')).toHaveValue('');
  await page.getByTestId('qa-price').fill('50000');
  await page.getByTestId('qa-base-qty').fill('50');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('qa-brand')).toHaveCount(0);
  const row = page.getByTestId('catalogue-item').filter({ hasText: 'IV cannula 22G' });
  await expect(row).toContainText('Medical device / consumable');
  await expect(row).toContainText('UGX 50,000');

  // Count it: the expiry is optional ("No expiry on it"); a medicine would still need one.
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-label').fill('Back store');
  await page.getByTestId('oc-start').click();
  await page.getByTestId('oc-search').fill('cannula');
  await page.getByTestId('oc-suggestion-product').first().click();
  await page.getByTestId('oc-qty').fill('3');
  await page.getByTestId('oc-unit').selectOption('pack');
  await page.getByTestId('oc-no-expiry').check();
  await expect(page.getByTestId('oc-expiry')).toBeDisabled();
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line').first()).toContainText('No expiry');
  const batches = await page.evaluate(() =>
    (
      window as unknown as {
        __DAWA_TEST_BATCHES__: () => Promise<Array<{ expiryDate: string; qtyBase: number }>>;
      }
    ).__DAWA_TEST_BATCHES__(),
  );
  expect(batches).toEqual([expect.objectContaining({ expiryDate: '9999-12-31', qtyBase: 150 })]);

  // The built-in list also offers new items inside the count, marked as such.
  await page.getByTestId('oc-search').fill('gloves');
  await expect(page.getByTestId('oc-suggestion-nondrug').first()).toContainText(
    'common non-drug item',
  );
  await expect(page.getByTestId('oc-suggestion-nda')).toHaveCount(0);

  // Sell it: the till shows it with no dose row, and no expiry.
  await page.getByTestId('nav-retail-pos').click();
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill('cannula');
    await expect(page.getByTestId('pos-search-results')).toContainText('IV cannula 22G', {
      timeout: 1_000,
    });
  }).toPass({ timeout: 15_000 });
  await page.keyboard.press('Enter');
  const lines = page.getByTestId('pos-cart-lines');
  await expect(lines).toContainText('IV cannula 22G');
  await expect(lines).toContainText('No expiry');
  await expect(page.getByPlaceholder('Dose e.g. 1x3x5')).toHaveCount(0);

  expect(external).toEqual([]);
});

test('non-medicines: Receive offers "No expiry" only for an item that is not a medicine', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  // A non-medicine in the catalogue.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('glove');
  await page.getByTestId('non-drug-suggestion').filter({ hasText: 'Examination gloves' }).click();
  await page.getByTestId('qa-base-qty').fill('100');
  await page.getByTestId('qa-price').fill('20000');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('qa-brand')).toHaveCount(0);

  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill('Kampala Pharma Distributors');
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Kampala Pharma Distributors');
  await page.getByTestId('grn-invoice-no').fill('INV-GL-1');

  // A medicine line: no "No expiry" tick is offered, and the expiry stays required.
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-line-batch-0').fill('PCM-9');
  await expect(page.getByTestId('grn-line-noexpiry-0')).toHaveCount(0);
  await expect(page.getByTestId('grn-validation-panel')).toContainText(
    'valid expiry date is required',
  );

  // The gloves line: tick "No expiry", with a batch, and it posts.
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-1').selectOption({ label: 'Examination gloves' });
  await page.getByTestId('grn-line-batch-1').fill('GL-1');
  await page.getByTestId('grn-line-noexpiry-1').check();
  // Re-matching never leaves a dead end: match the line to a medicine and the tick is cleared, the
  // expiry box can be typed in again and a medicine's expiry is required; then back to the gloves.
  await expect(page.getByTestId('grn-line-expiry-1')).toBeDisabled();
  await page.getByTestId('grn-line-product-1').selectOption('prod-e2e-pcm');
  await expect(page.getByTestId('grn-line-noexpiry-1')).toHaveCount(0);
  await expect(page.getByTestId('grn-line-expiry-1')).toBeEnabled();
  await page.getByTestId('grn-line-product-1').selectOption({ label: 'Examination gloves' });
  await expect(page.getByTestId('grn-line-noexpiry-1')).not.toBeChecked();
  await page.getByTestId('grn-line-noexpiry-1').check();
  await page.getByTestId('grn-line-expiry-0').fill('08/2028');
  await page.getByTestId('grn-line-verify-0').check();
  await page.getByTestId('grn-line-verify-1').check();
  await expect(page.getByTestId('grn-validation-panel')).toHaveCount(0);
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
  const batches = await page.evaluate(() =>
    (
      window as unknown as {
        __DAWA_TEST_BATCHES__: () => Promise<Array<{ batchNo: string; expiryDate: string }>>;
      }
    ).__DAWA_TEST_BATCHES__(),
  );
  expect(batches.find((b) => b.batchNo === 'GL-1')?.expiryDate).toBe('9999-12-31');
  expect(batches.find((b) => b.batchNo === 'PCM-9')?.expiryDate).toBe('2028-08-31');
});

test('Quick Add refuses an empty selling price (a product must not silently sell for 0)', async ({
  page,
}) => {
  await openApp(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Zinc Sulphate');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByRole('alert')).toContainText('Enter the selling price');
  await expect(page.getByTestId('qa-brand')).toBeVisible();
  await page.getByTestId('qa-price').fill('0');
  await page.getByTestId('qa-submit').click(); // an explicit 0 is allowed
  await expect(page.getByTestId('qa-brand')).toHaveCount(0);
});

test('the dictionary also holds the herbal lists and registrations no longer in the current register', async ({
  page,
}) => {
  const external = await blockExternal(page);
  await openApp(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-label').fill('Shelf H');
  await page.getByTestId('oc-start').click();

  // An older-list registration is still offered, with a small note, never hidden.
  await page.getByTestId('oc-search').fill('clopixol acuphase');
  const old = page.getByTestId('oc-suggestion-nda').first();
  await expect(old).toContainText('NDA/MAL/HDP/0051');
  await expect(old.getByTestId('nda-not-current')).toContainText('Not in the current NDA register');

  // A local traditional herbal (a different number format, no generic name or strength).
  await page.getByTestId('oc-search').fill('samona herbal soap');
  const herbal = page.getByTestId('oc-suggestion-nda').first();
  await expect(herbal).toContainText('HDA094');
  await expect(herbal).toContainText('NDA local traditional herbal');
  await expect(herbal.getByTestId('nda-not-current')).toHaveCount(0);
  await herbal.click();
  await expect(page.getByTestId('qa-nda-chip')).toContainText('HDA094');
  await expect(page.getByTestId('qa-brand')).toHaveValue('Samona Herbal Soap');
  await expect(page.getByTestId('qa-price')).toHaveValue('');
  expect(external).toEqual([]);
});

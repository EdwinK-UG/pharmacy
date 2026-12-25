import { expect, test, type Page } from '@playwright/test';
import { openApp, openShiftOnPos, signInOwner, waitForSearchReady } from './auth-helpers.js';

/**
 * Final review B (item 3 regression): the POS catalogue lives for the whole session, so stock taken
 * on the wholesale desk (the same stock pool) must reach it when the cashier goes back to the till,
 * without a reload. Otherwise FEFO allocates a batch that is gone and the sale is refused.
 */
test('stock taken by a wholesale invoice shows on the retail POS at once, and the sale after it works', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (o?: { openShift?: boolean }) => Promise<void>;
    };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('seed hook missing');
    // the till opens its own shift below, through the screen
    await win.__DAWA_TEST_SEED_POS__({ openShift: false });
  });
  const search = page.getByTestId('pos-search-input');
  const results = page.getByTestId('pos-search-results');
  const onHand = async (): Promise<number> => {
    let n = Number.NaN;
    await expect(async () => {
      await search.fill('');
      await expect(results).toBeEmpty();
      await search.fill('pcm');
      // The hits come from a worker, after the typing. Wait for them: typing again drops them.
      await expect(results).toContainText(/tablets? in stock/, { timeout: 5_000 });
      const text = (await results.textContent()) ?? '';
      const m = /([\d,]+) tablets? in stock/.exec(text);
      expect(m).not.toBeNull();
      n = Number(m?.[1].replaceAll(',', ''));
    }).toPass({ timeout: 20_000 });
    await search.fill('');
    return n;
  };
  const before = await onHand();
  expect(before).toBeGreaterThan(50);
  // the till has an open shift for the whole test
  await openShiftOnPos(page);

  // wholesale: a credit invoice for 5 strips of the same product (no reload anywhere)
  await page.keyboard.press('Alt+w');
  await expect(page.getByTestId('wholesale-desk')).toBeVisible();
  await page.getByTestId('ws-tab-customers').click();
  await page.getByTestId('ws-cust-name').fill('Kisenyi Pharmacy');
  await page.getByTestId('ws-cust-credit-limit').fill('1000000');
  await page.getByTestId('ws-cust-save').click();
  await expect(page.getByTestId('ws-cust-saved')).toContainText('Kisenyi Pharmacy');
  await page.getByTestId('ws-tab-invoice').click();
  await page.getByTestId('ws-customer-select').selectOption({ label: 'Kisenyi Pharmacy' });
  await page.getByTestId('ws-search-input').fill('5*pcm');
  await expect(page.getByTestId('ws-search-hits')).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByTestId('ws-pay-credit').check();
  await page.getByTestId('ws-issue-btn').click();
  await expect(page.getByTestId('ws-document')).toBeVisible();
  await page.getByTestId('ws-doc-close').click();

  // back to the till: the shelf shows what is really left
  await page.keyboard.press('Alt+r');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await expect.poll(onHand, { timeout: 15_000 }).toBe(before - 50);

  // and a sale of the same product goes through (no stale batch, no refusal). The cashier scans
  // and pays as fast as they can after coming back: the till may still be reading the shift, and
  // must then wait (never offer to open a second shift while one is open).
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(async () => {
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed', {
      timeout: 2_000,
    });
  }).toPass({ timeout: 20_000 });
  await expect(page.getByTestId('pos-safety-alert')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Shift & Z-Report' })).toHaveCount(0);
});

test('returning to the till right after a wholesale invoice never offers a second shift', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (o?: { openShift?: boolean }) => Promise<void>;
    };
    await win.__DAWA_TEST_SEED_POS__?.({ openShift: false });
  });
  await openShiftOnPos(page);
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press('Alt+w');
    await expect(page.getByTestId('wholesale-desk')).toBeVisible();
    await page.keyboard.press('Alt+r');
    // straight onto a payment attempt, as fast as the keyboard goes
    await page.getByTestId('pos-search-input').fill('pcm');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500'); // the cart is not empty
    await expect(async () => {
      await page.keyboard.press('F9');
      await expect(page.getByTestId('pos-status-banner')).toContainText('completed', {
        timeout: 2_000,
      });
    }).toPass({ timeout: 20_000 });
    await expect(page.getByRole('dialog', { name: 'Shift & Z-Report' })).toHaveCount(0);
    await expect(page.getByTestId('shift-zreport-btn')).toContainText('Shift Open');
  }
});

test('the first scan after a receiving price change waits for the updated Sell catalogue', async ({
  page,
}) => {
  // Hold a search-index rebuild after the ledger change, so this always exercises the overlap.
  await page.addInitScript(() => {
    const controls = window as Window & {
      holdPosBuild?: boolean;
      releasePosBuild?: () => void;
    };
    Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
      apply(post, worker: Worker, args: [{ kind?: string }, ...unknown[]]) {
        if (controls.holdPosBuild && args[0]?.kind === 'build') {
          controls.releasePosBuild = () => {
            controls.holdPosBuild = false;
            Reflect.apply(post, worker, args);
          };
          return;
        }
        return Reflect.apply(post, worker, args);
      },
    });
  });
  await openApp(page);
  const barcode = '2000000000008';
  const product = 'Test Syrup';
  const supplier = 'Test Receiving Supplier';
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill(product);
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('125');
  await page.getByTestId('qa-form').selectOption('syrup');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-barcode').fill(barcode);
  await page.getByTestId('qa-submit').click();
  const item = page.getByTestId('catalogue-item').filter({ hasText: product });
  await expect(item).toContainText('UGX 2,500');

  async function receive(invoice: string, qty: string, cost: string, changePrice = false) {
    await page.getByTestId('nav-receiving').click();
    await page.getByTestId('grn-invoice-no').fill(invoice);
    await page.getByTestId('grn-add-line-btn').click();
    await page.getByTestId('grn-line-product-0').selectOption({
      label: `${product} 125mg (Paracetamol)`,
    });
    await page.getByTestId('grn-line-batch-0').fill(invoice);
    await page.getByTestId('grn-line-expiry-0').fill('08/2035');
    await page.getByTitle('Invoiced qty', { exact: true }).fill(qty);
    await page.locator('[data-cell="cost"] input').fill(cost);
    if (changePrice) await page.getByRole('checkbox', { name: 'Update sell price' }).check();
    await page.getByTestId('grn-line-verify-0').check();
    await page.getByTestId('grn-post-btn').click();
    await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
  }

  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill(supplier);
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText(supplier);
  await receive('TEST-RECEIPT-1', '8', '1000');

  await page.getByTestId('nav-retail-pos').click();
  const search = page.getByTestId('pos-search-input');
  const results = page.getByTestId('pos-search-results');
  await search.fill(product);
  await expect(results).toContainText('8 bottles in stock');
  await expect(results).toContainText('UGX 2,500');

  await receive('TEST-RECEIPT-2', '4', '3000', true);
  await page.getByTestId('nav-products').click();
  await expect(item).toContainText('12 on hand');
  await expect(item).toContainText('UGX 3,800');

  await page.evaluate(() => {
    (window as Window & { holdPosBuild?: boolean }).holdPosBuild = true;
  });
  await page.getByTestId('nav-retail-pos').click();
  await expect
    .poll(() =>
      page.evaluate(() => !!(window as Window & { releasePosBuild?: () => void }).releasePosBuild),
    )
    .toBe(true);

  // A keyboard-mode scanner sends the barcode followed by Enter, even outside the search field.
  await page.evaluate((code) => {
    for (const key of [...code, 'Enter']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
  }, barcode);
  const cart = page.getByTestId('cart-total');
  await expect(cart).toHaveText('UGX 0');
  await page.evaluate(() => {
    (window as Window & { releasePosBuild?: () => void }).releasePosBuild?.();
  });
  await expect(cart).toHaveText('UGX 3,800');

  await page.getByRole('button', { name: 'Decrease quantity' }).click();
  await search.fill(product);
  await expect(results).toContainText('12 bottles in stock');
  await expect(results).toContainText('UGX 3,800');
  await search.press('Enter');
  await expect(cart).toHaveText('UGX 3,800');
});

async function scanBarcode(page: Page, code: string): Promise<void> {
  await page.evaluate((barcode) => {
    for (const key of [...barcode, 'Enter']) {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    }
  }, code);
}

test('pending scans keep checkout and parking on the same cart, and none is dropped (R3-M4)', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const controls = window as Window & {
      holdPosBuild?: boolean;
      releasePosBuild?: () => void;
    };
    Worker.prototype.postMessage = new Proxy(Worker.prototype.postMessage, {
      apply(post, worker: Worker, args: [{ kind?: string }, ...unknown[]]) {
        if (controls.holdPosBuild && args[0]?.kind === 'build') {
          controls.releasePosBuild = () => {
            controls.holdPosBuild = false;
            Reflect.apply(post, worker, args);
          };
          return;
        }
        return Reflect.apply(post, worker, args);
      },
    });
  });
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as Window & { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  await expect(page.getByTestId('shift-zreport-btn')).toContainText('Shift Open');
  const search = page.getByTestId('pos-search-input');
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  const barcode = '6161100123456';
  const cart = page.getByTestId('cart-total');
  await scanBarcode(page, barcode);
  await expect(cart).toHaveText('UGX 2,500');

  await page.evaluate(() => {
    (window as Window & { holdPosBuild?: boolean }).holdPosBuild = true;
  });
  await page.keyboard.press('Alt+n');
  await page.getByTestId('qa-brand').fill('Fictitious Refresh Syrup');
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('125');
  await page.getByTestId('qa-form').selectOption('syrup');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('qa-submit')).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => !!(window as Window & { releasePosBuild?: () => void }).releasePosBuild),
    )
    .toBe(true);

  // Two scans while the catalogue is read again: both wait for it, in order. The second used to be
  // thrown away with a rescan reminder (review R3-M4).
  await scanBarcode(page, barcode);
  await scanBarcode(page, barcode);
  const reminder = page.getByTestId('pos-rescan-reminder');
  for (const key of ['F9', 'F4']) {
    await page.keyboard.press(key);
    await expect(page.getByTestId('pos-status-banner')).toContainText('An item is waiting');
    await expect(cart).toHaveText('UGX 2,500');
  }
  await page.evaluate(() => {
    (window as Window & { releasePosBuild?: () => void }).releasePosBuild?.();
  });
  await expect(cart).toHaveText('UGX 7,500');
  await expect(reminder).toHaveCount(0);

  await page.keyboard.press('F4');
  await expect(page.getByTestId('pos-status-banner')).toContainText('Parked cart:');
  await expect(cart).toHaveText('UGX 0');
  const parked = page.getByRole('button', { name: /Customer #1/ });
  await parked.click();
  await expect(parked).toHaveCount(0);
  await expect(cart).toHaveText('UGX 7,500');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('completed (UGX 7,500)');
  await expect(cart).toHaveText('UGX 0');
});

test('Sell can retry after the search worker script fails to load', async ({ page }) => {
  await openApp(page);
  await page.evaluate(async () => {
    const win = window as Window & { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  await waitForSearchReady(page);
  await page.addInitScript(() => {
    const controls = window as Window & { interruptPosWorker?: boolean; posWorkers?: number };
    controls.interruptPosWorker = true;
    controls.posWorkers = 0;
    window.Worker = new Proxy(window.Worker, {
      construct(WorkerClass, args: ConstructorParameters<typeof Worker>) {
        if (String(args[0]).includes('pos-search.worker')) {
          controls.posWorkers = (controls.posWorkers ?? 0) + 1;
          if (controls.interruptPosWorker) {
            return new WorkerClass('/missing-test-search-worker.js', { type: 'module' });
          }
        }
        return new WorkerClass(...args);
      },
    });
  });
  await page.reload();
  await signInOwner(page);
  await expect(page.getByTestId('pos-safety-alert')).toContainText('Scan or search again');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
  const failedAttempts = await page.evaluate(() => {
    const controls = window as Window & { interruptPosWorker?: boolean; posWorkers?: number };
    controls.interruptPosWorker = false;
    return controls.posWorkers ?? 0;
  });
  expect(failedAttempts).toBeGreaterThan(0);
  await scanBarcode(page, '6161100123456');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  expect(
    await page.evaluate(() => (window as Window & { posWorkers?: number }).posWorkers),
  ).toBeGreaterThan(failedAttempts);
});

test('after another device changed something and the opening count was opened, a product added here is found at Sell (review of #185)', async ({
  page,
}) => {
  await openApp(page);
  const barcode = '2000000000015';
  const product = 'Test Shared Syrup';
  // Another device's change arrives, through the app's own listener (as a sync pull calls it).
  // Nothing for the till here (a patient), but every screen's catalogue version moves on.
  await page.evaluate(() => {
    const hook = (
      window as unknown as {
        __DAWA_TEST_POS_STORE__?: {
          remoteChange: (c: {
            opTypes: string[];
            productIds: string[];
            batchIds: string[];
          }) => void;
        };
      }
    ).__DAWA_TEST_POS_STORE__;
    if (!hook) throw new Error('__DAWA_TEST_POS_STORE__ not available');
    hook.remoteChange({ opTypes: ['patient.upserted'], productIds: [], batchIds: [] });
  });
  // The opening count shares the Sell catalogue store and loads it when it opens.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await expect(page.getByTestId('opening-count')).toBeVisible();
  // A product is added on this device, then scanned at the till.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill(product);
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('125');
  await page.getByTestId('qa-form').selectOption('syrup');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-barcode').fill(barcode);
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-item').filter({ hasText: product })).toBeVisible();

  await page.getByTestId('nav-retail-pos').click();
  await openShiftOnPos(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill(barcode);
  await search.press('Enter');
  // The till knows the product: it has no stock yet, so selling it needs a manager's approval.
  // Before, Sell asked the shared store for a version it was already "loaded for": the new product
  // was never read, and the scan said the barcode was not in the catalogue.
  await expect(page.getByRole('dialog', { name: /Negative Stock/ })).toContainText(product);
});

test("while the phone count import is open, another device's catalogue edit is loaded at once (review of #185)", async ({
  page,
}) => {
  await openApp(page);
  type StoreHook = {
    fullLoads: () => number;
    remoteChange: (c: { opTypes: string[]; productIds: string[]; batchIds: string[] }) => void;
  };
  const loads = () =>
    page.evaluate(
      () =>
        (
          window as unknown as { __DAWA_TEST_POS_STORE__?: StoreHook }
        ).__DAWA_TEST_POS_STORE__?.fullLoads() ?? Number.NaN,
    );
  // The opening count, with the phone count import open on it: no cart on these screens.
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('pc-open-import').click();
  await expect.poll(loads).toBeGreaterThan(0);
  const before = await loads();
  // Another device edits the catalogue (through the app's own listener, as a sync pull calls it).
  await page.evaluate(() => {
    const hook = (window as unknown as { __DAWA_TEST_POS_STORE__?: StoreHook })
      .__DAWA_TEST_POS_STORE__;
    if (!hook) throw new Error('__DAWA_TEST_POS_STORE__ not available');
    hook.remoteChange({ opTypes: ['product.upserted'], productIds: [], batchIds: [] });
  });
  // The shared catalogue is read again while the import stays open, not when it is reopened.
  await expect.poll(loads, { timeout: 15_000 }).toBe(before + 1);
});

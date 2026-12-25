import { expect, test, type Page } from '@playwright/test';

/**
 * S2: the public demo. A DEMO strip on every screen, a licence naming "Demo Pharmacy, Kampala",
 * sample data loading by itself on first open, "DEMO, NOT A REAL RECEIPT" on what it prints, and a
 * "Reset demo" that wipes this browser's data and starts again.
 */
const STAMP = 'DEMO, NOT A REAL RECEIPT';

interface Captured {
  kind: 'receipt' | 'label';
  html: string;
}

async function openDemo(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const cheap = { N: 1024, r: 8, p: 1 };
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: cheap,
      password: cheap,
    };
    window.localStorage.setItem('dawa.print.capture', 'html');
  });
  await page.goto('/');
  // The strip is there before anything else, on the very first screen.
  await expect(page.getByTestId('demo-banner')).toBeVisible();
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-accept').click();
  // The owner form is filled in for the visitor.
  await expect(page.getByTestId('fr-name')).toHaveValue('Demo Owner');
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText('Demo Owner', { timeout: 30_000 });
}

test('the demo: banner, licence name, sample data by itself, stamped receipt, reset', async ({
  page,
}) => {
  test.setTimeout(600_000);
  await openDemo(page);

  // 1. DEMO, not TEST: a calm strip, no red TEST BUILD banner, on every screen.
  const banner = page.getByTestId('demo-banner');
  await expect(banner).toContainText('DEMO');
  await expect(banner).toContainText('Sample data, not for real use');
  await expect(banner).toHaveAttribute('data-env', 'demo');
  await expect(page.getByTestId('test-build-banner')).toHaveCount(0);
  await expect(page.getByTestId('sample-data-panel')).toHaveCount(0);

  // 2. The sample data loads on its own (real NDA names); no "Load sample data" button was pressed.
  await expect(page.getByTestId('demo-setup')).toHaveCount(0, { timeout: 240_000 });
  await page.getByTestId('nav-products').click();
  await page.getByTestId('products-search').fill('paracetamol');
  await expect(page.getByTestId('catalogue-item').first()).toBeVisible({ timeout: 30_000 });

  // 3. The licence names the demo pharmacy.
  await page.getByTestId('nav-more').click();
  await page.getByTestId('nav-licence').click();
  await expect(page.getByTestId('licence-legal-name')).toHaveText('Demo Pharmacy, Kampala');
  await expect(banner).toBeVisible();

  // 4. Selling works and every printed document says it is a demo.
  await page.getByTestId('nav-retail-pos').click();
  await openShiftOnPos(page);
  const search = page.getByTestId('pos-search-input');
  // The till loads its shift a moment after the screen opens: try the sale until it goes through.
  await expect(async () => {
    await search.fill('para');
    await expect(page.getByTestId('pos-search-results')).not.toBeEmpty({ timeout: 2000 });
    await search.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('print-status')).toContainText('printed', { timeout: 4000 });
  }).toPass({ timeout: 60_000 });
  const printed = await page.evaluate(
    () => (window as unknown as { __dawaPrinted?: Captured[] }).__dawaPrinted ?? [],
  );
  const receipt = printed.find((c) => c.kind === 'receipt')?.html ?? '';
  expect(receipt).toContain(STAMP);
  expect(receipt).toContain('DEMO PHARMACY, KAMPALA');
  expect(receipt).not.toContain('TEST — NOT FOR SALE');

  // 5. Reset demo: everything in this browser is erased and the demo starts again.
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('demo-reset').click();
  await expect(page.getByTestId('eula-agree')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('demo-banner')).toBeVisible();
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-accept').click();
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText('Demo Owner', { timeout: 30_000 });
  await expect(page.getByTestId('demo-setup')).toHaveCount(0, { timeout: 240_000 });
  await page.getByTestId('nav-products').click();
  await page.getByTestId('products-search').fill('paracetamol');
  await expect(page.getByTestId('catalogue-item').first()).toBeVisible({ timeout: 30_000 });
});

/**
 * Opens a shift on the retail POS if none is open. (A small copy of e2e/auth-helpers.ts: importing
 * that file would need the ephemeral licence keys of the main suite, which the demo does not use.)
 */
async function openShiftOnPos(page: Page): Promise<void> {
  const shiftButton = page.getByTestId('shift-zreport-btn');
  await expect(shiftButton).toBeVisible();
  await expect(shiftButton).toBeEnabled();
  if ((await shiftButton.textContent())?.includes('Shift Open')) return;
  await shiftButton.click();
  const dialog = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await dialog.getByRole('button', { name: 'Open Shift', exact: true }).click();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(shiftButton).toContainText('Shift Open');
}

test('offline camera and speech on real receiving and count forms', async ({ page }) => {
  test.setTimeout(360000);
  await openDemo(page);
  await page.getByTestId('demo-setup').waitFor({ state: 'hidden', timeout: 240000 });
  const id = (s: string) => page.getByTestId(s);
  const dialog = id('pack-label-dialog');
  const click = (name: string) => dialog.getByRole('button', { name, exact: true }).click();
  const idle = () =>
    expect(dialog.getByRole('button', { name: 'Camera', exact: true })).toBeEnabled({
      timeout: 95000,
    });
  await id('nav-receiving').click();
  await id('grn-read-pack').click();
  await id('receive-pack-search').fill('Aceclo Sera');
  await id('receive-pack-unit').filter({ hasText: 'Box' }).first().click();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await click('Prepare offline tools');
  await idle();
  await expect(dialog.getByRole('status')).toContainText('Both readers loaded');
  await page.context().setOffline(true);
  await click('Read sample photo');
  await idle();
  await expect(dialog.getByLabel('Batch', { exact: true })).toHaveValue('P47');
  await expect(dialog.getByLabel('Expiry', { exact: true })).toHaveValue('');
  await click('Try sample speech · expiry');
  await idle();
  await expect(dialog.getByLabel('Expiry', { exact: true })).toHaveValue('10/2028');
  await expect(dialog.getByRole('button', { name: 'Add delivery line' })).toBeDisabled();
  await dialog.getByRole('checkbox').check();
  await click('Add delivery line');
  await expect(id('grn-line-expiry-0')).toHaveValue('2028-10-31');
  await id('grn-invoice-no').fill('TEST-LABEL-01');
  await id('sample-quantity').click();
  await expect(id('spoken-quantity-result')).toContainText('20 × 100 = 2000 tablets', {
    timeout: 95000,
  });
  await expect(id('grn-line-qty-0')).toHaveValue('20');
  await id('grn-line-verify-0').check();
  await expect(id('grn-post-btn')).toBeDisabled();
  await id('grn-line-cost-0').fill('4000');
  await expect(id('grn-line-verify-0')).not.toBeChecked();
  const approve = page.getByLabel('Update sell price');
  await approve.check();
  await id('grn-line-cost-0').fill('4001');
  await expect(approve).not.toBeChecked();
  await approve.check();
  const unit = id('grn-line-unit-0');
  const original = await unit.inputValue();
  await unit.selectOption({ index: 0 });
  if ((await unit.inputValue()) === original) await unit.selectOption({ index: 1 });
  await expect(approve).toBeDisabled();
  await expect(approve).not.toBeChecked();
  await expect(id('grn-line-cost-0')).toHaveValue('');
  await expect(id('grn-line-qty-0')).toHaveValue('');
  await unit.selectOption(original);
  await id('grn-line-qty-0').fill('20');
  await id('grn-line-cost-0').fill('4000');
  await id('grn-line-verify-0').check();
  await id('grn-post-btn').click();
  await expect(id('grn-status-banner')).toContainText('Posted GRN-', { timeout: 30000 });
  await id('nav-products').click();
  await id('products-search').fill('Aceclo Sera');
  await id('catalogue-item')
    .filter({ hasText: 'Aceclo Sera' })
    .first()
    .getByTestId('item-count-stock')
    .click();
  await expect(id('adjust-stock').getByLabel('Counted quantity for batch P47')).toHaveValue('2000');
  await id('read-pack-label').first().click();
  await click('Read sample photo');
  await idle();
  await expect(dialog.getByLabel('Expiry', { exact: true })).toHaveValue('12/2028');
  await click('Try sample speech · batch');
  await idle();
  await expect(dialog.getByLabel('Batch', { exact: true })).toHaveValue('P48');
  await dialog.getByRole('checkbox').check();
  await click('Find batch');
  await id('add-read-batch').click();
  const found = id('adjust-stock').locator('fieldset');
  await found.getByTestId('sample-quantity').click();
  await expect(found.getByTestId('spoken-quantity-result')).toContainText(
    '3 × 100 + 10 = 310 tablets',
    { timeout: 95000 },
  );
  await expect(found.getByLabel('Counted quantity')).toHaveValue('3');
  await expect(found.getByTestId('count-loose')).toHaveValue('10');
  await expect(id('adjust-stock').getByLabel('Counted quantity for batch P47')).toHaveValue('2000');
  await expect(found.getByTestId('count-conversion')).toContainText('310');
  await id('adjust-stock').getByLabel('Reason (required)').selectOption('found');
  await found.getByLabel('Batch number').fill('P-47');
  await expect(id('adjust-stock').getByRole('button', { name: 'Save adjustment' })).toBeDisabled();
  await found.getByLabel('Batch number').fill('P48');
  await expect(id('adjust-stock-total')).toContainText('+310');
  await id('adjust-stock').getByRole('button', { name: 'Save adjustment' }).click();
  await expect(id('adjust-stock')).not.toBeAttached();
});

test('offline quantity on Phone Count saves the catalogue total and survives a reload', async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?count=phone');
  const id = (s: string) => page.getByTestId(s);
  await id('pc-example-pack').click();
  await expect(id('pc-pack-status')).toContainText('Loaded: 2');
  await id('pc-counter').fill('Grace');
  await id('pc-section').fill('Shelf A');
  await id('pc-start').click();
  await id('pc-search').fill('sample');
  await id('pc-suggestion-product').first().click();
  await id('oc-expiry').fill('12/2028');
  await id('oc-batch').fill('P48');
  await id('oc-cost').fill('4000');
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await id('read-pack-label').click();
  const panel = id('pack-label-dialog');
  await panel.getByRole('button', { name: 'Prepare offline tools' }).click();
  await expect(panel.getByRole('status')).toContainText('Both readers loaded', { timeout: 100000 });
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await page.context().setOffline(true);
  await id('sample-quantity').click();
  await expect(id('spoken-quantity-result')).toContainText('3 × 100 + 10 = 310 tablets', {
    timeout: 65000,
  });
  await expect(id('oc-qty')).toHaveValue('310');
  await expect(id('oc-unit')).toHaveValue('piece');
  await expect(id('oc-cost')).toHaveValue('');
  await id('pc-save').click();
  await expect(id('pc-line')).toContainText('310 Tablet');
  await page.reload();
  await expect(id('pc-line')).toHaveCount(1);
  await expect(id('pc-line')).toContainText('310 Tablet');
  await expect(id('pc-line')).toContainText('P48');

  // With the lot identified, a fresh line can be recorded entirely by speech.
  await id('pc-search').fill('sample');
  await id('pc-suggestion-product').first().click();
  await id('oc-expiry').fill('11/2029');
  await id('oc-batch').fill('P-48');
  await expect(id('speak-quantity')).toHaveText('Speak quantity');
  await id('oc-batch').fill('P49');
  await expect(id('speak-quantity')).toHaveText('Speak quantity & add');
  await id('sample-quantity').click();
  await expect(id('pc-notice')).toContainText('3 × 100 + 10 = 310 tablets', { timeout: 65000 });
  await expect(id('pc-line')).toHaveCount(2);
  await expect(id('pc-line').first()).toContainText('P49');
  await page.reload();
  await expect(id('pc-line')).toHaveCount(2);
  await expect(id('pc-line').first()).toContainText('310 Tablet');
  await id('pc-edit').first().click();
  await expect(id('speak-quantity')).toHaveText('Speak quantity');
  // Never reinterpret a saved or freshly dictated tablet total as that many boxes.
  await id('oc-cost').fill('40');
  await id('oc-unit').selectOption('box');
  await expect(id('oc-qty')).toHaveValue('');
  await expect(id('oc-cost')).toHaveValue('');
  await id('sample-quantity').click();
  await expect(id('oc-qty')).toHaveValue('310', { timeout: 65000 });
  await id('oc-unit').selectOption('strip');
  await expect(id('oc-qty')).toHaveValue('');
  await expect(id('pc-line')).toHaveCount(2);
});

test('offline full line before product selection checks the pack and saves once', async ({
  page,
}) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?count=phone');
  const id = (s: string) => page.getByTestId(s);
  await id('pc-example-pack').click();
  await expect(id('pc-pack-status')).toContainText('Loaded: 2');
  await id('pc-counter').fill('Pat');
  await id('pc-section').fill('Shelf B');
  await id('pc-start').click();
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await id('prepare-line').click();
  const panel = id('line-dialog');
  await expect(panel.getByRole('status')).toContainText('Speech loaded', { timeout: 95000 });
  await panel.getByText('Done').click();
  await page.context().setOffline(true);
  await id('example-line').click();
  await expect(id('line-math')).toContainText('Paracetamol', { timeout: 65000 });
  await expect(id('line-math')).toContainText('500 mg');
  await expect(id('line-math')).toContainText('3 × 100 + 10 = 310 tablets');
  await expect(id('line-batch')).toHaveValue('P48');
  await expect(id('line-expiry')).toHaveValue('12/2028');
  await expect(id('pc-line')).toHaveCount(0);
  await id('line-expiry').fill('13/2028');
  await expect(id('apply-line')).toBeDisabled();
  await id('line-expiry').fill('12/2028');
  await id('apply-line').click();
  await expect(id('pc-line')).toHaveCount(1);
  await page.reload();
  await expect(id('pc-line')).toContainText('310 Tablet');
  await expect(id('pc-line')).toContainText('P48');
  await id('example-line').click();
  await expect(id('apply-line')).toHaveText('Review line', { timeout: 65000 });
  await id('apply-line').click();
  await expect(id('oc-qty')).toHaveValue('310');
  await expect(id('pc-line')).toHaveCount(1);
});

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

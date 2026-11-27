import { expect, test } from '@playwright/test';

const SAMPLE_CSV = [
  'Item Code,Item Description,Pack,Batch No,Expiry,Qty,Free,Unit Cost,Amount',
  'KPD-01,PANADOL 500MG TABS,10x10,B.No PCM-881,08/2028,5,0,"4,500","22,500"',
  'KPD-02,AMOXYL 500MG CAPS,10x10,Lot AMX-992,NOV-28,4,0,"18,500","74,000"',
].join('\n');

test('M06 Receiving: offline CSV wizard (remembered per supplier), product auto-match, GRN post, reload persistence & duplicate invoice block', async ({
  page,
  context,
}) => {
  const externalRequests: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (
      url.startsWith('http://127.0.0.1') ||
      url.startsWith('http://localhost') ||
      url.startsWith('data:') ||
      url.startsWith('blob:')
    ) {
      return route.continue();
    }
    externalRequests.push(url);
    return route.abort();
  });

  await page.goto('/');
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
    }
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) {
      throw new Error('__DAWA_TEST_SEED_POS__ not available');
    }
    await win.__DAWA_TEST_SEED_POS__();
  });

  // Go completely offline
  await context.setOffline(true);

  // Switch to Receiving (GRN)
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('receiving-view')).toBeVisible();

  // Add a supplier (no TIN required)
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill('Kampala Pharma Distributors');
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Kampala Pharma Distributors');

  // Upload CSV invoice -> wizard appears -> apply mapping
  await page.getByTestId('grn-invoice-no').fill('INV-E2E-0418');
  await page.getByTestId('grn-csv-input').setInputFiles({
    name: 'kampala-invoice.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(SAMPLE_CSV, 'utf8'),
  });
  await expect(page.getByTestId('grn-csv-wizard')).toBeVisible();
  await page.getByTestId('grn-wizard-apply').click();

  // Both lines imported and auto-matched to seeded products
  await expect(page.getByTestId('grn-line-0')).toBeVisible();
  await expect(page.getByTestId('grn-line-1')).toBeVisible();
  await expect(page.getByTestId('grn-line-product-0')).toHaveValue('prod-e2e-pcm');
  await expect(page.getByTestId('grn-line-product-1')).toHaveValue('prod-e2e-amox');

  // Post GRN
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
  await expect(page.getByTestId('recent-grns-list')).toContainText('INV-E2E-0418');

  // Reload while still offline and verify GRN persisted in OPFS SQLite
  await page.reload();
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('recent-grns-list')).toContainText('INV-E2E-0418');

  // Re-entering the same invoice number for the same supplier MUST show DUPLICATE_INVOICE block
  await page.getByTestId('grn-invoice-no').fill('INV-E2E-0418');
  await page.getByTestId('grn-add-line-btn').click();
  await expect(page.getByTestId('grn-validation-panel')).toContainText('Duplicate invoice');
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();

  expect(externalRequests).toEqual([]);
});

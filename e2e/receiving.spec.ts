import { expect, test } from '@playwright/test';
import { openApp, signInOwner } from './auth-helpers.js';

const SAMPLE_CSV = [
  'Item Code,Item Description,Pack,Batch No,Expiry,Qty,Free,Unit Cost,Amount',
  'KPD-01,PANADOL 500MG TABS,10x10,B.No PCM-881,08/2028,5,0,"4,500","22,500"',
  'KPD-02,AMOXYL 500MG CAPS,10x10,Lot AMX-992,NOV-28,4,0,"18,500","74,000"',
].join('\n');

/**
 * Generates a minimal valid single-page digital PDF with an embedded text layer
 * (zero external fonts, standard Helvetica Type1) for testing offline T0 PDF extraction.
 */
function buildMinimalInvoicePdf(): Buffer {
  const ops = [
    'BT',
    '/F1 12 Tf',
    '40 760 Td (KAMPALA PHARMA DISTRIBUTORS LTD) Tj',
    '0 -20 Td (INVOICE NO: INV-PDF-9001   DATE: 15/11/2026) Tj',
    '0 -40 Td (ITEM DESCRIPTION) Tj',
    '220 0 Td (PACK) Tj',
    '70 0 Td (BATCH) Tj',
    '80 0 Td (EXPIRY) Tj',
    '70 0 Td (QTY) Tj',
    '50 0 Td (COST) Tj',
    '70 0 Td (AMOUNT) Tj',
    '-560 -24 Td (PANADOL 500MG TABS) Tj',
    '220 0 Td (10x10) Tj',
    '70 0 Td (PDF-B1) Tj',
    '80 0 Td (09/2028) Tj',
    '70 0 Td (3) Tj',
    '50 0 Td (4,500) Tj',
    '70 0 Td (13,500) Tj',
    '-560 -30 Td (TOTAL UGX: 13,500) Tj',
    'ET',
  ].join('\n');

  const objects: string[] = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 650 800] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${String(Buffer.byteLength(ops, 'utf8'))} >> stream\n${ops}\nendstream endobj`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += `${obj}\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${String(objects.length + 1)}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

test('M06 Receiving: offline CSV wizard (remembered per supplier), verification gate, offline T0 PDF extraction, GRN post, reload persistence & duplicate invoice block', async ({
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

  await openApp(page);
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

  // 1. Offline T0 Digital PDF extraction (verifies pdf.worker.min-*.mjs is precached offline)
  await page.getByTestId('grn-pdf-input').setInputFiles({
    name: 'kampala-digital-invoice.pdf',
    mimeType: 'application/pdf',
    buffer: buildMinimalInvoicePdf(),
  });
  await expect(page.getByTestId('grn-status-banner')).toContainText(
    'Extracted 1 line(s) from digital PDF (T0)',
  );
  await expect(page.getByTestId('grn-line-product-0')).toHaveValue('prod-e2e-pcm');

  // 2. Upload CSV invoice -> wizard appears -> apply mapping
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

  // Unverified lines MUST block posting until ticked ✔ (PLAN §5.1 step 4)
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();
  await page.getByTestId('grn-line-verify-0').check();
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();
  await page.getByTestId('grn-line-verify-1').check();
  await expect(page.getByTestId('grn-post-btn')).toBeEnabled();

  // Post GRN. A double click posts once (R3-S7): the second click used to post again, be refused
  // as a duplicate invoice, and replace the "Posted" message with that error.
  await page.getByTestId('grn-post-btn').dblclick();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');
  await expect(page.getByTestId('recent-grns-list')).toContainText('INV-E2E-0418');
  await expect(
    page.getByTestId('recent-grns-list').locator('> li', { hasText: 'INV-E2E-0418' }),
  ).toHaveCount(1);
  await expect(page.getByTestId('grn-error-banner')).toHaveCount(0);
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');

  // Reload while still offline and verify GRN persisted in OPFS SQLite
  await page.reload();
  await signInOwner(page);
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('recent-grns-list')).toContainText('INV-E2E-0418');

  // Re-entering the same invoice number for the same supplier MUST show DUPLICATE_INVOICE block
  await page.getByTestId('grn-invoice-no').fill('INV-E2E-0418');
  await page.getByTestId('grn-add-line-btn').click();
  await expect(page.getByTestId('grn-validation-panel')).toContainText('Duplicate invoice');
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();

  expect(externalRequests).toEqual([]);
});

test('R1 Receiving: a line with no catalogue product can create one from the line, and is matched to it', async ({
  page,
}) => {
  await openApp(page);
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('receiving-view')).toBeVisible();

  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill('Kampala Pharma Distributors');
  await page.getByTestId('grn-new-supplier-save').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Kampala Pharma Distributors');

  await page.getByTestId('grn-add-line-btn').click();
  await page
    .getByTestId('grn-line-0')
    .getByPlaceholder('Item description')
    .fill('ZENTEL 400MG TABS');
  const panel = page.getByTestId('grn-validation-panel');
  await expect(panel).toContainText('select a catalogue product, or choose + New product');

  // The header button opens the same form, empty, and does not change the line
  await page.getByTestId('grn-new-product-btn').click();
  await expect(page.getByTestId('qa-brand')).toHaveValue('');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('qa-brand')).toHaveCount(0);
  await expect(page.getByTestId('grn-line-product-0')).toHaveValue('');

  // "+ New product…" on the line: the form starts from the invoice line
  const product = page.getByTestId('grn-line-product-0');
  await product.selectOption({ label: '+ New product…' });
  await expect(page.getByTestId('qa-brand')).toHaveValue('ZENTEL 400MG TABS');
  await expect(page.getByTestId('qa-base-qty')).toHaveValue('100'); // the line's pack (10x10)
  await expect(page.getByTestId('qa-strip-qty')).toHaveValue('10'); // quick add starts from a strip of 10
  await expect(page.getByTestId('qa-generic')).toHaveValue(''); // a user choice, never guessed
  await expect(page.getByTestId('qa-price')).toHaveValue('');
  await expect(product).toHaveValue(''); // nothing is matched until the product is saved

  await page.getByTestId('qa-brand').fill('Zentel');
  await page.getByTestId('qa-strength').fill('400');
  await page.getByTestId('qa-price').fill('3000');
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('qa-brand')).toHaveCount(0);

  // The new product is in the list and matched to THIS line; the block is gone
  await expect(product).toHaveValue(/^prod-/);
  await expect(product.locator('option:checked')).toContainText('Zentel');
  await expect(page.getByTestId('grn-line-0')).toContainText('Matched via manual');
  await expect(panel).not.toContainText('select a catalogue product');
});

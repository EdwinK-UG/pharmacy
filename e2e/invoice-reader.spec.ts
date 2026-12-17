import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { issueLicence } from '../packages/licensing/src/index.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const SYNTHETIC_PRODUCTS_CSV = [
  'Item Code,Product Name,Generic,Strength,Form,Pack Size',
  'SYS-AMX-500,Amoxicillin 500mg Caps,Amoxicillin,500mg,Capsule,100',
  'SYS-PCM-500,Paracetamol 500mg Tabs,Paracetamol,500mg,Tablet,100',
].join('\n');

function makeSignedTestLicenceJson(): string {
  const secretHex = readFileSync(resolve(process.cwd(), 'e2e/.keys/secret.hex'), 'utf8').trim();
  const signed = issueLicence(
    {
      licenceId: 'lic_E2EINV01',
      type: 'perpetual',
      tenant: {
        legalName: 'Synthetic Pilot Pharmacy Ltd',
        tradingName: 'Synthetic Pilot Pharmacy',
        premisesLicenceNo: 'NDA-SYN-001',
        address: 'Kampala, Uganda',
        tin: null,
      },
      licenceProfile: 'retail_pharmacy',
      branches: 1,
      seats: 2,
      features: ['cloud-reading'],
      maintenanceUntil: '2028-12-31',
      validUntil: null,
      brandPackHash: null,
      showAttribution: true,
      nowMs: Date.now(),
    },
    secretHex,
  );
  return JSON.stringify(signed);
}

test('Invoice Reader MVP: product list upload, mocked cloud read, amber check gate, CSV export, and duplicate warning', async ({
  page,
}) => {
  // Mock the cloud reader endpoint with a synthetic invoice containing one amber cell
  await page.route('https://reader.dawatill.app/v1/read/invoice', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'invoice',
        header: {
          supplier: 'Synthetic Distributors Ltd',
          invoiceNo: 'SYN-2026-009',
          invoiceDate: '2026-06-15',
          total: 50000,
        },
        lines: [
          {
            description: 'Amoxicillin 500mg Caps',
            packText: '10x10',
            qty: 2,
            freeQty: 0,
            batchNo: 'AMX2601',
            expiryDate: '2028-06',
            unitCost: 25000,
            lineTotal: 50000,
            arithmetic: 'ok',
            uncertain: ['batchNo'],
          },
        ],
        totalMatches: true,
        failedPages: [],
        notes: [],
        meta: {
          model: 'mock',
          latencyMs: 120,
          images: 1,
          promptVersion: 'test',
          allowance: { entitled: true },
        },
      }),
    });
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { name: /DawaTill Invoice Reader/i })).toBeVisible();

  // 1. Activate licence
  await page.getByRole('button', { name: 'Add licence' }).click();
  await page.locator('textarea').fill(makeSignedTestLicenceJson());
  await page.getByRole('button', { name: 'Activate licence' }).click();
  await expect(page.getByText('Synthetic Pilot Pharmacy (lic_E2EINV01)')).toBeVisible();

  // 2. Upload synthetic product list CSV
  const productFileInput = page.locator('input[type="file"][accept*=".csv"]');
  await productFileInput.setInputFiles({
    name: 'products.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(SYNTHETIC_PRODUCTS_CSV, 'utf8'),
  });
  await page.getByRole('button', { name: 'Use this product list' }).click();
  await expect(page.getByText('Loaded 2 products.')).toBeVisible();

  // 3. Go to Photos screen, upload synthetic photo, and read
  await page.getByRole('button', { name: 'Read an invoice' }).click();
  const photoInput = page.locator('input[type="file"][accept="image/*"]');
  await photoInput.setInputFiles({
    name: 'page1.png',
    mimeType: 'image/png',
    buffer: TINY_PNG,
  });
  await page.getByRole('button', { name: 'Read invoice' }).click();

  // Accept one-time cloud reading notice
  await expect(page.getByText(/Send invoice photos to cloud reading/i)).toBeVisible();
  await page.getByRole('button', { name: 'Continue with cloud reading' }).click();

  // 4. On Check screen: export button must be disabled while amber batch cell is unchecked
  await expect(page.getByRole('heading', { name: 'Check every line' })).toBeVisible();
  const nextSaveBtn = page.getByRole('button', { name: 'Next: Save file' });
  await expect(nextSaveBtn).toBeDisabled();

  // Product code should already be matched from the uploaded CSV
  await expect(page.getByLabel('Line 1 product code')).toHaveValue('SYS-AMX-500');

  // Confirm amber cell, then tick line
  await page.getByRole('button', { name: 'Looks right' }).click();
  await page.getByLabel('Confirm line 1').check();
  await expect(nextSaveBtn).toBeEnabled();
  await nextSaveBtn.click();

  // 5. On Save screen: download CSV and verify contents
  await expect(page.getByRole('heading', { name: 'Save file for your system' })).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Save file for DawaTill standard/i }).click(),
  ]);
  expect(download.suggestedFilename()).toBe(
    'Synthetic-Distributors-Ltd-SYN-2026-009-2026-06-15.csv',
  );
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const csvBytes = Buffer.concat(chunks);
  // UTF-8 BOM
  expect(Array.from(csvBytes.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
  const csvText = csvBytes.subarray(3).toString('utf8');
  expect(csvText).toContain('SYS-AMX-500');
  expect(csvText).toContain('AMX2601');
  expect(csvText).toContain('2028-06-30');
  await expect(page.getByText(/Now import/i)).toBeVisible();

  // 6. Duplicate warning on second export attempt
  await page.getByRole('button', { name: /Back to Check/i }).click();
  await page.getByRole('button', { name: 'Next: Save file' }).click();
  await expect(page.getByText(/You exported this invoice on/i)).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Save file for DawaTill standard/i }),
  ).toBeDisabled();
  await page.getByLabel(/Yes, export this invoice again/i).check();
  await expect(
    page.getByRole('button', { name: /Save file for DawaTill standard/i }),
  ).toBeEnabled();
});

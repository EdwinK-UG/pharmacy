import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import { generateDeviceKeyPair, TEST_LICENCE_ID } from '../packages/licensing/src/index.js';
import { issueTestLicenceForDevice } from '../packages/licensing/src/test-issuer.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const SYNTHETIC_PRODUCTS_CSV = [
  'Item Code,Product Name,Generic,Strength,Form,Pack Size',
  'SYS-AMX-500,Amoxicillin 500mg Caps,Amoxicillin,500mg,Capsule,10x10',
  'SYS-PCM-500,Paracetamol 500mg Tabs,Paracetamol,500mg,Tablet,1x100',
].join('\n');

function makeStagingTestLicenceJson(): string {
  const dev = generateDeviceKeyPair();
  const signed = issueTestLicenceForDevice(
    {
      deviceId: 'e2e-reader-dev-1',
      pubKey: dev.publicKeyHex,
      fingerprintHash: 'a'.repeat(64),
    },
    Date.now(),
  );
  return JSON.stringify(signed);
}

test('Invoice Reader MVP: product list upload, mocked staging cloud read, amber check gate, CSV export, and duplicate warning', async ({
  page,
}) => {
  const liveReaderHits: string[] = [];
  await page.route('https://reader.dawatill.app/**', async (route) => {
    liveReaderHits.push(route.request().url());
    await route.abort();
  });

  // Mock the STAGING cloud reader endpoint (staging/test build must never call the live reader)
  let stagingHits = 0;
  await page.route('https://reader-staging.dawatill.app/v1/read/invoice', async (route) => {
    stagingHits += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        kind: 'invoice',
        header: {
          supplier: 'Sample Supplier Ltd',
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

  // 1. Activate staging test licence
  await page.getByRole('button', { name: 'Add licence' }).click();
  await page.locator('textarea').fill(makeStagingTestLicenceJson());
  await page.getByRole('button', { name: 'Activate licence' }).click();
  await expect(page.getByText(new RegExp(TEST_LICENCE_ID))).toBeVisible();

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
  expect(stagingHits).toBe(1);
  expect(liveReaderHits).toEqual([]);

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
  expect(download.suggestedFilename()).toBe('Sample-Supplier-Ltd-SYN-2026-009-2026-06-15.csv');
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

test('Invoice Reader MVP: offline reader reads a synthetic invoice photo with zero external requests and exports CSV', async ({
  page,
}) => {
  test.setTimeout(90_000);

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
  await expect(page.getByRole('heading', { name: /DawaTill Invoice Reader/i })).toBeVisible();

  // Without a licence the app reads directly on this computer (offline PaddleOCR worker)
  await page.getByRole('button', { name: 'Read an invoice' }).click();
  const sampleImagePath = resolve(
    process.cwd(),
    'fixtures/synthetic-invoices/images/syn-a-01-p1.jpg',
  );
  const photoInput = page.locator('input[type="file"][accept="image/*"]');
  await photoInput.setInputFiles(sampleImagePath);
  await page.getByRole('button', { name: 'Read invoice' }).click();

  // Wait for offline OCR worker to extract lines and reach the Check screen
  await expect(page.getByRole('heading', { name: 'Check every line' })).toBeVisible({
    timeout: 60_000,
  });
  const rows = page.locator('tbody tr');
  const rowCount = await rows.count();
  expect(rowCount).toBeGreaterThan(0);

  // Clear every amber marker and confirm every extracted line
  for (let i = 0; i < rowCount; i += 1) {
    const row = rows.nth(i);
    const looksRight = row.getByRole('button', { name: 'Looks right' });
    if (await looksRight.isVisible()) {
      await looksRight.click();
    }
    // If any line still lacks a valid pack or description/qty (which keeps amber active), fill safely
    if (await looksRight.isVisible()) {
      const desc = row.locator('input[aria-label$="description"]');
      if ((await desc.inputValue()).trim() === '') await desc.fill(`Item ${i + 1}`);
      const qty = row.locator('input[aria-label$="qty"]');
      if (Number(await qty.inputValue()) <= 0) await qty.fill('1');
      if (await looksRight.isVisible()) await looksRight.click();
    }
    const checkbox = row.locator('input[type="checkbox"][aria-label^="Confirm line"]');
    await checkbox.check();
  }

  const nextSaveBtn = page.getByRole('button', { name: 'Next: Save file' });
  await expect(nextSaveBtn).toBeEnabled();
  await nextSaveBtn.click();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: /Save file for DawaTill standard/i }).click(),
  ]);
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const csvText = Buffer.concat(chunks).subarray(3).toString('utf8');
  const csvLines = csvText.trim().split('\r\n');
  expect(csvLines.length).toBe(rowCount + 1); // header + extracted rows
  expect(externalRequests).toEqual([]);
});

test('Invoice Reader free cloud reader: hidden when off; when on, sends nothing until pressed', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const sampleImagePath = resolve(
    process.cwd(),
    'fixtures/synthetic-invoices/images/syn-a-01-p1.jpg',
  );

  // Off (the default): the site's status says nothing useful, so there is no cloud button.
  await page.goto('/');
  await page.getByRole('button', { name: 'Read an invoice' }).click();
  await page.locator('input[type="file"][accept="image/*"]').setInputFiles(sampleImagePath);
  await expect(page.getByRole('button', { name: 'Read invoice' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Read in the cloud' })).toHaveCount(0);

  // On: the button shows with the notice, and the photo goes only when it is pressed.
  let posts = 0;
  await page.route('**/api/cloud-read/status', (route) =>
    route.fulfill({
      json: {
        enabled: true,
        provider: 'google',
        tier: 'free',
        visitorDailyPages: 5,
        maxPagesPerRead: 5,
      },
    }),
  );
  await page.route('**/api/cloud-read/invoice', (route) => {
    posts += 1;
    return route.fulfill({
      json: {
        kind: 'invoice',
        header: {
          supplier: 'Sample Wholesale Ltd',
          invoiceNo: 'INV-0001',
          invoiceDate: '2031-02-03',
          total: 8000,
        },
        lines: [
          {
            description: 'Examplomol Tabs 10x10',
            packText: '',
            qty: 2,
            freeQty: 0,
            batchNo: 'TB1001',
            expiryDate: '2033-01',
            unitCost: 4000,
            lineTotal: 8000,
            arithmetic: 'ok',
            uncertain: [],
          },
        ],
        totalMatches: true,
        failedPages: [],
        notes: [],
        meta: {
          model: 'm',
          latencyMs: 1,
          images: 1,
          promptVersion: 'v',
          allowance: { entitled: false },
        },
      },
    });
  });
  await page.reload();
  await page.getByRole('button', { name: 'Read an invoice' }).click();
  await page.locator('input[type="file"][accept="image/*"]').setInputFiles(sampleImagePath);
  await expect(
    page.getByText('On this free service Google may use them to improve its products.', {
      exact: false,
    }),
  ).toBeVisible();
  expect(posts).toBe(0);
  await page.getByRole('button', { name: 'Read in the cloud' }).click();
  await expect(page.getByRole('heading', { name: 'Check every line' })).toBeVisible();
  expect(posts).toBe(1);
});

test('Invoice Reader installs in Chrome and, after one online visit and read, opens and reads offline', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);

  // 1. First visit, online.
  await page.goto('/');
  await expect(page.getByRole('heading', { name: /DawaTill Invoice Reader/i })).toBeVisible();

  // Installable: a manifest with a name, a standalone start page and 192 + 512 PNG icons that load.
  const manifest = await page.evaluate(async () => {
    const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
    if (!link) return null;
    const res = await fetch(link.href);
    return (await res.json()) as {
      name?: string;
      start_url?: string;
      display?: string;
      icons?: { src: string; sizes: string; type: string }[];
    };
  });
  expect(manifest?.name).toMatch(/Invoice Reader/);
  expect(manifest?.start_url).toBe('/');
  expect(manifest?.display).toBe('standalone');
  const iconSizes = (manifest?.icons ?? [])
    .filter((i) => i.type === 'image/png')
    .map((i) => i.sizes);
  expect(iconSizes).toEqual(expect.arrayContaining(['192x192', '512x512']));
  for (const icon of manifest?.icons ?? []) {
    const res = await page.request.get(icon.src);
    expect(res.status(), icon.src).toBe(200);
    expect(res.headers()['content-type'], icon.src).toContain('image/png');
  }

  // Chrome's own install check. Test browsers run every context like an incognito window, which
  // Chrome reports as "in-incognito"; any other reason means Chrome would not offer Install.
  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  expect(installabilityErrors.map((e) => e.errorId).filter((id) => id !== 'in-incognito')).toEqual(
    [],
  );

  // The service worker now controls the page, so every file fetched from here on is kept.
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);

  const sampleImagePath = resolve(
    process.cwd(),
    'fixtures/synthetic-invoices/images/syn-a-01-p1.jpg',
  );
  const readSamplePhoto = async () => {
    await page.getByRole('button', { name: 'Read an invoice' }).click();
    await page.locator('input[type="file"][accept="image/*"]').setInputFiles(sampleImagePath);
    await page.getByRole('button', { name: 'Read invoice' }).click();
    await expect(page.getByRole('heading', { name: 'Check every line' })).toBeVisible({
      timeout: 90_000,
    });
    expect(await page.locator('tbody tr').count()).toBeGreaterThan(0);
  };

  // 2. One read while online: this keeps the photo-reading files on the device.
  await readSamplePhoto();

  // 3. No internet: the app still opens from the device and reads the same photo there.
  await context.setOffline(true);
  await page.reload();
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
  await expect(page.getByRole('heading', { name: /DawaTill Invoice Reader/i })).toBeVisible();
  await readSamplePhoto();
  await context.setOffline(false);
});

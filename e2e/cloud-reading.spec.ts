import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * CR1 (ADR-022): cloud reading in the browser, with the Worker mocked (CI never calls the model),
 * its prompts, its fall back to the offline reader, and receiving into a batch already in stock.
 */

const READER = 'https://reader.dawatill.app';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, x-dawa-device',
  'access-control-allow-methods': 'POST, OPTIONS',
};

const PACK_OK = {
  kind: 'pack',
  batch: { value: 'CLD-7781', confidence: 0.95, uncertain: false },
  expiry: { value: '2028-03', confidence: 0.95, uncertain: true },
  mfg: { value: null, confidence: 0, uncertain: false },
  notes: [],
  meta: {
    model: 'claude-haiku-5-5',
    latencyMs: 600,
    images: 1,
    promptVersion: 'test',
    allowance: { entitled: true },
  },
};

const INVOICE_OK = {
  kind: 'invoice',
  header: {
    supplier: 'S1 Pharma',
    invoiceNo: 'INV-CLOUD-1',
    invoiceDate: '2026-11-30',
    total: 40000,
  },
  lines: [
    {
      description: 'PANADOL 500MG TABS',
      packText: '10x10',
      qty: 5,
      freeQty: 0,
      batchNo: 'PCM-CLD-1',
      expiryDate: '2028-08',
      unitCost: 4500,
      lineTotal: 22500,
      arithmetic: 'ok',
      uncertain: [],
    },
    {
      description: 'AMOXYL 500MG CAPS',
      packText: '10x10',
      qty: 4,
      freeQty: 0,
      batchNo: '12',
      expiryDate: '2028-11',
      unitCost: 18500,
      lineTotal: 17500,
      arithmetic: 'mismatch',
      uncertain: ['qty', 'unitCost', 'lineTotal', 'batchNo'],
    },
  ],
  totalMatches: false,
  failedPages: [],
  notes: ['The lines add up to 40000 but the invoice total reads 41000.'],
  meta: {
    model: 'claude-sonnet-5-5',
    latencyMs: 5500,
    images: 1,
    promptVersion: 'test',
    allowance: { entitled: true },
  },
};

async function png(page: Page, lines: string[]): Promise<Buffer> {
  const b64 = await page.evaluate((ls) => {
    const c = document.createElement('canvas');
    c.width = 1000;
    c.height = 80 + ls.length * 100;
    const g = c.getContext('2d') as CanvasRenderingContext2D;
    g.fillStyle = '#f2efe6';
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#111';
    g.textBaseline = 'middle';
    g.font = 'bold 54px Arial, sans-serif';
    ls.forEach((t, i) => g.fillText(t, 40, 80 + i * 100));
    return c.toDataURL('image/png').split(',')[1] as string;
  }, lines);
  return Buffer.from(b64, 'base64');
}

/** Cloud reading chosen on this computer, then the app, seeded, with only the reader reachable. */
async function seed(page: Page): Promise<string[]> {
  const external: string[] = [];
  await page.addInitScript(() => {
    window.localStorage.setItem('dawa.reading.device', 'cloud');
  });
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:|blob:)/.test(u))
      return route.continue();
    if (u.startsWith(READER)) return route.fallback();
    external.push(u);
    return route.abort();
  });
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  return external;
}

/** Answers the Worker's preflight and then every read with `respond()`. */
async function mockReader(
  context: BrowserContext,
  respond: () => { status: number; body: unknown } | 'abort',
  seen: { count: number } = { count: 0 },
): Promise<{ count: number }> {
  await context.route(`${READER}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS });
    }
    seen.count += 1;
    const r = respond();
    if (r === 'abort') return route.abort();
    return route.fulfill({
      status: r.status,
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify(r.body),
    });
  });
  return seen;
}

test('pack photo: the first-use notice, then cloud suggestions; an unsure value is amber and nothing is filled until Use', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const seen = await mockReader(context, () => ({ status: 200, body: PACK_OK }));
  const external = await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');

  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await png(page, ['(no code on this pack)']),
  });
  // Nothing is sent before the person has seen the notice.
  await expect(page.getByTestId('reading-notice')).toBeVisible();
  await expect(page.getByTestId('reading-notice')).toContainText(
    'processed by Google (Gemini) or DeepSeek',
  );
  expect(seen.count).toBe(0);
  await page.getByTestId('reading-notice-ok').click();

  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('CLD-7781', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('grn-photo-0-source')).toContainText('cloud reader');
  await expect(page.getByTestId('grn-photo-0-batch-0-conf')).toHaveAttribute('data-band', 'high');
  await expect(page.getByTestId('grn-photo-0-expiry-0-conf')).toHaveAttribute('data-band', 'low'); // unsure: amber
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue(''); // never filled silently
  await page.getByTestId('grn-photo-0-batch-0-use').click();
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('CLD-7781');

  // The notice is shown once: the next photo goes straight to the reader.
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side2.png',
    mimeType: 'image/png',
    buffer: await png(page, ['(no code on this pack)']),
  });
  await expect(page.getByTestId('reading-notice')).toHaveCount(0);
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('CLD-7781', {
    timeout: 30_000,
  });
  expect(seen.count).toBe(2);
  expect(external).toEqual([]);
});

test('invoice photo: cloud lines go through the same grid, matcher and amber checks', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  await mockReader(context, () => ({ status: 200, body: INVOICE_OK }));
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  // Wait until the catalogue is loaded (a product is offered), as a person would.
  await page.getByTestId('grn-add-line-btn').click();
  await expect(
    page.getByTestId('grn-line-product-0').locator('option[value="prod-e2e-pcm"]'),
  ).toHaveCount(1);
  await page.getByTestId('grn-photo-input').setInputFiles({
    name: 'invoice.png',
    mimeType: 'image/png',
    buffer: await png(page, ['PANADOL 500MG TABS', 'AMOXYL 500MG CAPS']),
  });
  await page.getByTestId('reading-notice-ok').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText(
    'Cloud reading found 2 line(s)',
    {
      timeout: 30_000,
    },
  );
  // The existing product matcher picked the catalogue products.
  await expect(page.getByTestId('grn-line-product-0')).toHaveValue('prod-e2e-pcm');
  await expect(page.getByTestId('grn-line-product-1')).toHaveValue('prod-e2e-amox');
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('PCM-CLD-1');
  // The line the reader was unsure of is amber and not ticked.
  await expect(page.getByTestId('grn-line-batch-1')).toHaveClass(/amber/);
  await expect(page.getByTestId('grn-post-btn')).toBeDisabled();
});

test('invoice photo: a row number in front of a name is removed, shown as "was", and can be undone', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const line = (description: string, n: number) => ({
    ...INVOICE_OK.lines[0],
    description,
    batchNo: `RN-${String(n)}`,
  });
  await mockReader(context, () => ({
    status: 200,
    body: {
      ...INVOICE_OK,
      lines: [
        line('1 PANADOL 500MG TABS', 1),
        line('2 AMOXYL 500MG CAPS', 2),
        line('3 ZENTEL TABS', 3),
      ],
    },
  }));
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await expect(
    page.getByTestId('grn-line-product-0').locator('option[value="prod-e2e-pcm"]'),
  ).toHaveCount(1);
  await page.getByTestId('grn-photo-input').setInputFiles({
    name: 'invoice.png',
    mimeType: 'image/png',
    buffer: await png(page, ['PANADOL 500MG TABS']),
  });
  await page.getByTestId('reading-notice-ok').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Cloud reading found 3', {
    timeout: 30_000,
  });
  const name = page.getByTestId('grn-line-0').getByPlaceholder('Item description');
  await expect(name).toHaveValue('PANADOL 500MG TABS');
  await expect(name).toHaveClass(/amber/);
  await expect(page.getByTestId('grn-line-was-0')).toContainText('was: 1 PANADOL 500MG TABS');
  await page.getByTestId('grn-line-was-undo-0').click();
  await expect(name).toHaveValue('1 PANADOL 500MG TABS');
  await expect(page.getByTestId('grn-line-was-0')).toHaveCount(0);
});

test('cloud reading asked for, but the computer is offline: asks, and reads on this computer on request', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const seen = await mockReader(context, () => ({ status: 200, body: PACK_OK }));
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await context.setOffline(true);
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await png(page, ['Batch No. ZT5012', 'Exp. Date 11/2027']),
  });
  await expect(page.getByTestId('reading-offline-prompt')).toContainText(
    "You're offline. Connect to the internet for cloud reading, or read on this computer now.",
  );
  // The offline models load from the network on first use in this test, so reconnect first.
  await context.setOffline(false);
  await page.getByTestId('reading-use-offline').click();
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('ZT5012', {
    timeout: 120_000,
  });
  await expect(page.getByTestId('grn-photo-0-source')).toContainText('on this device');
  expect(seen.count).toBe(0);
});

test('cloud reading over the free allowance shows the DawaTill Plus prompt, then reads on this computer', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  await mockReader(context, () => ({
    status: 402,
    body: {
      error: { code: 'allowance_exhausted', message: 'used up' },
      allowance: { entitled: false, used: 100, limit: 100, resetsOn: '2027-01-01' },
    },
  }));
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await png(page, ['Batch No. ZT5012', 'Exp. Date 11/2027']),
  });
  await page.getByTestId('reading-notice-ok').click();
  await expect(page.getByTestId('reading-upgrade-prompt')).toContainText(
    'Cloud reading is part of DawaTill Plus',
  );
  await page.getByTestId('reading-use-offline').click();
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('ZT5012', {
    timeout: 120_000,
  });
});

test('any cloud error falls back to this computer by itself and says so', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  await mockReader(context, () => ({
    status: 502,
    body: { error: { code: 'provider_error', message: 'x' } },
  }));
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await png(page, ['Batch No. ZT5012', 'Exp. Date 11/2027']),
  });
  await page.getByTestId('reading-notice-ok').click();
  await expect(page.getByTestId('grn-photo-0-fellback')).toContainText('read on this computer', {
    timeout: 120_000,
  });
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('ZT5012');
});

test('receiving the same batch again adds to it; a different expiry asks first; the record shows who and when', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-new-supplier-toggle').click();
  await page.getByTestId('grn-new-supplier-name').fill('Kampala Pharma Distributors');
  await page.getByTestId('grn-new-supplier-save').click();

  const csv = (expiry: string) =>
    [
      'Item Code,Item Description,Pack,Batch No,Expiry,Qty,Free,Unit Cost,Amount',
      `KPD-01,PANADOL 500MG TABS,10x10,B.No PCM-881,${expiry},5,0,"4,500","22,500"`,
    ].join('\n');
  const receive = async (invoiceNo: string, expiry: string) => {
    await page.getByTestId('grn-invoice-no').fill(invoiceNo);
    await page.getByTestId('grn-csv-input').setInputFiles({
      name: `${invoiceNo}.csv`,
      mimeType: 'text/csv',
      buffer: Buffer.from(csv(expiry), 'utf8'),
    });
    await page.getByTestId('grn-wizard-apply').click();
    await page.getByTestId('grn-line-verify-0').check();
  };

  await receive('INV-M-1', '08/2028');
  await expect(page.getByTestId('grn-line-merge-0')).toHaveCount(0); // a new batch
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');

  // The same batch and expiry: it adds to the batch in stock, no question.
  await receive('INV-M-2', '08/2028');
  await expect(page.getByTestId('grn-line-merge-0')).toContainText(
    'Adds to the batch already in stock',
  );
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');

  // The same batch with another expiry: amber, and posting waits for an answer.
  await receive('INV-M-3', '09/2028');
  await expect(page.getByTestId('grn-line-merge-ask-0')).toContainText(
    'already in stock with expiry 2028-08-31',
  );
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-error-banner')).toContainText('Choose what to do');
  await page.getByTestId('grn-line-merge-existing-0').click();
  await expect(page.getByTestId('grn-line-merge-0')).toContainText(
    "the batch's expiry 2028-08-31 is kept",
  );
  await page.getByTestId('grn-post-btn').click();
  await expect(page.getByTestId('grn-status-banner')).toContainText('Posted GRN-');

  // The record of the last receipt: product, batch, the batch's expiry, quantity, who and when.
  const list = page.getByTestId('recent-grns-list');
  await list.locator('li', { hasText: 'INV-M-3' }).locator('summary').click();
  await expect(page.getByTestId('grn-record-lines')).toContainText('PCM-881');
  await expect(page.getByTestId('grn-record-lines')).toContainText('2028-08-31');
  await expect(page.getByTestId('grn-record-by')).not.toBeEmpty();
});

test('the reading choice sits beside the capture buttons, applies to that capture, and can become the default', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  const seen = await mockReader(context, () => ({ status: 200, body: PACK_OK }));
  await seed(page);
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('grn-reading-mode-cloud')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('grn-reading-status')).toContainText('Cloud reading');
  await page.screenshot({ path: 'docs/screenshots/cr1-receive-reading-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: 'docs/screenshots/cr1-receive-reading-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });

  // Offline for this capture only: nothing is sent, and the offer to keep it appears.
  await page.getByTestId('grn-reading-mode-offline').click();
  await expect(page.getByTestId('grn-reading-status')).toContainText('Offline reading');
  await expect(page.getByTestId('grn-reading-make-default')).toBeVisible();
  await page.getByTestId('grn-reading-mode-cloud').click();
  await expect(page.getByTestId('grn-reading-make-default')).toHaveCount(0);
  await page.getByTestId('grn-reading-mode-offline').click();
  await page.getByTestId('grn-reading-make-default').click();
  expect(await page.evaluate(() => localStorage.getItem('dawa.reading.device'))).toBe('offline');
  expect(seen.count).toBe(0);
});

test('screenshots: the reading choice on the count screen and on a Receive line after a cloud read', async ({
  page,
  context,
}) => {
  test.setTimeout(180_000);
  await mockReader(context, () => ({ status: 200, body: PACK_OK }));
  await seed(page);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();
  await expect(page.getByTestId('oc-photo-reading-toggle').first()).toBeVisible();
  await page.screenshot({ path: 'docs/screenshots/cr1-count-reading-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: 'docs/screenshots/cr1-count-reading-dark.png' });
  await page.emulateMedia({ colorScheme: 'light' });

  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await png(page, ['(no code on this pack)']),
  });
  await page.getByTestId('reading-notice-ok').click();
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('CLD-7781', {
    timeout: 30_000,
  });
  await page.screenshot({ path: 'docs/screenshots/cr1-pack-photo-light.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({ path: 'docs/screenshots/cr1-pack-photo-dark.png' });
});

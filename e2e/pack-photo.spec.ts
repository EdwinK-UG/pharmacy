import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * P2b-2: "Read batch & expiry from a photo" on the count screen and on a Receive line. The offline
 * OCR reads a rendered pack photo on the device; suggestions are shown with a confidence and nothing
 * is filled until the clerk taps Use. Nothing may leave the machine.
 */

/** Renders printed text on a plain background and returns PNG bytes. */
async function photo(page: Page, lines: string[], size = 54): Promise<Buffer> {
  const b64 = await page.evaluate(
    ([ls, sz]) => {
      const c = document.createElement('canvas');
      c.width = 1000;
      c.height = 80 + (ls as string[]).length * 100;
      const g = c.getContext('2d') as CanvasRenderingContext2D;
      g.fillStyle = '#f2efe6';
      g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#111';
      g.textBaseline = 'middle';
      g.font = `bold ${String(sz)}px Arial, sans-serif`;
      (ls as string[]).forEach((t, i) => g.fillText(t, 40, 80 + i * 100));
      return c.toDataURL('image/png').split(',')[1] as string;
    },
    [lines, size] as const,
  );
  return Buffer.from(b64, 'base64');
}

async function seed(page: Page, external: string[]): Promise<void> {
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:|blob:)/.test(u))
      return route.continue();
    external.push(u);
    return route.abort();
  });
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
}

test('count screen: photo suggests the product, then batch and expiry; nothing is filled until Use', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const external: string[] = [];
  await seed(page, external);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();

  // Front of the pack: the product is a suggestion only.
  await page.getByTestId('oc-photo-file').setInputFiles({
    name: 'front.png',
    mimeType: 'image/png',
    buffer: await photo(page, ['PANADOL', 'Paracetamol Tablets', '500 mg'], 90),
  });
  await expect(page.getByTestId('oc-photo-product-0-value')).toContainText('Panadol', {
    timeout: 120_000,
  });
  await expect(page.getByTestId('oc-form')).toHaveCount(0); // nothing opened by itself
  await page.getByTestId('oc-photo-product-0-use').click();
  await expect(page.getByTestId('oc-form')).toBeVisible();

  // Batch side: suggestions shown, fields still empty.
  await page.getByTestId('oc-photo-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await photo(page, ['MFG: 03/2025', 'B.No. KT2305   EXP: 06/2028']),
  });
  await expect(page.getByTestId('oc-photo-batch-0-value')).toHaveText('KT2305', {
    timeout: 120_000,
  });
  await expect(page.getByTestId('oc-photo-expiry-0-value')).toHaveText('06/2028');
  await expect(page.getByTestId('oc-photo-mfg')).toContainText('03/2025');
  await expect(page.getByTestId('oc-batch')).toHaveValue('');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('');

  // Tap to accept: filled, marked "from the photo", still editable.
  await page.getByTestId('oc-photo-batch-0-use').click();
  await page.getByTestId('oc-photo-expiry-0-use').click();
  await expect(page.getByTestId('oc-batch')).toHaveValue('KT2305');
  await expect(page.getByTestId('oc-expiry')).toHaveValue('06/2028');
  await expect(page.getByTestId('oc-batch-from-photo')).toBeVisible();
  await page.getByTestId('oc-batch').fill('KT2306');
  await expect(page.getByTestId('oc-batch-from-photo')).toHaveCount(0);

  // Nothing was saved without the clerk.
  await expect(page.getByTestId('oc-line')).toHaveCount(0);
  expect(external).toEqual([]);
});

test('a photo with no readable text says so and fills nothing', async ({ page }) => {
  test.setTimeout(120_000);
  await seed(page, []);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();
  await page.getByTestId('oc-photo-file').setInputFiles({
    name: 'blank.png',
    mimeType: 'image/png',
    buffer: await photo(page, [], 40),
  });
  await expect(page.getByTestId('oc-photo-nothing')).toBeVisible({ timeout: 90_000 });
});

test('receive: a photo on a line suggests batch and expiry; Use fills the line', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await seed(page, []);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await photo(page, ['Batch No. ZT5012', 'Exp. Date 11/2027']),
  });
  await expect(page.getByTestId('grn-photo-0-batch-0-value')).toHaveText('ZT5012', {
    timeout: 120_000,
  });
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('');
  await page.getByTestId('grn-photo-0-batch-0-use').click();
  await page.getByTestId('grn-photo-0-expiry-0-use').click();
  await expect(page.getByTestId('grn-line-batch-0')).toHaveValue('ZT5012');
  await expect(page.getByTestId('grn-line-expiry-0')).toHaveValue('2027-11-30');
});

test('count screen: tapping Edit on another line lets go of the photo reading', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await seed(page, []);
  await page.getByTestId('nav-products').click();
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();

  // Count one line.
  await page.getByTestId('oc-search').fill('panadol');
  await page.getByTestId('oc-suggestion-product').first().click();
  await page.getByTestId('oc-qty').fill('1');
  await page.getByTestId('oc-expiry').fill('06/2028');
  await page.getByTestId('oc-save').click();
  await expect(page.getByTestId('oc-line')).toHaveCount(1);

  // Open another item and read a photo for it.
  await page.getByTestId('oc-search').fill('coartem');
  await page.getByTestId('oc-suggestion-product').first().click();
  await page.getByTestId('oc-photo-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await photo(page, ['Batch No. QW4411', 'EXP: 03/2029']),
  });
  await expect(page.getByTestId('oc-photo-batch-0-value')).toHaveText('QW4411', {
    timeout: 120_000,
  });

  // Edit the earlier line: the other item's reading must not follow to this form.
  await page.getByTestId('oc-edit').first().click();
  await expect(page.getByTestId('oc-photo-panel')).toHaveCount(0);
});

test('receive: a date with no label is shown as "check this", and the clerk must say it is the expiry', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await seed(page, []);
  await page.getByTestId('nav-receiving').click();
  await page.getByTestId('grn-add-line-btn').click();
  await page.getByTestId('grn-line-product-0').selectOption('prod-e2e-pcm');
  await page.getByTestId('grn-photo-0-file').setInputFiles({
    name: 'side.png',
    mimeType: 'image/png',
    buffer: await photo(page, ['Batch No. ZT5012', '11/2027']),
  });
  const chip = page.getByTestId('grn-photo-0-expiry-0-conf');
  await expect(chip).toContainText('date found, label unclear', { timeout: 120_000 });
  await expect(chip).toHaveAttribute('data-band', 'low');
  await expect(chip).toContainText('check this');
  await expect(page.getByTestId('grn-photo-0-expiry-0-use')).toHaveText("It's the expiry");
  await expect(page.getByTestId('grn-line-expiry-0')).toHaveValue('');
  await page.getByTestId('grn-photo-0-expiry-0-use').click();
  await expect(page.getByTestId('grn-line-expiry-0')).toHaveValue('2027-11-30');
});

test('receive: a photo that arrives turned 90 degrees is still read', async ({ page }) => {
  test.setTimeout(240_000);
  await seed(page, []);
  const turned = async (deg: number): Promise<Buffer> => {
    const flat = await photo(page, ['Batch No. ZT5012', 'EXP: 11/2027']);
    const b64 = await page.evaluate(
      async ([data, d]) => {
        const img = new Image();
        img.src = `data:image/png;base64,${data as string}`;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.height;
        c.height = img.width;
        const g = c.getContext('2d') as CanvasRenderingContext2D;
        g.translate(c.width / 2, c.height / 2);
        g.rotate(((d as number) * Math.PI) / 180);
        g.drawImage(img, -img.width / 2, -img.height / 2);
        return c.toDataURL('image/png').split(',')[1] as string;
      },
      [flat.toString('base64'), deg] as const,
    );
    return Buffer.from(b64, 'base64');
  };
  await page.getByTestId('nav-receiving').click();
  for (const deg of [90, 270]) {
    await page.getByTestId('grn-add-line-btn').click();
    const idx = deg === 90 ? 0 : 1;
    await page.getByTestId(`grn-line-product-${String(idx)}`).selectOption('prod-e2e-pcm');
    await page.getByTestId(`grn-photo-${String(idx)}-file`).setInputFiles({
      name: `turned-${String(deg)}.png`,
      mimeType: 'image/png',
      buffer: await turned(deg),
    });
    await expect(page.getByTestId(`grn-photo-${String(idx)}-batch-0-value`)).toHaveText('ZT5012', {
      timeout: 150_000,
    });
    await expect(page.getByTestId(`grn-photo-${String(idx)}-expiry-0-value`)).toContainText(
      '11/2027',
    );
  }
});

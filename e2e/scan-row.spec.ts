import { expect, test } from '@playwright/test';
import { openApp, openShiftOnPos, waitForSearchReady } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';
import { installFakeCamera } from './fake-camera.js';

const PANADOL_CODE = '6161100123456';

test('Sell (1280): search and the split scan control share one row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  const field = page.getByTestId('pos-search-input');
  const options = page.getByTestId('pos-scan-options');
  const phone = page.getByTestId('pos-phone-link');
  const [f, p, o] = await Promise.all([
    field.boundingBox(),
    phone.boundingBox(),
    options.boundingBox(),
  ]);
  expect(f && p && o).toBeTruthy();
  if (f && p && o) {
    for (const b of [f, p, o]) expect(Math.round(b.height)).toBe(44);
    const mid = (b: { y: number; height: number }) => b.y + b.height / 2;
    expect(Math.abs(mid(f) - mid(p))).toBeLessThanOrEqual(1);
    expect(Math.abs(mid(f) - mid(o))).toBeLessThanOrEqual(1);
    expect(p.x).toBeGreaterThan(f.x + f.width - 1);
    expect(Math.abs(o.x - (p.x + p.width))).toBeLessThanOrEqual(1);
  }
  expect(await options.getAttribute('data-variant')).toBe('secondary');
  expect(await phone.getAttribute('data-variant')).toBe('secondary');
  await expect(phone).toHaveAccessibleName('Connect phone');
  await expect(options).toHaveAccessibleName('Scan options');
  await expect(options).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('scan-camera-btn')).toHaveCount(0);
  // no visible "Scan or search" label: the field is named for screen readers
  await expect(page.getByRole('textbox', { name: 'Scan or search' })).toBeVisible();
  const label = await page.locator('label[for="pos-search"]').boundingBox();
  expect(label === null || (label.width <= 1 && label.height <= 1)).toBe(true);
  // even padding round the card
  const card = await page
    .locator('section', { has: page.getByTestId('pos-search-input') })
    .first()
    .boundingBox();
  if (card && f && o) {
    const left = f.x - card.x;
    const right = card.x + card.width - (o.x + o.width);
    const top = f.y - card.y;
    const bottom = card.y + card.height - (f.y + f.height);
    for (const v of [right, top, bottom]) expect(Math.abs(v - left)).toBeLessThanOrEqual(3);
  }
});

test('Sell (1280): a camera scan adds the line and the field keeps the focus', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await installFakeCamera(page, PANADOL_CODE);
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);
  await page.getByTestId('pos-scan-options').click();
  await page.getByTestId('scan-camera-btn').click();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500', { timeout: 15_000 });
  await expect(page.getByRole('dialog', { name: 'Scan with camera' })).toHaveCount(0);
  await expect(page.getByTestId('pos-search-input')).toBeFocused();
});

test('Sell: a keyboard-mode barcode scanner adds a line with the search field unfocused', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);

  const options = page.getByTestId('pos-scan-options');
  await options.focus();
  await expect(options).toBeFocused();
  const enterWasCancelled = await page.evaluate((code) => {
    // Deliver the burst in one browser task so runner scheduling cannot mimic a slow scanner.
    const focused = document.activeElement;
    if (!focused) throw new Error('The scanner needs a focused element');
    for (const key of code) {
      focused.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    }
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    return !focused.dispatchEvent(enter);
  }, PANADOL_CODE);

  expect(enterWasCancelled).toBe(true);
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(page.getByRole('dialog', { name: 'Scan with camera' })).toHaveCount(0);
  await expect(options).toHaveAttribute('aria-expanded', 'false');
});

test('Sell: a narrow desktop keeps both choices and supports keyboard selection', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route('**/v1/link/create', (route) => route.abort());
  await openApp(page);
  const options = page.getByTestId('pos-scan-options');
  const phone = page.getByTestId('pos-phone-link');
  await expect(phone).toHaveText('Connect phone');
  await phone.click();
  const phoneDialog = page.getByRole('dialog', { name: 'Connect phone' });
  await expect(phoneDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(phone).toBeFocused();

  await page.keyboard.press('Tab');
  await expect(options).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(options).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Tab');
  const phoneChoice = page.getByRole('button', { name: 'Connect phone', exact: true }).last();
  await expect(phoneChoice).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(phoneDialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(options).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'This camera' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(options).toBeFocused();
  await expect(options).toHaveAttribute('aria-expanded', 'false');
});

test('Sell: dismissing scan options leaves the search in place', async ({ page }) => {
  await openApp(page);
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  const search = page.getByTestId('pos-search-input');
  const results = page.getByTestId('pos-search-results');
  const options = page.getByTestId('pos-scan-options');
  await search.fill('pcm');
  await expect(results).toContainText('Panadol');

  await options.press('Enter');
  const camera = page.getByRole('button', { name: 'This camera' });
  await expect(camera).toBeVisible();
  await camera.focus();
  await camera.press('Escape');
  await expect(options).toBeFocused();
  await expect(options).toHaveAttribute('aria-expanded', 'false');
  await expect(search).toHaveValue('pcm');
  await expect(results).toContainText('Panadol');

  await options.press('Enter');
  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('button', { name: 'Connect phone', exact: true }).last(),
  ).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(camera).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(options).toHaveAttribute('aria-expanded', 'false');
  await expect(options).not.toBeFocused();
  await expect(search).toHaveValue('pcm');
  await expect(results).toContainText('Panadol');
});

/** The field, Camera and Phone are on one line and `height` px tall (all three). */
async function expectOneRow(
  page: import('@playwright/test').Page,
  ids: [string, string, string],
  height: number,
): Promise<void> {
  const [f, c, p] = await Promise.all(ids.map((id) => page.getByTestId(id).boundingBox()));
  expect(f && c && p).toBeTruthy();
  if (f && c && p) {
    for (const b of [f, c, p]) expect(Math.round(b.height)).toBe(height);
    expect(Math.abs(f.y - c.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(f.y - p.y)).toBeLessThanOrEqual(1);
    expect(c.x).toBeGreaterThan(f.x + f.width - 1);
    expect(p.x).toBeGreaterThan(c.x + c.width - 1);
  }
}

test('Products, Receive and Stock count (1280): the same row, one line', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  await goTo(page, 'nav-products');
  await expectOneRow(page, ['products-search', 'scan-camera-btn', 'products-phone-link'], 44);

  // Receive's row sits among small form fields, so it is 36px on a large screen
  await goTo(page, 'nav-receiving');
  await expectOneRow(page, ['grn-scan-tick', 'grn-scan-camera', 'grn-scan-phone'], 36);

  // Stock count: the pack-photo controls are on their own line BELOW the row, not inside it
  await goTo(page, 'nav-products');
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();
  await expect(page.getByTestId('oc-search')).toBeVisible();
  await expectOneRow(page, ['oc-search', 'scan-camera-btn', 'oc-phone-link'], 44);
  await expectPackPhotoBelowAndWhole(page);
});

test('Stock count and Receive (390 phone width): icons only, one 44px row, nothing clipped', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApp(page);
  await goTo(page, 'nav-receiving');
  const rc = page.getByTestId('grn-scan-camera');
  expect((await rc.innerText()).trim()).toBe('');
  const [tf, tc] = await Promise.all([
    page.getByTestId('grn-scan-tick').boundingBox(),
    rc.boundingBox(),
  ]);
  if (tf && tc) {
    expect(Math.round(tc.height)).toBe(44);
    expect(Math.abs(tf.y - tc.y)).toBeLessThanOrEqual(1);
  }
  await goTo(page, 'nav-products');
  await page.getByTestId('count-opening-stock-btn').click();
  await page.getByTestId('oc-start').click();
  await expect(page.getByTestId('oc-search')).toBeVisible();
  const [f, c] = await Promise.all([
    page.getByTestId('oc-search').boundingBox(),
    page.getByTestId('scan-camera-btn').boundingBox(),
  ]);
  if (f && c) {
    expect(Math.round(c.height)).toBe(44);
    expect(Math.abs(f.y + f.height / 2 - (c.y + c.height / 2))).toBeLessThanOrEqual(1);
  }
  await expectPackPhotoBelowAndWhole(page);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
});

async function expectPackPhotoBelowAndWhole(page: import('@playwright/test').Page): Promise<void> {
  const field = await page.getByTestId('oc-search').boundingBox();
  const photo = page.getByTestId('oc-photo-camera');
  const pb = await photo.boundingBox();
  expect(field && pb).toBeTruthy();
  if (field && pb) expect(pb.y).toBeGreaterThanOrEqual(field.y + field.height);
  // the button text is whole (not cut off or overlapping)
  expect(await photo.evaluate((n) => n.scrollWidth <= n.clientWidth + 1)).toBe(true);
}

test.describe('touch screens keep the 44px size on Receive (a tablet or a touch laptop)', () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const width of [820, 1100]) {
    test(`Receive scan row at ${String(width)}px with a coarse pointer: field and both buttons 44px`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 900 });
      await openApp(page);
      await goTo(page, 'nav-receiving');
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
      await expectOneRow(page, ['grn-scan-tick', 'grn-scan-camera', 'grn-scan-phone'], 44);
    });
  }
});

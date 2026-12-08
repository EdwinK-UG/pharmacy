import { expect, test } from '@playwright/test';
import { openApp, openShiftOnPos, waitForSearchReady } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';
import { installFakeCamera } from './fake-camera.js';

/**
 * The scan row: the field, Camera and Phone on ONE line, all 44px tall, outline buttons of the same
 * weight (filled teal is for the main action), with the field keeping the focus after a scan.
 */
const PANADOL_CODE = '6161100123456';

test('Sell (1280): the field, Camera and Phone share one row; no filled button; no visible label', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  const field = page.getByTestId('pos-search-input');
  const camera = page.getByTestId('scan-camera-btn');
  const phone = page.getByTestId('pos-phone-link');
  const [f, c, p] = await Promise.all([
    field.boundingBox(),
    camera.boundingBox(),
    phone.boundingBox(),
  ]);
  expect(f && c && p).toBeTruthy();
  if (f && c && p) {
    for (const b of [f, c, p]) expect(Math.round(b.height)).toBe(44);
    const mid = (b: { y: number; height: number }) => b.y + b.height / 2;
    expect(Math.abs(mid(f) - mid(c))).toBeLessThanOrEqual(1);
    expect(Math.abs(mid(f) - mid(p))).toBeLessThanOrEqual(1);
    // left to right: field, Camera, Phone
    expect(c.x).toBeGreaterThan(f.x + f.width - 1);
    expect(p.x).toBeGreaterThan(c.x + c.width - 1);
  }
  // the same weight, and neither is the filled primary button
  expect(await camera.getAttribute('data-variant')).toBe('secondary');
  expect(await phone.getAttribute('data-variant')).toBe('secondary');
  // words on both buttons at this width; the full names stay as aria-label and title
  await expect(camera).toContainText('This camera');
  await expect(phone).toContainText('Other phone');
  await expect(camera).toHaveAttribute('aria-label', 'Scan with this device’s camera');
  await expect(phone).toHaveAttribute('aria-label', 'Scan with another phone');
  await expect(camera).toHaveAttribute('title', 'Scan with this device’s camera');
  // no visible "Scan or search" label: the field is named for screen readers
  await expect(page.getByRole('textbox', { name: 'Scan or search' })).toBeVisible();
  const label = await page.locator('label[for="pos-search"]').boundingBox();
  expect(label === null || (label.width <= 1 && label.height <= 1)).toBe(true);
  // even padding round the card
  const card = await page
    .locator('section', { has: page.getByTestId('pos-search-input') })
    .first()
    .boundingBox();
  if (card && f && p) {
    const left = f.x - card.x;
    const right = card.x + card.width - (p.x + p.width);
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

  const camera = page.getByTestId('scan-camera-btn');
  await camera.focus();
  await expect(camera).toBeFocused();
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
});

test('Sell: a 1100px window keeps both scan choices named on one line', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await openApp(page);
  const camera = page.getByTestId('scan-camera-btn');
  const phone = page.getByTestId('pos-phone-link');
  await expect(camera).toBeVisible();
  await expect(camera).toHaveText('This camera');
  await expect(phone).toHaveText('Other phone');
  await expect(camera).toHaveAttribute('aria-label', 'Scan with this device’s camera');
  await expect(phone).toHaveAttribute('aria-label', 'Scan with another phone');
  const [f, c, p] = await Promise.all([
    page.getByTestId('pos-search-input').boundingBox(),
    camera.boundingBox(),
    phone.boundingBox(),
  ]);
  if (f && c && p) {
    expect(Math.round(c.height)).toBe(44);
    expect(Math.abs(f.y + f.height / 2 - (c.y + c.height / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(p.y - c.y)).toBeLessThanOrEqual(1);
  }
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

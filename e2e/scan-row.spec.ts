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
  await expect(camera).toContainText('Camera');
  await expect(phone).toContainText('Phone');
  await expect(camera).toHaveAttribute('aria-label', 'Scan with camera');
  await expect(phone).toHaveAttribute('aria-label', 'Scan with my phone');
  await expect(camera).toHaveAttribute('title', 'Scan with camera');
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

test('Sell: when the row is narrow (a 1100px window, two columns) the words drop and the icons stay, with names', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await openApp(page);
  const camera = page.getByTestId('scan-camera-btn');
  const phone = page.getByTestId('pos-phone-link');
  await expect(camera).toBeVisible();
  expect(((await camera.innerText()) ?? '').trim()).toBe('');
  await expect(camera).toHaveAttribute('aria-label', 'Scan with camera');
  await expect(phone).toHaveAttribute('aria-label', 'Scan with my phone');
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

test('Products and Receive: the same row, field first, one line, 44px', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  await goTo(page, 'nav-products');
  for (const [fieldId, cameraId, phoneId] of [
    ['products-search', 'scan-camera-btn', 'products-phone-link'],
  ] as const) {
    const [f, c, p] = await Promise.all([
      page.getByTestId(fieldId).boundingBox(),
      page.getByTestId(cameraId).boundingBox(),
      page.getByTestId(phoneId).boundingBox(),
    ]);
    expect(f && c && p).toBeTruthy();
    if (f && c && p) {
      for (const b of [f, c, p]) expect(Math.round(b.height)).toBe(44);
      expect(Math.abs(f.y - c.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(f.y - p.y)).toBeLessThanOrEqual(1);
      expect(p.x).toBeGreaterThan(c.x);
    }
  }
  await goTo(page, 'nav-receiving');
  const [f, c, p] = await Promise.all([
    page.getByTestId('grn-scan-tick').boundingBox(),
    page.getByTestId('grn-scan-camera').boundingBox(),
    page.getByTestId('grn-scan-phone').boundingBox(),
  ]);
  expect(f && c && p).toBeTruthy();
  if (f && c && p) {
    for (const b of [f, c, p]) expect(Math.round(b.height)).toBe(44);
    expect(Math.abs(f.y - c.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(f.y - p.y)).toBeLessThanOrEqual(1);
  }
});

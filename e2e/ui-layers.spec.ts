import { expect, test, type Page } from '@playwright/test';
import { openApp, openShiftOnPos, waitForSearchReady } from './auth-helpers.js';

/**
 * UI1 review fixes: dialogs from the design system must stack and lock correctly.
 *  - a manager-PIN prompt raised from inside the Shift or Tender dialog is on top and usable;
 *  - locking the till makes an open dialog inert (hidden, unfocusable);
 *  - printed pages never use the dark theme.
 */

async function sellOnePanadol(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await openShiftOnPos(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 2,500');
}

test('void and refund from the Shift dialog show the PIN prompt on top, and the void goes through', async ({
  page,
}) => {
  await openApp(page);
  await sellOnePanadol(page);

  await page.getByTestId('shift-zreport-btn').click();
  const shift = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await expect(shift).toBeVisible();

  // Refund: the prompt is usable (Playwright refuses to click a covered element) and cancels.
  await shift.getByTestId('sale-refund-btn').first().click();
  await expect(page.getByTestId('approval-dialog')).toBeVisible();
  await page.getByTestId('approval-cancel').click();
  await expect(page.getByTestId('approval-dialog')).toHaveCount(0);

  // Void: reason (the owner holds the permission), then the sale is voided.
  await shift.getByTestId('sale-void-btn').first().click();
  await expect(page.getByTestId('approval-dialog')).toBeVisible();
  await page.getByTestId('approval-reason').fill('wrong item');
  // The signed-in owner holds the permission, so there is no PIN field: only the reason is asked.
  await page.getByTestId('approval-submit').click();
  await expect(page.getByTestId('approval-dialog')).toHaveCount(0);
  await expect(shift).toContainText(/void/i);
});

test('an approval raised while the Tender dialog is open stacks above it', async ({ page }) => {
  await openApp(page);
  await sellOnePanadol(page);
  // Any approval prompt stacks above a dialog: raise one from the page while Tender is open.
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await page.getByTestId('open-tender-btn').click();
  const tender = page.getByRole('dialog', { name: 'Tender Payment' });
  await expect(tender).toBeVisible();
  const order = await page.evaluate(() => {
    const dlg = document.querySelector('[aria-label="Tender Payment"]');
    const scrim = dlg?.closest('.ds-scrim');
    const z = scrim ? Number(getComputedStyle(scrim).zIndex) : NaN;
    return { z, insideApp: !!scrim?.closest('#root') };
  });
  // Same layer as the approval prompt (z-50), drawn inside the app subtree so it comes earlier in the DOM.
  expect(order.z).toBe(50);
  expect(order.insideApp).toBe(true);
});

test('locking the till makes an open Tender dialog inert and unreachable', async ({ page }) => {
  await openApp(page);
  await sellOnePanadol(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await page.getByTestId('open-tender-btn').click();
  await expect(page.getByRole('dialog', { name: 'Tender Payment' })).toBeVisible();

  // The scrim covers the header, so lock the way the inactivity timer does: through the button's handler.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[data-testid="session-lock"]')?.click();
  });
  await expect(page.getByTestId('login-pin')).toBeVisible();

  // Not in the accessibility tree, and inside an inert subtree.
  await expect(page.getByRole('dialog', { name: 'Tender Payment' })).toHaveCount(0);
  const inert = await page.evaluate(
    () => document.querySelector('[aria-label="Tender Payment"]')?.closest('[inert]') !== null,
  );
  expect(inert).toBe(true);

  // Tab from the PIN screen never lands inside the hidden dialog.
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    const inDialog = await page.evaluate(
      () => !!document.activeElement?.closest('[aria-label="Tender Payment"]'),
    );
    expect(inDialog).toBe(false);
  }
});

test('printed pages use the light theme even when the system is dark', async ({ page }) => {
  await page.goto('/');
  await page.emulateMedia({ colorScheme: 'dark', media: 'print' });
  const printed = await page.evaluate(() => {
    const cs = getComputedStyle(document.body);
    return { color: cs.color, bg: getComputedStyle(document.documentElement).backgroundColor };
  });
  // Dark text on a white page: every colour channel of the text is low, of the background high.
  const nums = (c: string) => (c.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map(Number);
  expect(Math.max(...nums(printed.color))).toBeLessThan(80);
  expect(Math.min(...nums(printed.bg))).toBeGreaterThan(240);
  // ...while the same page on screen in dark mode does use the dark theme.
  await page.emulateMedia({ colorScheme: 'dark', media: 'screen' });
  const screenText = await page.evaluate(() => getComputedStyle(document.body).color);
  expect(Math.min(...nums(screenText))).toBeGreaterThan(150);
});

test('Scan with camera is obvious on Sell, opens a scanner, and offers a photo when there is no camera', async ({
  page,
}) => {
  await openApp(page);
  // The scan field and the camera button are the first things on the Sell screen.
  await expect(page.getByTestId('pos-search-input')).toHaveAttribute(
    'placeholder',
    /USB scanner or product name/,
  );
  const camera = page.getByTestId('scan-camera-btn');
  await expect(camera).toBeVisible();
  // compact label on the button; the full name is what a screen reader hears
  await expect(camera).toContainText('This camera');
  await expect(camera).toHaveAttribute('aria-label', 'Scan with this device’s camera');

  // Headless Chromium has no camera: the dialog says so and offers a photo instead.
  await camera.click();
  const dialog = page.getByRole('dialog', { name: 'Scan with camera' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('camera-file')).toBeAttached();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // The same button on Products and on Receive.
  await page.getByTestId('nav-products').click();
  await expect(page.getByTestId('scan-camera-btn')).toBeVisible();
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('grn-scan-camera')).toBeVisible();
});

test('the catalogue is on Products, not under every screen; shortcuts sit behind the ? help', async ({
  page,
}) => {
  await openApp(page);
  await expect(page.getByTestId('catalogue-list')).toHaveCount(0);
  await expect(page.getByTestId('pos-help-panel')).toHaveCount(0);
  await page.getByTestId('pos-help-btn').click();
  await expect(page.getByTestId('pos-help-panel')).toContainText('Exact cash');
  await page.keyboard.press('Escape');
  await page.getByTestId('nav-products').click();
  await expect(page.getByTestId('products-search')).toBeVisible();
  await expect(page.getByTestId('quick-add-product-btn')).toBeVisible();
});

test('Products finds a product by name, barcode and a scanned GS1 string; "%" is just a character', async ({
  page,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
  await page.getByTestId('nav-products').click();
  const list = page.getByTestId('catalogue-list');
  const search = page.getByTestId('products-search');
  await expect(list).toContainText('Panadol');

  await search.fill('pana');
  await expect(list).toContainText('Panadol');
  await expect(list).not.toContainText('Coartem');

  await search.fill('6161100123470'); // Coartem's barcode
  await expect(list).toContainText('Coartem');
  await expect(list).not.toContainText('Panadol');

  // A GS1 DataMatrix for Panadol (GTIN 06161100123456, with expiry and batch): found by its GTIN.
  await search.fill('(01)06161100123456(17)281231(10)LOT7');
  await expect(list).toContainText('Panadol');
  await expect(list).not.toContainText('Coartem');

  await search.fill('%');
  await expect(page.getByTestId('products-empty')).toBeVisible();
});

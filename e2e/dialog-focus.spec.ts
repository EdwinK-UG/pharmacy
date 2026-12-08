import { expect, test } from '@playwright/test';
import {
  CASHIER,
  openApp,
  openShiftOnPos,
  seedUsers,
  switchTo,
  waitForSearchReady,
} from './auth-helpers.js';

/**
 * Where focus goes when a dialog closes. The shared Modal gives it back to the button that opened the
 * dialog, unless focus was lost with the dialog; a caller that has put it somewhere on purpose keeps it.
 *   - Tender (Escape or Cancel): the search field (the cashier is mid-sale and keyboard-first)
 *   - Shift, Camera, manager PIN: the button that opened them
 */
async function seed(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(async () => {
    await (
      window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> }
    ).__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
}

async function addPanadol(page: import('@playwright/test').Page): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible();
  await search.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
}

test('Tender: Escape and Cancel close it and put the focus in the search field', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  await seed(page);
  await openShiftOnPos(page);
  await addPanadol(page);

  const tender = page.getByRole('dialog', { name: 'Tender Payment' });
  await page.getByTestId('open-tender-btn').click();
  await expect(tender).toBeVisible();
  // the dialog has taken the focus, so its keyboard handlers are in place
  await expect(tender).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tender).toHaveCount(0);
  await expect(page.getByTestId('pos-search-input')).toBeFocused();

  await page.getByTestId('open-tender-btn').click();
  await expect(tender).toBeVisible();
  await expect(tender).toBeFocused();
  await tender.getByRole('button', { name: /^Cancel/ }).click();
  await expect(tender).toHaveCount(0);
  await expect(page.getByTestId('pos-search-input')).toBeFocused();
});

test('Shift and Camera dialogs give the focus back to the button that opened them', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  await seed(page);
  await openShiftOnPos(page);

  const shiftBtn = page.getByTestId('shift-zreport-btn');
  await shiftBtn.focus();
  await shiftBtn.press('Enter');
  const shift = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await expect(shift).toBeVisible();
  await shift.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(shift).toHaveCount(0);
  await expect(shiftBtn).toBeFocused();

  const options = page.getByTestId('pos-scan-options');
  await options.press('Enter');
  const camera = page.getByTestId('scan-camera-btn');
  await camera.focus();
  await camera.press('Enter');
  const scanner = page.getByRole('dialog', { name: 'Scan with camera' });
  await expect(scanner).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(scanner).toHaveCount(0);
  await expect(options).toBeFocused();
});

test('The manager PIN dialog gives the focus back to the Disc button that opened it', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  await seed(page);
  await seedUsers(page);
  await switchTo(page, CASHIER.name, CASHIER.pin);
  await openShiftOnPos(page);
  await addPanadol(page);

  const disc = page.getByTestId('cart-line-discount').first();
  await disc.focus();
  await disc.press('Enter');
  const dialog = page.getByTestId('approval-dialog');
  await expect(dialog).toBeVisible();
  await page.getByTestId('approval-cancel').click();
  await expect(dialog).toHaveCount(0);
  await expect(disc).toBeFocused();
});

test('The manager PIN dialog: Escape also gives the focus back to the Disc button', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openApp(page);
  await seed(page);
  await seedUsers(page);
  await switchTo(page, CASHIER.name, CASHIER.pin);
  await openShiftOnPos(page);
  await addPanadol(page);

  const disc = page.getByTestId('cart-line-discount').first();
  await disc.focus();
  await disc.press('Enter');
  const dialog = page.getByTestId('approval-dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(disc).toBeFocused();
});

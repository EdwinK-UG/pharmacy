import { expect, test, type Locator, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';

/**
 * RX1: the receiving grid shows every value in full without clicking into the cell. A 12-character
 * batch and a 40-character product name (made-up) fit at the pilot laptop width, 1366x768, and the
 * page does not scroll sideways. With RX1_SHOTS=<prefix> it also writes the screenshots that go
 * under docs/screenshots/.
 */
const LINES = [
  {
    name: 'ZEDOMOL EXTRA STRENGTH FILM-COATED TABS',
    pack: '10x10',
    batch: 'BDAUV0079XYZ',
    expiry: '2028-09-30',
    qty: '120',
    cost: '1250000',
  },
  {
    name: 'QUILLEX PAEDIATRIC SYRUP 100ML BOTTLE',
    pack: '1x100ml',
    batch: 'QX-2409-0042',
    expiry: '2027-12-31',
    qty: '24',
    cost: '8500',
  },
  {
    name: 'BRANTIL CREAM',
    pack: '30g',
    batch: 'BRN0001',
    expiry: '2028-01-31',
    qty: '6',
    cost: '3200',
  },
];

async function noClip(el: Locator): Promise<void> {
  await expect
    .poll(() =>
      el.evaluate((n) => (n as HTMLElement).scrollWidth <= (n as HTMLElement).clientWidth),
    )
    .toBe(true);
  await expect
    .poll(() =>
      el.evaluate((n) => (n as HTMLElement).scrollHeight <= (n as HTMLElement).clientHeight),
    )
    .toBe(true);
}

async function fillGrid(page: Page): Promise<void> {
  await openApp(page);
  await page.getByTestId('nav-receiving').click();
  await expect(page.getByTestId('receiving-view')).toBeVisible();
  for (const [i, l] of LINES.entries()) {
    await page.getByTestId('grn-add-line-btn').click();
    const row = page.getByTestId(`grn-line-${String(i)}`);
    await row.getByPlaceholder('Item description').fill(l.name);
    await row.locator('td:nth-child(3) input').fill(l.pack);
    await page.getByTestId(`grn-line-batch-${String(i)}`).fill(l.batch);
    await page.getByTestId(`grn-line-expiry-${String(i)}`).fill(l.expiry);
    await row.getByTitle('Invoiced qty').fill(l.qty);
    await row.getByTitle('Received qty').fill(l.qty);
    await row.locator('td:nth-child(7) input').fill(l.cost);
  }
}

test('RX1 Receiving: batch, name, pack, qty and cost are fully visible at 1366x768', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await fillGrid(page);
  for (const [i, l] of LINES.entries()) {
    const row = page.getByTestId(`grn-line-${String(i)}`);
    await expect(row.getByPlaceholder('Item description')).toHaveValue(l.name);
    await noClip(row.getByPlaceholder('Item description'));
    await noClip(page.getByTestId(`grn-line-batch-${String(i)}`));
    await noClip(page.getByTestId(`grn-line-expiry-${String(i)}`));
    await noClip(row.locator('td:nth-child(3) input'));
    await noClip(row.getByTitle('Invoiced qty'));
    await noClip(row.getByTitle('Received qty'));
    await noClip(row.getByTitle('Free qty'));
    await noClip(row.locator('td:nth-child(7) input'));
  }
  // no sideways page scroll
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`RX1 Receiving: screenshot ${scheme} (opt-in)`, async ({ page }) => {
    const prefix = process.env['RX1_SHOTS'];
    test.skip(!prefix, 'opt-in: set RX1_SHOTS=<file prefix>');
    await page.setViewportSize({ width: 1366, height: 768 });
    await page.emulateMedia({ colorScheme: scheme });
    await fillGrid(page);
    await page
      .locator('table')
      .first()
      .screenshot({ path: `${prefix}-${scheme}.png` });
  });
}

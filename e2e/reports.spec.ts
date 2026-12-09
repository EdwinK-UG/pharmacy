import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { strFromU8, unzipSync } from 'fflate';
import {
  CASHIER,
  openApp,
  OWNER,
  PHARMACIST,
  seedUsers,
  signInOwner,
  switchTo,
  waitForSearchReady,
} from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

async function seedAndSell(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  for (const [text, hit] of [
    ['pcm', 'Panadol'],
    ['amox', 'Amoxyl'],
    ['coartem', 'Coartem'],
  ] as const) {
    await search.fill(text);
    await expect(page.getByTestId('pos-search-results')).toContainText(hit);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 26,000');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 26,000');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
}

test('dashboard shows local sales and saves card choices per user', async ({ page, context }) => {
  await openApp(page);
  await seedAndSell(page);
  await seedUsers(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller));
  await context.setOffline(true);

  await page.getByTestId('nav-dashboard').click();
  const dashboard = page.getByTestId('dashboard-view');
  await expect(dashboard.getByRole('region', { name: 'Net sales' })).toContainText('UGX 26,000');
  const staff = dashboard.getByRole('region', { name: 'Sales by staff' });
  await expect(staff.getByRole('row').filter({ hasText: OWNER.name })).toContainText('26,000');
  await expect(
    dashboard.getByRole('region', { name: 'Completed sales' }).getByText('1', { exact: true }),
  ).toBeVisible();
  await expect(dashboard.getByRole('region', { name: 'Device sync' })).toContainText('Sync off');
  await expect(dashboard.getByRole('region', { name: 'Last backup' })).toBeVisible();
  await dashboard.getByRole('button', { name: 'Yesterday' }).click();
  await expect(dashboard.getByRole('region', { name: 'Net sales' })).toContainText('UGX 0');
  await dashboard.getByRole('button', { name: 'Today' }).click();
  await expect(dashboard.getByRole('region', { name: 'Net sales' })).toContainText('UGX 26,000');

  await dashboard.getByText('Choose cards', { exact: true }).click();
  await dashboard.getByRole('checkbox', { name: 'Net sales' }).uncheck();
  await expect(dashboard.getByRole('region', { name: 'Net sales' })).toHaveCount(0);
  await page.getByTestId('nav-retail-pos').click();
  await page.getByTestId('nav-dashboard').click();
  await expect(dashboard.getByRole('region', { name: 'Sales by staff' })).toBeVisible();
  await expect(dashboard.getByRole('region', { name: 'Net sales' })).toHaveCount(0);

  await context.setOffline(false);
  await switchTo(page, CASHIER.name, CASHIER.pin);
  await expect(page.getByTestId('nav-dashboard')).toHaveCount(0);
  await expect(dashboard).toHaveCount(0);
  await switchTo(page, PHARMACIST.name, PHARMACIST.pin);
  if (!(await dashboard.isVisible())) await page.getByTestId('nav-dashboard').click();
  await expect(dashboard.getByRole('region', { name: 'Net sales' })).toContainText('UGX 26,000');
  await expect(dashboard.getByRole('region', { name: 'Last backup' })).toHaveCount(0);
  await dashboard.getByText('Choose cards', { exact: true }).click();
  await expect(dashboard.getByRole('checkbox', { name: 'Last backup' })).toHaveCount(0);
});

test('pins Reports charts offline with saved filters and current Reports access', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  await openApp(page);
  await seedAndSell(page);
  await seedUsers(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller));
  await context.setOffline(true);

  const dashboard = page.getByTestId('dashboard-view');
  const pins = dashboard.getByTestId('dashboard-pinned-charts');
  await page.getByTestId('nav-dashboard').click();
  await dashboard.getByText('Choose cards', { exact: true }).click();
  await dashboard.getByRole('checkbox', { name: 'Net sales' }).uncheck();
  await expect(pins).toHaveCount(0);

  const showSalesChart = async () => {
    await page.getByTestId('nav-reports').click();
    await page.getByTestId('rpt-pick-sales').click();
    await page.getByRole('button', { name: 'Chart', exact: true }).click();
  };
  const pin = page.getByRole('button', { name: 'Pin to Dashboard' });
  await showSalesChart();
  await page.getByRole('button', { name: 'Last 7 days' }).click();
  await page.getByTestId('rpt-channel').selectOption('retail');
  await page.getByRole('combobox', { name: 'Metric' }).selectOption('completed-transactions');
  await page.getByRole('combobox', { name: 'Chart type' }).selectOption('columns');
  await pin.click();
  await expect(page.getByRole('status').filter({ hasText: 'Sales trend pinned' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Metric' }).selectOption('top-products');
  await expect(pin).toHaveCount(0);

  await page.getByTestId('rpt-pick-expiry-risk').click();
  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  const expiryDay = page.getByTestId('rpt-day');
  const asOf = new Date(await expiryDay.inputValue());
  asOf.setUTCDate(asOf.getUTCDate() + 3);
  await expiryDay.fill(asOf.toISOString().slice(0, 10));
  await page.getByTestId('rpt-horizon').selectOption('6');
  const expiryResult = page.getByTestId('rpt-chart');
  await expect(expiryResult).toContainText('Projected as at');
  const expiryContext = await expiryResult.getByText(/Local ledger snapshot/).innerText();
  const expiryTotal = await expiryResult.getByTestId('rpt-chart-total').innerText();
  await pin.click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Near-expiry batches pinned' }),
  ).toBeVisible();

  await page.reload();
  await signInOwner(page);
  await page.getByTestId('nav-dashboard').click();
  const sales = pins.getByRole('region', { name: 'Completed transactions' });
  const expiry = pins.getByRole('region', { name: 'On-hand batches by expiry' });
  await expect(sales.getByTestId('rpt-chart-total')).toHaveText('1 transaction');
  await expect(sales).toContainText('retail only');
  await expect(sales).toContainText('Refreshed from this device’s ledger');
  await expect(sales.locator('svg')).toBeVisible();
  await expect(sales.locator('polyline')).toHaveCount(0);
  await sales.getByText('View chart values').click();
  await expect(sales.getByRole('row')).toHaveCount(8);

  await expect(expiry).toContainText(expiryContext.replace(/^.* · /, ''));
  await expect(expiry).toContainText('6 months from');
  await expect(expiry.getByTestId('rpt-chart-total')).toHaveText(expiryTotal);
  await expect(dashboard.getByRole('region', { name: 'Net sales', exact: true })).toHaveCount(0);
  await dashboard.getByText('Choose cards', { exact: true }).click();
  const expiryChoice = dashboard.getByRole('checkbox', { name: 'Near-expiry batches' });
  await expect(expiryChoice).toBeChecked();
  await expiryChoice.click();
  await expect(expiryChoice).toHaveCount(0);
  await expect(expiry).toHaveCount(0);
  await expect(sales).toBeVisible();

  await switchTo(page, PHARMACIST.name, PHARMACIST.pin);
  await page.getByTestId('nav-dashboard').click();
  await expect(pins).toHaveCount(0);
  await showSalesChart();
  await pin.click();
  await expect(page.getByRole('status').filter({ hasText: 'Sales trend pinned' })).toBeVisible();

  await switchTo(page, OWNER.name, OWNER.pin);
  await goTo(page, 'nav-users');
  await page.getByTestId('users-password').fill(OWNER.password);
  await page.getByTestId('users-unlock').click();
  await page.getByTestId('role-pick').selectOption('pharmacist');
  await page.getByTestId('perm-reports.view').selectOption('deny');
  await page.getByTestId('role-save').click();
  await expect(page.getByTestId('users-ok')).toHaveText('Role saved.');
  await switchTo(page, PHARMACIST.name, PHARMACIST.pin);
  await expect(page.getByTestId('nav-dashboard')).toHaveCount(0);
  await expect(page.getByTestId('nav-reports')).toHaveCount(0);
  await expect(pins).toHaveCount(0);

  await switchTo(page, OWNER.name, OWNER.pin);
  await page.getByTestId('nav-dashboard').click();
  await expect(sales).toBeVisible();
  await expect(expiry).toHaveCount(0);
});

test('M13 reports: sales and profit on screen, Excel and PDF export offline with the licence watermark, costs hidden from a cashier', async ({
  page,
  context,
}) => {
  const external: string[] = [];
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
    external.push(url);
    return route.abort();
  });

  const licence = await openApp(page);
  await seedAndSell(page);
  await seedUsers(page);

  // Everything below runs with the network off: reports and both exports are local.
  await context.setOffline(true);

  await page.getByTestId('nav-reports').click();
  await expect(page.getByTestId('reports-view')).toBeVisible();
  await page.getByTestId('rpt-pick-sales').click();
  const doc = page.getByTestId('rpt-doc');
  await expect(doc).toContainText('Sales and gross profit');
  // One completed sale of UGX 26,000, today (Kampala).
  const totals = page.getByTestId('rpt-totals').first();
  await expect(totals).toContainText('26,000');
  // The owner sees cost and profit: no dash in the totals row, and a margin percentage.
  await expect(totals).toContainText('%');
  await expect(totals).not.toContainText('–');
  await page.getByTestId('rpt-groupby').selectOption('product');
  await expect(page.getByTestId('rpt-row')).toHaveCount(3);

  // The other reports open and answer too.
  for (const kind of [
    'day-close',
    'stock-valuation',
    'expiry-risk',
    'receivables',
    'movers',
    'supplier-prices',
    'expiry-losses',
    'negative-stock',
  ]) {
    await page.getByTestId(`rpt-pick-${kind}`).click();
    await expect(page.getByTestId('rpt-doc')).toHaveAttribute('data-kind', kind);
    await expect(page.getByTestId('rpt-error')).toHaveCount(0);
  }

  // Excel export of the sales report.
  await page.getByTestId('rpt-pick-sales').click();
  await expect(page.getByTestId('rpt-doc')).toHaveAttribute('data-kind', 'sales');
  const [xlsx] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('rpt-export-xlsx').click(),
  ]);
  expect(xlsx.suggestedFilename()).toMatch(/^sales-.*\.xlsx$/);
  const xlsxPath = await xlsx.path();
  const xlsxBytes = new Uint8Array(readFileSync(xlsxPath));
  expect([xlsxBytes[0], xlsxBytes[1]]).toEqual([0x50, 0x4b]);
  const parts = unzipSync(xlsxBytes);
  const sheet = strFromU8(parts['xl/worksheets/sheet1.xml'] ?? new Uint8Array());
  // Integer UGX, stored as plain numbers.
  expect(sheet).toContain('<v>26000</v>');
  const core = strFromU8(parts['docProps/core.xml'] ?? new Uint8Array());
  expect(core).toContain(licence.licenceId);
  const custom = strFromU8(parts['docProps/custom.xml'] ?? new Uint8Array());
  expect(custom).toMatch(/DawaWatermark[\s\S]*wm_[0-9a-f]{16}/);

  // PDF export of the same report.
  const [pdf] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('rpt-export-pdf').click(),
  ]);
  expect(pdf.suggestedFilename()).toMatch(/^sales-.*\.pdf$/);
  const pdfRaw = readFileSync(await pdf.path()).toString('latin1');
  expect(pdfRaw.startsWith('%PDF-')).toBe(true);
  expect(pdfRaw).toContain('/DawaLicenceId');
  expect(pdfRaw).toContain('/DawaWatermark');
  const hex = (s: string) => Buffer.from(s, 'utf16le').swap16().toString('hex').toUpperCase();
  expect(pdfRaw.toUpperCase()).toContain(hex(licence.licenceId));

  // A cashier has no Reports tab; the pharmacist (costs.view by default) has.
  await context.setOffline(false);
  await switchTo(page, CASHIER.name, CASHIER.pin);
  await expect(page.getByTestId('nav-reports')).toHaveCount(0);
  await switchTo(page, PHARMACIST.name, PHARMACIST.pin);
  await expect(page.getByTestId('nav-reports')).toBeVisible();

  expect(external, `unexpected external requests: ${external.join(', ')}`).toEqual([]);
});

test('report charts work offline and follow the same filters and totals as their tables', async ({
  page,
  context,
}, testInfo) => {
  await openApp(page);
  await seedAndSell(page);
  await seedUsers(page);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker?.controller));
  await context.setOffline(true);

  await page.getByTestId('nav-reports').click();
  await page.getByTestId('rpt-pick-sales').click();
  const totals = page.getByTestId('rpt-totals').first();
  await page.getByTestId('rpt-groupby').selectOption('staff');
  await page.getByTestId('rpt-channel').selectOption('retail');
  await page.getByRole('button', { name: 'Last 90 days' }).click();
  const fromDay = await page.getByTestId('rpt-from').inputValue();
  const toDay = await page.getByTestId('rpt-to').inputValue();
  const expectStaffWorkbook = async () => {
    const [xlsx] = await Promise.all([
      page.waitForEvent('download'),
      page.getByTestId('rpt-export-xlsx').click(),
    ]);
    expect(xlsx.suggestedFilename()).toBe(`sales-${fromDay}_${toDay}_by-staff.xlsx`);
    const workbook = unzipSync(new Uint8Array(readFileSync(await xlsx.path())));
    const sheet = strFromU8(workbook['xl/worksheets/sheet1.xml'] ?? new Uint8Array());
    const strings = strFromU8(workbook['xl/sharedStrings.xml'] ?? new Uint8Array());
    expect(sheet + strings).toContain('Staff member');
    expect(sheet + strings).toContain(OWNER.name);
    expect(sheet).toContain('<v>26000</v>');
  };
  await expect(totals).toContainText('26,000');
  await expectStaffWorkbook();
  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  const chart = page.getByTestId('rpt-chart');
  const total = chart.getByTestId('rpt-chart-total');
  await expect(page.getByRole('combobox', { name: 'Metric' })).toHaveValue('net-sales');
  await expect(total).toHaveText('UGX 26,000');
  await expect(chart.locator('polyline')).toHaveCount(1);
  await expect(chart.getByTestId('rpt-chart-change')).toHaveCount(0);
  await expect(chart).not.toContainText(/cost|profit|margin/i);
  await page.getByRole('button', { name: 'Last 7 days' }).click();
  await page.getByRole('combobox', { name: 'Chart type' }).selectOption('columns');
  await page.getByRole('combobox', { name: 'Metric' }).selectOption('completed-transactions');
  await expect(total).toHaveText('1 transaction');
  await expect(chart.locator('polyline')).toHaveCount(0);
  await chart.getByText('View chart values').click();
  await expect(chart.getByRole('row')).toHaveCount(8);
  await page.getByRole('button', { name: 'Last 90 days' }).click();
  await expect(total).toHaveText('1 transaction');
  await page.getByTestId('rpt-channel').selectOption('wholesale');
  await expect(total).toHaveText('0 transactions');
  await expect(chart.getByTestId('rpt-chart-empty')).toHaveText('No data for these filters.');
  await page.getByTestId('rpt-channel').selectOption('retail');

  await page.getByRole('combobox', { name: 'Metric' }).selectOption('top-products');
  await expect(total).toHaveText('UGX 26,000');
  await expect(chart.getByRole('listitem')).toHaveCount(3);
  await expect(chart.getByRole('listitem').first()).toContainText('Coartem');
  await expect(chart).toContainText('filtered total covers all products');
  if (process.env['DAWA_REPORTS_CHART_SCREENSHOTS']) {
    await page.screenshot({ path: testInfo.outputPath('reports-chart-desktop.png') });
  }
  await expectStaffWorkbook();

  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(page.getByTestId('rpt-groupby')).toHaveValue('staff');
  await expect(page.getByTestId('rpt-channel')).toHaveValue('retail');
  await expect(page.getByRole('columnheader', { name: 'Staff member' })).toBeVisible();
  await expect(page.getByTestId('rpt-row')).toContainText(OWNER.name);
  await expect(totals).toContainText('26,000');
  await expectStaffWorkbook();
  const today = await page.getByTestId('rpt-to').inputValue();
  await page.getByTestId('rpt-from').fill(today);
  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  await expect(total).toHaveText('UGX 26,000');
  await expect(page.getByTestId('rpt-from')).toHaveValue(today);
  await expect(page.getByRole('button', { name: 'Last 90 days' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );

  await page.getByTestId('rpt-pick-expiry-risk').click();
  await expect(chart).toContainText('Local ledger snapshot');
  await expect(chart).toContainText('(Kampala)');
  await expect(total).toHaveText('3 batches');
  await page.getByTestId('rpt-horizon').selectOption('6');
  await expect(chart).toContainText('6-month horizon');
  await expect(chart.getByRole('listitem').first()).toContainText('Already expired');
  await expect(chart.getByRole('listitem').last()).toContainText('Later');
  await page.getByRole('button', { name: 'Table', exact: true }).click();
  await expect(totals.getByRole('cell').nth(1)).toHaveText('3');

  await page.getByTestId('rpt-pick-receivables').click();
  await page.getByRole('button', { name: 'Chart', exact: true }).click();
  await expect(total).toHaveText('UGX 0');
  await expect(chart.getByRole('listitem')).toHaveCount(5);
  await expect(chart).not.toContainText(/customer|phone|credit limit/i);

  if (process.env['DAWA_REPORTS_CHART_SCREENSHOTS']) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByTestId('rpt-pick-sales').click();
    await expect(total).toHaveText('UGX 26,000');
    await chart.screenshot({ path: testInfo.outputPath('reports-chart-phone.png') });
  }
});

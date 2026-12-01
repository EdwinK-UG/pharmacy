import { expect, test, type Page } from '@playwright/test';
import { openApp, signInOwner, waitForSearchReady } from './auth-helpers.js';

interface Captured {
  kind: 'receipt' | 'label';
  html: string;
}

const captured = (page: Page) =>
  page.evaluate(() => (window as unknown as { __dawaPrinted?: Captured[] }).__dawaPrinted ?? []);

test('M09 Labels & receipts: a sale prints a 50x30 dispensing label and the receipt through the HTML fallback, offline', async ({
  page,
  context,
}) => {
  const externalRequests: string[] = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)|data:|blob:)/.test(url)) return route.continue();
    externalRequests.push(url);
    return route.abort();
  });

  // This device has a 50x30 label printer, the pharmacist's initials, and the HTML fallback is
  // captured instead of opening the browser print dialog (which cannot run headless).
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem('dawa-e2e-print-init')) {
      window.localStorage.setItem('dawa.print.capture', 'html');
      window.localStorage.setItem(
        'dawa.print.settings.v1',
        JSON.stringify({ labelSize: '50x30', dispenserInitials: 'EK' }),
      );
      window.sessionStorage.setItem('dawa-e2e-print-init', '1');
    }
  });

  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
  await waitForSearchReady(page);
  await context.setOffline(true);

  const search = page.getByTestId('pos-search-input');
  await search.focus();

  // Amoxyl capsule, with the counter shorthand 1x3x5 and an extra warning, for a named patient
  await search.fill('amox');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('pos-cart-lines')).toContainText('Amoxyl');
  await page.getByPlaceholder('Dose e.g. 1x3x5').fill('1x3x5');
  await expect(page.getByTestId('pos-cart-lines')).toContainText(
    'Take 1 capsule 3 times a day for 5 days',
  );
  await page.getByTestId('warn-complete_course-0').click();
  await page.keyboard.press('F2');
  await page.locator('#pos-customer').fill('Nakato Sarah');
  await page.getByRole('button', { name: 'Done' }).click();
  await search.focus();
  await page.keyboard.press('F9'); // exact cash

  await expect(page.getByTestId('print-status')).toContainText('printed');
  await expect(page.getByTestId('print-status-labels')).toContainText('printed');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');

  const first = await captured(page);
  expect(first.map((c) => c.kind).sort()).toEqual(['label', 'receipt']);
  const label = first.find((c) => c.kind === 'label')?.html ?? '';
  const receipt = first.find((c) => c.kind === 'receipt')?.html ?? '';

  // the label: stock size, identity from the tenant source, shorthand dose, warnings, initials
  expect(label).toContain('@page { size: 50mm 30mm; margin: 0; }');
  expect(label).toContain('TITANIUM FAMILY MEDICARE');
  expect(label).toContain('Masanafu, Sentema Road, Kampala');
  expect(label).toContain('Amoxyl 500 mg');
  expect(label).toContain('Take 1 capsule 3 times a day for 5 days');
  expect(label).toContain('Nakato Sarah');
  expect(label).toContain('! Keep out of reach of children');
  expect(label).toContain('! Complete the course');
  expect(label).not.toContain('Shake well');
  expect(label).toContain('<span data-field="initials">EK</span>');
  expect(label).not.toMatch(/TIN/); // the pilot has no TIN: it is never printed

  // the receipt keeps a compact dose list as backup when a label printer prints the labels
  expect(receipt).toContain('TITANIUM FAMILY MEDICARE');
  expect(receipt).toContain('Masanafu, Sentema Road, Kampala');
  expect(receipt).toContain('DOSAGE INSTRUCTIONS');
  expect(receipt).not.toContain('tear here');
  expect(receipt).not.toMatch(/TIN/);

  // No label printer on this device: the same sale type now prints tear-off slips on the receipt
  await page.getByTestId('pos-more-btn').click();
  await page.getByTestId('print-setup-btn').click();
  await page.getByTestId('print-label-size').selectOption('off');
  await search.focus();
  await search.fill('pcm');
  await page.keyboard.press('Enter');
  await page.getByPlaceholder('Dose e.g. 1x3x5').fill('2x3x5');
  await search.focus();
  await page.keyboard.press('F9');
  await expect(page.getByTestId('print-status')).toContainText('printed');
  await expect(page.getByTestId('print-status-labels')).toHaveCount(0);

  await expect.poll(async () => (await captured(page)).length).toBe(3);
  const second = (await captured(page))[2];
  expect(second?.kind).toBe('receipt');
  expect(second?.html).toContain('tear here');
  expect(second?.html).toContain('data-slip="1"');
  expect(second?.html).toContain('Take 2 tablets 3 times a day for 5 days');
  expect(second?.html).toContain('! Keep out of reach of children');
  expect(second?.html).toContain('Masanafu, Sentema Road, Kampala');

  // the device print setup survives a reload
  await page.reload();
  await signInOwner(page);
  await page.getByTestId('pos-more-btn').click();
  await page.getByTestId('print-setup-btn').click();
  await expect(page.getByTestId('print-label-size')).toHaveValue('off');

  expect(externalRequests).toEqual([]);
});

import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { goTo } from './nav-helpers.js';
import { openApp } from './auth-helpers.js';
import { OWNER } from './auth-helpers.js';

/** PRINT1: printer model presets in Print setup, and the setup template file (export, load on a new install). */

test('Print setup: a printer model fills its defaults, which stay editable and are remembered', async ({
  page,
}) => {
  await openApp(page);
  await page.getByTestId('nav-retail-pos').click();
  await page.getByTestId('pos-more-btn').click();
  await page.getByTestId('print-setup-btn').click();

  await page.getByTestId('print-receipt-model').selectOption('xprinter-xp-58');
  await expect(page.getByTestId('print-receipt-cols')).toHaveValue('32');
  await expect(page.getByTestId('print-receipt-cut')).toHaveValue('none');
  await expect(page.getByTestId('print-cash-drawer')).toHaveValue('off');
  await expect(page.getByTestId('print-receipt-note')).toContainText('no cutter');

  await page.getByTestId('print-receipt-model').selectOption('epson-tm-t20');
  await expect(page.getByTestId('print-receipt-cols')).toHaveValue('48');
  await expect(page.getByTestId('print-receipt-cut')).toHaveValue('partial');
  await expect(page.getByTestId('print-cash-drawer')).toHaveValue('pin2');

  // still editable
  // typed key by key, as a person does: "4" must not become 24 before the "8" arrives
  await page.getByTestId('print-receipt-cols').click();
  await page.getByTestId('print-receipt-cols').press('Control+a');
  await page.getByTestId('print-receipt-cols').pressSequentially('44');
  await expect(page.getByTestId('print-receipt-cols')).toHaveValue('44');
  await page.getByTestId('print-receipt-footer').fill('Open Mon to Sat, 8 am to 8 pm');
  await page.getByTestId('print-label-model').selectOption('tsc-te200');
  await expect(page.getByTestId('print-label-size')).toHaveValue('50x30');
  await expect(page.getByTestId('print-label-dpi')).toHaveValue('203');
  // Zebra is listed but cannot be picked
  const zebraDisabled = await page
    .getByTestId('print-label-model')
    .locator('option', { hasText: 'Zebra (ZPL): not supported yet' })
    .evaluate((o) => (o as HTMLOptionElement).disabled);
  expect(zebraDisabled).toBe(true);

  // remembered after a reload (this device's setting)
  await page.reload();
  await page.getByTestId('login-user-Olivia Owner').click();
  await page.getByTestId('login-pin').fill(OWNER.pin);
  await page.getByTestId('login-submit').click();
  await page.getByTestId('pos-more-btn').click();
  await page.getByTestId('print-setup-btn').click();
  await expect(page.getByTestId('print-receipt-model')).toHaveValue('epson-tm-t20');
  await expect(page.getByTestId('print-receipt-cols')).toHaveValue('44');
  await expect(page.getByTestId('print-receipt-footer')).toHaveValue(
    'Open Mon to Sat, 8 am to 8 pm',
  );
});

test('Setup template: save it on one install, load it on a fresh one', async ({
  page,
  browser,
}) => {
  await openApp(page);
  // give this install something to carry: a printer model, a footer and an alert rule
  await page.getByTestId('nav-retail-pos').click();
  await page.getByTestId('pos-more-btn').click();
  await page.getByTestId('print-setup-btn').click();
  await page.getByTestId('print-receipt-model').selectOption('rongta-rp58');
  await page.getByTestId('print-receipt-footer').fill('Thank you, come again');
  await page.keyboard.press('Alt+a');
  await page.getByTestId('alerts-tab-rules').click();
  await page.getByTestId('rule-months').fill('9, 4');
  await page.getByTestId('rule-save').click();
  await expect(page.getByTestId('rule-row')).toHaveCount(1);

  await goTo(page, 'nav-users');
  await page.getByTestId('users-password').fill(OWNER.password);
  await page.getByTestId('users-unlock').click();
  const download = page.waitForEvent('download');
  await page.getByTestId('setup-export').click();
  const file = await download;
  const path = await file.path();
  const text = await readFile(path, 'utf8');
  const t = JSON.parse(text) as {
    printer: { receiptModel: string; receiptFooter: string };
    alerts: unknown[];
  };
  expect(t.printer.receiptModel).toBe('rongta-rp58');
  expect(t.printer.receiptFooter).toBe('Thank you, come again');
  expect(t.alerts).toHaveLength(1);
  // no people, licence or printer names in the file
  expect(text).not.toContain('Olivia');
  expect(text).not.toMatch(/licen[cs]e/i);

  // a fresh install (new browser context = empty ledger and storage)
  const context2 = await browser.newContext();
  const page2 = await context2.newPage();
  await openApp(page2);
  await goTo(page2, 'nav-users');
  await page2.getByTestId('users-password').fill(OWNER.password);
  await page2.getByTestId('users-unlock').click();
  await page2.getByTestId('setup-import').setInputFiles(path);
  await expect(page2.getByTestId('setup-preview')).toContainText('1 alert rule(s)');
  // this file carries no roles, so no role-change box; the unit test covers the box itself
  await page2.getByTestId('setup-apply').click();
  await expect(page2.getByTestId('setup-message')).toContainText('Setup loaded: 1 alert rule(s)');
  await page2.keyboard.press('Alt+a');
  await page2.getByTestId('alerts-tab-rules').click();
  await expect(page2.getByTestId('rule-row')).toHaveCount(1);
  await page2.getByTestId('nav-retail-pos').click();
  await page2.getByTestId('pos-more-btn').click();
  await page2.getByTestId('print-setup-btn').click();
  await expect(page2.getByTestId('print-receipt-model')).toHaveValue('rongta-rp58');
  await expect(page2.getByTestId('print-receipt-footer')).toHaveValue('Thank you, come again');

  // a file that is not a template is refused with a plain message
  await goTo(page2, 'nav-users');
  await page2.getByTestId('users-password').fill(OWNER.password);
  await page2.getByTestId('users-unlock').click();
  await page2.getByTestId('setup-import').setInputFiles({
    name: 'x.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"hello":1}'),
  });
  await expect(page2.getByTestId('setup-message')).toContainText('not a DawaTill setup template');
  await context2.close();
});

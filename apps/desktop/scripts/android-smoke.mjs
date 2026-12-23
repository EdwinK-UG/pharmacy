// Run on one fresh CI emulator, with the debug APK installed and launched by adb.
// Use the real product form, PIN check, ledger and payment UI. No test hooks in the APK.
import { _android as android, expect } from '@playwright/test';
import { randomBytes, randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export async function testSale(page, inShell) {
  page.setDefaultTimeout(60_000);
  const byId = (id) => page.getByTestId(id);
  const name = 'Olivia Owner';
  const password = randomBytes(16).toString('hex');
  const pin = String(randomInt(100000, 1000000));
  await expect(byId('test-build-banner')).toHaveAttribute('data-env', 'staging', {
    timeout: 60_000,
  });
  await byId('eula-agree').check({ timeout: 180_000 });
  await byId('eula-name').fill(name);
  await byId('eula-accept').click();
  await byId('fr-name').fill(name);
  await byId('fr-password').fill(password);
  await byId('fr-password2').fill(password);
  await byId('fr-pin').fill(pin);
  await byId('fr-pin2').fill(pin);
  await byId('fr-submit').click();
  await byId('session-lock').click();
  await byId('login-user-' + name).click();
  await byId('login-pin').fill(pin);
  await byId('login-submit').click();
  await expect(byId('lock-screen')).toHaveCount(0, { timeout: 60_000 });
  await byId('nav-products').click();
  // The existing adjust-stock fixture keeps the emulator check independent of a full register import.
  await byId('quick-add-product-btn').click();
  const product = 'Cedar Test Tablets';
  await byId('qa-brand').fill(product);
  await byId('qa-generic').selectOption('gen-paracetamol');
  await byId('qa-strength').fill('500');
  await byId('qa-price').fill('2500');
  await byId('qa-submit').click();
  const item = byId('catalogue-item').filter({ hasText: product });
  await item.getByTestId('item-more').click();
  await byId('item-adjust-stock').click();
  const form = byId('adjust-stock');
  await form.getByRole('button', { name: 'Add found batch' }).click();
  await form.getByLabel('Batch number').fill('FIXTURE-01');
  await form.getByLabel('Expiry (required)').fill('2099-01-31');
  await form.getByLabel('Counted quantity').fill('200');
  await form.getByLabel('Reason (required)').selectOption('found');
  await form.getByRole('button', { name: 'Save adjustment' }).click();
  await expect(item).toContainText('200 on hand', { timeout: 60_000 });
  await byId('nav-retail-pos').click();
  const search = byId('pos-search-input');
  await search.waitFor();
  if (inShell) await expect(page.getByRole('button', { name: 'Voice sale' })).toHaveCount(0);
  await byId('shift-zreport-btn').click();
  const shift = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await shift.getByRole('button', { name: 'Open Shift', exact: true }).click();
  await expect(shift.getByRole('button', { name: 'Close Shift', exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await shift.getByRole('button', { name: 'Close', exact: true }).click();
  await search.fill(product);
  await byId('pos-search-results').locator('li').filter({ hasText: product }).first().click();
  await expect(byId('pos-cart-lines')).toContainText(product);
  await byId('exact-cash-btn').click();
  await expect(byId('pos-status-banner')).toContainText(/Sale .+ completed/, { timeout: 60_000 });
  if (inShell) {
    const receipt = byId('on-screen-print');
    await expect(receipt).toHaveAccessibleName('Receipt');
    await expect(receipt.frameLocator('iframe').locator('body')).toContainText(
      'TEST — NOT FOR SALE',
    );
    await expect(receipt.frameLocator('iframe').locator('pre.receipt')).toHaveCSS(
      'white-space',
      'pre',
    );
    await expect(byId('print-status')).toContainText('preview only');
    await page.screenshot({ path: 'android-receipt.png' });
    await byId('on-screen-print-close').click();
  }
  await expect(byId('exact-cash-btn')).toBeDisabled();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const devices = await android.devices({ omitDriverInstall: true });
  try {
    if (devices.length !== 1 || !process.argv[2])
      throw new Error('Expected one emulator and an application ID');
    const view = await devices[0].webView({ pkg: process.argv[2] }, { timeout: 90_000 });
    await testSale(await view.page(), true);
  } finally {
    await Promise.all(devices.map((device) => device.close()));
  }
}

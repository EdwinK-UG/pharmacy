import { expect, test } from '@playwright/test';
import { openApp, signInOwner } from './auth-helpers.js';

test('quick-add product flow works completely offline with integer UGX pricing', async ({
  page,
  context,
}) => {
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
    }
  });

  await context.setOffline(true);

  await page.getByTestId('nav-products').click();
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Panadol Extra');
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('500');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-barcode').fill('6161100123456');
  await page.getByTestId('qa-submit').click();

  const list = page.getByTestId('catalogue-list');
  await expect(list).toContainText('Panadol Extra');
  await expect(list).toContainText('Paracetamol');
  await expect(list).toContainText('UGX 2,500');
  await expect(list).toContainText('6161100123456');

  // Reload while still offline and verify persistence from OPFS SQLite ledger
  await page.reload();
  await signInOwner(page);
  await page.getByTestId('nav-products').click();
  const listAfterReload = page.getByTestId('catalogue-list');
  await expect(listAfterReload).toContainText('Panadol Extra');
  await expect(listAfterReload).toContainText('UGX 2,500');
});

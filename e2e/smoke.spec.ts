import { expect, test } from '@playwright/test';
import { openApp, signInOwner } from './auth-helpers.js';

test('precaches app shell via service worker and reloads cleanly while offline', async ({
  page,
  context,
}) => {
  await openApp(page);

  // Wait for the service worker to activate and control the page
  await page.waitForFunction(
    async () => {
      if (!('serviceWorker' in navigator)) return false;
      await navigator.serviceWorker.ready;
      return Boolean(navigator.serviceWorker.controller);
    },
    undefined,
    { timeout: 15_000 },
  );

  // Offline-First Ready badge appears only once the service worker is active
  await expect(page.getByTestId('offline-badge')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Titanium Family Medicare' })).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');

  // Disconnect network and RELOAD the page from the precache
  await context.setOffline(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  // the till signs out on reload: the PIN works offline too
  await signInOwner(page);

  await expect(page.getByRole('heading', { name: 'Titanium Family Medicare' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Retail Counter POS' })).toBeVisible();
  await expect(page.getByTestId('offline-badge')).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
});

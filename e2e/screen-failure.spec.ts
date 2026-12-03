import { expect, test } from '@playwright/test';
import { openApp } from './auth-helpers.js';

// No service worker here, so a blocked file really fails (with one, its cache would answer).
test.use({ serviceWorkers: 'block' });

/** PERF1: a screen whose code cannot be fetched shows a plain message and a way back, not a white page. */
test('a screen that cannot load shows a message and Back to Sell works', async ({ page }) => {
  await openApp(page);
  await page.route(/\/assets\/ReportsView-[^/]*\.js/, (route) => route.abort());
  await page.getByTestId('nav-reports').click();
  await expect(page.getByTestId('screen-failed')).toContainText('This screen could not open');
  await page.getByTestId('screen-failed').getByRole('button', { name: 'Back to Sell' }).click();
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  // the till still works: another screen opens normally
  await page.getByTestId('nav-products').click();
  await expect(page.getByTestId('products-search')).toBeVisible();
});

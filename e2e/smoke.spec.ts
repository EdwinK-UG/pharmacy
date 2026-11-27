import { expect, test } from '@playwright/test';

test('loads Titanium Family Medicare pilot shell and switches desks offline', async ({
  page,
  context,
}) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'Titanium Family Medicare' })).toBeVisible();
  await expect(page.getByText('NDA/PRE/WHP/0020')).toBeVisible();
  await expect(page.getByTestId('offline-badge')).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');

  // Retail POS is the default home screen
  await expect(page.getByRole('heading', { name: 'Retail Counter POS' })).toBeVisible();

  // Switching desks works with network disabled
  await context.setOffline(true);
  await page.getByRole('button', { name: 'Wholesale Desk' }).click();
  await expect(page.getByRole('heading', { name: 'Wholesale Desk' })).toBeVisible();

  await page.getByRole('button', { name: 'Retail POS' }).click();
  await expect(page.getByRole('heading', { name: 'Retail Counter POS' })).toBeVisible();
});

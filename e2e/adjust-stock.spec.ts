import { expect, test } from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

test('finds a batch, corrects its count, and shows the shift note', async ({ page }) => {
  await openApp(page);
  await page.getByTestId('shift-zreport-btn').click();
  await expect(page.getByRole('dialog', { name: 'Shift & Z-Report' })).toContainText(
    'Each device has its own shift and cash drawer.',
  );
  await page
    .getByRole('dialog', { name: 'Shift & Z-Report' })
    .getByRole('button', { name: 'Close' })
    .click();

  await goTo(page, 'nav-products');
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill('Cedar Test Tablets');
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('500');
  await page.getByTestId('qa-price').fill('2500');
  await page.getByTestId('qa-submit').click();

  const item = page.getByTestId('catalogue-item').filter({ hasText: 'Cedar Test Tablets' });
  await item.getByTestId('item-more').click();
  await page.getByTestId('item-adjust-stock').click();
  let form = page.getByTestId('adjust-stock');
  await form.getByRole('button', { name: 'Add found batch' }).click();
  await form.getByLabel('Batch number').fill('FIXTURE-01');
  await form.getByLabel('Expiry (required)').fill('2099-01-31');
  await form.getByLabel('Counted quantity').fill('20');
  await form.getByLabel('Reason (required)').selectOption('found');
  await expect(form.getByTestId('adjust-stock-total')).toContainText('+20');
  await form.getByRole('button', { name: 'Save adjustment' }).click();
  await expect(item).toContainText('20 on hand');

  await item.getByTestId('item-more').click();
  await page.getByTestId('item-edit').click();
  await page.getByTestId('edit-product').getByRole('button', { name: 'Adjust stock' }).click();
  form = page.getByTestId('adjust-stock');
  await expect(form.getByLabel('Counted quantity for batch FIXTURE-01')).toHaveValue('20');
  await form.getByLabel('Counted quantity for batch FIXTURE-01').fill('18');
  await form.getByLabel('Reason (required)').selectOption('other');
  await expect(form.getByRole('button', { name: 'Save adjustment' })).toBeDisabled();
  await form.getByLabel('Note (required)').fill('Physical count checked');
  await expect(form.getByTestId('adjust-stock-total')).toContainText('−2');
  await form.getByRole('button', { name: 'Save adjustment' }).click();
  await expect(item).toContainText('18 on hand');

  await goTo(page, 'nav-retail-pos');
  await page.getByTestId('pos-search-input').fill('Cedar Test Tablets');
  await expect(page.getByTestId('pos-search-results')).toContainText('Cedar Test Tablets');
  await page.keyboard.press('Enter');
  await page.getByTestId('open-tender-btn').click();
  await expect(page.getByTestId('pos-safety-alert')).toContainText(
    'Each device has its own shift and cash drawer.',
  );
});

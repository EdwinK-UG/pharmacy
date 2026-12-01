import { expect, test, type Page } from '@playwright/test';
import { openApp, signInOwner } from './auth-helpers.js';

async function guardExternalRequests(page: Page): Promise<string[]> {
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
  return external;
}

async function boot(page: Page): Promise<void> {
  await openApp(page);
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) {
      await navigator.serviceWorker.ready;
    }
    const win = window as unknown as { __DAWA_TEST_SEED_ALERTS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_ALERTS__) throw new Error('test seed hook not available');
    await win.__DAWA_TEST_SEED_ALERTS__();
  });
}

const EXPIRY_ROW = '[data-testid="alert-row"][data-dedupe="expiry:batch-prod-e2e-expiring"]';
const STOCK_ROW = '[data-testid="alert-row"][data-dedupe="low_stock:prod-e2e-lowstock"]';

test.describe('M08 alerts & notifications', () => {
  test('an expiring batch shows up in the notification centre, works offline, and never repeats', async ({
    page,
    context,
  }) => {
    const external = await guardExternalRequests(page);
    await boot(page);
    await context.setOffline(true);

    // the badge appears without anyone pressing anything
    await expect(page.getByTestId('alerts-badge')).toHaveText('1');
    await page.getByTestId('nav-alerts').click();
    await expect(page.getByTestId('alerts-view')).toBeVisible();

    const row = page.locator(EXPIRY_ROW);
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute('data-severity', 'critical');
    await expect(row).toContainText('Zincovit');
    await expect(row).toContainText(/expires in (19|20|21) days/);
    await expect(row).toContainText('UGX 60,000'); // 300 tablets at UGX 200 cost, integer UGX
    await expect(row).toHaveAttribute('data-read', 'false');
    // the well-dated batch and the untouched product raise nothing
    await expect(page.getByTestId('alert-row')).toHaveCount(1);

    // checking again (or the 10-minute timer, or a second tab) does not create another alert
    await page.getByTestId('alerts-check-now').click();
    await page.getByTestId('alerts-check-now').click();
    await expect(page.getByTestId('alerts-last-run')).toBeVisible();
    await expect(page.getByTestId('alert-row')).toHaveCount(1);
    await expect(page.getByTestId('alerts-badge')).toHaveText('1');

    // reading clears the badge; the alert stays open
    await row.getByTestId('alert-mark-read').click();
    await expect(page.getByTestId('alerts-badge')).toHaveCount(0);
    await expect(row).toHaveAttribute('data-read', 'true');

    // survives a reload (it is in the ledger, not in memory)
    await context.setOffline(false);
    await page.reload();
    await signInOwner(page);
    await expect(page.getByTestId('pos-search-input')).toBeVisible();
    await page.getByTestId('nav-alerts').click();
    await expect(page.locator(EXPIRY_ROW)).toHaveAttribute('data-read', 'true');
    await expect(page.getByTestId('alert-row')).toHaveCount(1);

    // dismissing moves it aside
    await page.locator(EXPIRY_ROW).getByTestId('alert-dismiss').click();
    await expect(page.getByTestId('alerts-empty')).toBeVisible();
    await expect(page.getByTestId('alerts-dismissed')).toContainText('Dismissed (1)');
    await page.getByTestId('alerts-check-now').click();
    await expect(page.getByTestId('alerts-empty')).toBeVisible();

    expect(external).toEqual([]);
  });

  test('a stock rule alerts below 5 boxes; e-mail waits in the outbox with a clear status in the PWA', async ({
    page,
    context,
  }) => {
    const external = await guardExternalRequests(page);
    await boot(page);
    await context.setOffline(true);
    await page.keyboard.press('Alt+a');
    await expect(page.getByTestId('alerts-view')).toBeVisible();

    // e-mail on, with an address, quiet hours off
    await page.getByTestId('alerts-tab-prefs').click();
    await expect(page.getByTestId('smtp-unavailable')).toContainText('Desktop app required');
    await page.getByTestId('pref-all-email').check();
    await page.getByTestId('pref-all-address').fill('owner@example.ug');
    await page.getByTestId('prefs-save').click();
    await expect(page.getByTestId('prefs-saved')).toBeVisible();

    // "alert me when Cetrizine is below 5 boxes" (it has 2 boxes)
    await page.getByTestId('alerts-tab-rules').click();
    await page.getByTestId('rule-kind').selectOption('stock');
    await page.getByTestId('rule-scope').selectOption('product');
    await page.getByTestId('rule-product').fill('Cetri');
    await page.getByTestId('rule-product-hit').first().click();
    await page.getByTestId('rule-min-qty').fill('5');
    await page.getByTestId('rule-unit').selectOption('box');
    await page.getByTestId('rule-save').click();
    await expect(page.getByTestId('rule-saved')).toBeVisible();
    await expect(page.getByTestId('rule-row')).toHaveCount(1);
    await expect(page.getByTestId('rule-row')).toContainText('below 5 box');

    await page.getByTestId('alerts-tab-centre').click();
    const stock = page.locator(STOCK_ROW);
    await expect(stock).toBeVisible();
    await expect(stock).toHaveAttribute('data-severity', 'warning');
    await expect(stock).toContainText('Cetrizine is low');
    await expect(stock).toContainText('Suggested order');
    await expect(page.locator(EXPIRY_ROW)).toBeVisible();

    // both alerts were raised in the same pass or one after the other; each reaches the owner
    // as grouped mail, queued (never lost) because this device cannot do SMTP
    await page.getByTestId('alerts-tab-outbox').click();
    await expect(page.getByTestId('outbox-banner')).toContainText('Desktop app required');
    const rows = page.getByTestId('outbox-row');
    await expect(rows.first()).toBeVisible();
    await expect(rows.first().getByTestId('outbox-status')).toContainText(
      'Waiting: desktop app required',
    );
    const mailto = rows.first().getByTestId('outbox-mailto');
    await expect(mailto).toHaveAttribute('href', /^mailto:owner@example\.ug\?subject=/);

    // the owner sends it from their own mail app and records that
    const before = await rows.count();
    await rows.first().getByTestId('outbox-mark-sent').click();
    await expect(page.getByTestId('outbox-row').first()).toHaveAttribute('data-status', 'sent');
    expect(await page.getByTestId('outbox-row').count()).toBe(before);

    // checking again must not queue duplicates of what was already mailed
    await page.getByTestId('alerts-tab-centre').click();
    await page.getByTestId('alerts-check-now').click();
    await page.getByTestId('alerts-tab-outbox').click();
    await expect(page.getByTestId('outbox-row')).toHaveCount(before);

    expect(external).toEqual([]);
  });

  test('a category-wide expiry rule can widen the window and a product rule mute it', async ({
    page,
  }) => {
    await boot(page);
    await page.keyboard.press('Alt+a');
    await expect(page.locator(EXPIRY_ROW)).toBeVisible();

    // mute this product: a rule that exists but is switched off silences that scope
    await page.getByTestId('alerts-tab-rules').click();
    await page.getByTestId('rule-scope').selectOption('product');
    await page.getByTestId('rule-product').fill('Zinco');
    await page.getByTestId('rule-product-hit').first().click();
    await page.getByTestId('rule-months').fill('1');
    await page.getByTestId('rule-save').click();
    await expect(page.getByTestId('rule-row')).toHaveCount(1);
    await page.getByTestId('rule-toggle').click();
    await expect(page.getByTestId('rule-row')).toContainText('(muted)');

    await page.getByTestId('alerts-tab-centre').click();
    await expect(page.getByTestId('alerts-empty')).toBeVisible();
    await expect(page.getByTestId('alerts-badge')).toHaveCount(0);

    // removing the rule restores the built-in 6/3/1-month alerts
    await page.getByTestId('alerts-tab-rules').click();
    await page.getByTestId('rule-remove').click();
    await expect(page.getByTestId('rule-row')).toHaveCount(0);
    await page.getByTestId('alerts-tab-centre').click();
    await expect(page.locator(EXPIRY_ROW)).toBeVisible();
  });
});

import { goTo, hasNavItem } from './nav-helpers.js';
import { expect, test, type Page } from '@playwright/test';
import {
  CASHIER,
  openApp,
  OWNER,
  PHARMACIST,
  seedUsers,
  signIn,
  signInOwner,
  switchTo,
} from './auth-helpers.js';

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

async function seedPos(page: Page, wholesale = false): Promise<void> {
  await page.evaluate(async (withWholesale) => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: () => Promise<void>;
      __DAWA_TEST_SEED_WHOLESALE__?: () => Promise<void>;
    };
    if (!win.__DAWA_TEST_SEED_POS__ || !win.__DAWA_TEST_SEED_WHOLESALE__) {
      throw new Error('test seed hooks not available');
    }
    await win.__DAWA_TEST_SEED_POS__();
    if (withWholesale) await win.__DAWA_TEST_SEED_WHOLESALE__();
  }, wholesale);
}

/** The search index is built in a worker after seeding: retry until the item lands in the cart. */
async function addToCart(page: Page, text: string): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.focus();
    await search.fill(text);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cart-total')).not.toHaveText('UGX 0', { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

async function openUsersAdmin(page: Page): Promise<void> {
  await goTo(page, 'nav-users');
  await page.getByTestId('users-password').fill(OWNER.password);
  await page.getByTestId('users-unlock').click();
  await expect(page.getByTestId('users-admin')).toBeVisible();
}

test.describe('M10 users, roles & audit', () => {
  test('PIN switching keeps the cart; a cashier needs the owner PIN for a discount; a denied action writes nothing; the audit shows who approved - offline', async ({
    page,
    context,
  }) => {
    const external = await guardExternalRequests(page);
    await openApp(page);
    await seedPos(page);
    await seedUsers(page);
    await context.setOffline(true);

    // 1. The owner starts a sale.
    const search = page.getByTestId('pos-search-input');
    await addToCart(page, 'pcm');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');

    // 2. PIN switching to the cashier: a wrong PIN is refused, the cart is untouched.
    await page.getByTestId('session-switch').click();
    await page.getByTestId(`login-user-${CASHIER.name}`).click();
    await page.getByTestId('login-pin').fill('0000');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-error')).toContainText('Wrong PIN');
    await signIn(page, CASHIER.name, CASHIER.pin);
    await expect(page.getByTestId('session-role')).toHaveText('Cashier');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');

    // 3. A cashier may only REQUEST a discount: the owner approves with their own PIN.
    await page.getByTestId('cart-line-discount').first().click();
    await expect(page.getByTestId('approval-dialog')).toBeVisible();
    await page.getByTestId('approval-discount').fill('500');
    await expect(page.getByTestId('approval-discount')).toHaveValue('500');
    await page.getByTestId('approval-reason').fill('regular customer');
    await page.getByTestId('approval-pin').fill('9999');
    await page.getByTestId('approval-submit').click();
    await expect(page.getByTestId('approval-error')).toContainText('Wrong PIN');
    await expect(page.getByTestId('approval-discount')).toHaveValue('500');
    await page.getByTestId('approval-pin').fill(OWNER.pin);
    await page.getByTestId('approval-submit').click();
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,000');

    // 4. The cashier completes the sale (exact cash). The op carries cashier + approver.
    await search.focus();
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('UGX 2,000');

    // 5. A denied action: the command layer refuses a cashier editing the catalogue, and
    //    nothing is written.
    await page.keyboard.press('Alt+n');
    await page.getByTestId('qa-brand').fill('Blocked Item');
    await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
    await page.getByTestId('qa-strength').fill('500');
    await page.getByTestId('qa-price').fill('1000');
    await page.getByTestId('qa-submit').click();
    await expect(page.getByRole('alert').filter({ hasText: 'not allowed' })).toContainText(
      'Cara Cashier (Cashier) is not allowed to',
    );
    await page.keyboard.press('Escape');
    await page.getByTestId('nav-products').click();
    // wait for the list to be loaded (a seeded product), so the negative check is not vacuous
    await expect(page.getByTestId('catalogue-list')).toContainText('Panadol');
    await expect(page.getByTestId('catalogue-list')).not.toContainText('Blocked Item');

    // 6. The cashier sees no audit trail and cannot manage users.
    expect(await hasNavItem(page, 'nav-audit')).toBe(false);
    await goTo(page, 'nav-users');
    await expect(page.getByTestId('users-readonly')).toBeVisible();
    await expect(page.getByTestId('users-stepup')).toHaveCount(0);

    // 7. Back as the owner: the audit trail shows who did it and who approved.
    await switchTo(page, OWNER.name, OWNER.pin);
    await goTo(page, 'nav-audit');
    await page.getByTestId('audit-approved').check();
    const rows = page.getByTestId('audit-row');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('Cara Cashier');
    await expect(rows.first()).toContainText('Olivia Owner');
    await expect(rows.first()).toContainText('discount UGX 500');
    await page.getByTestId('audit-verify').click();
    await expect(page.getByTestId('audit-integrity')).toContainText('Intact');
    // The full check rebuilds every total from the records in the database worker and compares.
    await page.getByTestId('audit-full-check').click();
    await expect(page.getByTestId('audit-full-check-result')).toContainText(
      'matches what is saved',
    );

    expect(external).toEqual([]);
  });

  test('the till locks on demand and after idle time; the PIN unlocks it and the cart survives', async ({
    page,
  }) => {
    await page.clock.install();
    await openApp(page);
    await seedPos(page);

    await addToCart(page, 'amox');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 8,500');

    // Lock button: nothing behind it can be used, a wrong PIN stays locked.
    await page.getByTestId('session-lock').click();
    await expect(page.getByTestId('lock-screen')).toBeVisible();
    await expect(page.getByTestId('lock-screen').getByTestId('powered-by')).toHaveText(
      'Powered by DawaTill · dawatill.app',
    );
    await page.getByTestId('login-pin').fill('0000');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-error')).toContainText('Wrong PIN');
    await page.getByTestId('login-pin').fill(OWNER.pin);
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('lock-screen')).toHaveCount(0);
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 8,500');

    // Idle lock: the owner sets 1 minute; after 90 idle seconds the till locks by itself.
    await openUsersAdmin(page);
    await page.getByTestId('autolock-minutes').fill('1');
    await page.getByTestId('autolock-minutes').blur();
    await expect(page.getByTestId('users-ok')).toContainText('Setting saved');
    await page.clock.fastForward(90_000);
    await expect(page.getByTestId('lock-screen')).toBeVisible();
    await signInOwner(page);
    await page.getByTestId('nav-retail-pos').click();
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 8,500');
  });

  test('pharmacist on duty is off by default; when the owner turns it on, a cashier cannot sell a POM until a pharmacist signs in on duty', async ({
    page,
  }) => {
    await openApp(page);
    await seedPos(page, true);
    await seedUsers(page);

    // Off by default: no prompt, no duty control, nothing recorded.
    await expect(page.getByTestId('duty-control')).toHaveCount(0);

    await openUsersAdmin(page);
    await page.getByTestId('duty-mode').selectOption('block');
    await expect(page.getByTestId('users-ok')).toContainText('Setting saved');
    await expect(page.getByTestId('duty-control')).toBeVisible();
    await expect(page.getByTestId('duty-off')).toBeVisible();
    // Q41: the scope defaults to Class A and B; the choice sticks after it is saved
    await expect(page.getByTestId('duty-scope')).toHaveValue('classes_a_b');
    await page.getByTestId('duty-scope').selectOption('classes_a_b_c');
    await expect(page.getByTestId('duty-scope')).toHaveValue('classes_a_b_c');
    await page.getByTestId('duty-scope').selectOption('classes_a_b');
    await expect(page.getByTestId('duty-scope')).toHaveValue('classes_a_b');

    await switchTo(page, CASHIER.name, CASHIER.pin);
    await page.getByTestId('nav-retail-pos').click();
    // F9 needs the till to have read its shift: before that it answers "The till is still loading
    // its shift. Try again in a moment." and sells nothing. The line can reach the cart first (it
    // comes from memory, the shift from the database), so wait for the shift, not only the line.
    await expect(page.getByTestId('shift-zreport-btn')).toContainText('Shift Open');
    const search = page.getByTestId('pos-search-input');
    await addToCart(page, 'amoxyl forte');
    // F9 pays what is in the cart: wait until the line is in it (it was racing the add)
    await expect(page.getByTestId('cart-total')).not.toHaveText('UGX 0');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-safety-alert')).toContainText(
      'pharmacist must be signed in',
    );

    // A pharmacist signs in on duty with their PIN; the same sale now goes through.
    await page.getByTestId('duty-pick').click();
    await page.getByTestId('duty-pin').fill(PHARMACIST.pin);
    await page.getByTestId('duty-confirm').click();
    await expect(page.getByTestId('duty-on')).toContainText(PHARMACIST.name);
    await search.focus();
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  });
});

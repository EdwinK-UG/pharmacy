import { expect, type Page } from '@playwright/test';
import type { Licence } from '../packages/licensing/src/index.js';
import { activateThroughScreen, type TestLicenceOptions } from './licence-helpers.js';
import { OWNER } from './test-users.js';

export { CASHIER, DISPENSER, OWNER, PHARMACIST, STOCK_CLERK } from './test-users.js';

/**
 * Every browser test starts on a fresh ledger, so the app first asks for the owner (first-run
 * setup), then for a PIN after any reload. These helpers walk through that like a person would.
 * Scrypt is set to a cheap cost for the test run only (E2E builds honour the override; the stored
 * hash records its own cost, so production verification is unchanged).
 */

const CHEAP = { N: 1024, r: 8, p: 1 };

/**
 * Opens the app, activates it with a freshly signed test licence (the vendor's offline step,
 * played by `licence-helpers.ts`), accepts the licence agreement, creates the owner on the empty
 * ledger, and ends signed in as the owner.
 */
export async function openApp(
  page: Page,
  url = '/',
  licence: TestLicenceOptions = {},
): Promise<Licence> {
  await page.addInitScript((cost) => {
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: cost,
      password: cost,
    };
  }, CHEAP);
  // The browser tests exercise the reader on this computer (the fallback). A spec of cloud reading
  // sets 'cloud' (or its own value) in its own init script, which runs first and is kept.
  await page.addInitScript(() => {
    try {
      if (!window.localStorage.getItem('dawa.reading.device')) {
        window.localStorage.setItem('dawa.reading.device', 'offline');
      }
    } catch {
      // No storage: the default applies.
    }
  });
  await page.goto(url);
  const installed = await activateThroughScreen(page, licence);
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
  return installed;
}

/**
 * Picks a name on the sign-in or lock screen and enters the PIN. PINs are kept on each till: on a
 * till where this person has none yet, the owner's password sets `pin` here first.
 */
export async function signIn(page: Page, name: string, pin: string): Promise<void> {
  await page.getByTestId(`login-user-${name}`).click();
  await enterPinOrSetHere(page, name, pin);
  await expect(page.getByTestId('session-user')).toHaveText(name, { timeout: 30_000 });
}

/** After a name is picked: types the PIN, or sets it on this till with the owner's password. */
export async function enterPinOrSetHere(page: Page, name: string, pin: string): Promise<void> {
  const pinBox = page.getByTestId('login-pin');
  const here = page.getByTestId('login-here');
  await expect(pinBox.or(here)).toBeVisible();
  if (await here.isVisible()) {
    const helper = page.getByTestId('login-here-helper');
    if (await helper.isVisible()) await helper.selectOption({ label: OWNER.name });
    await page.getByTestId('login-here-password').fill(OWNER.password);
    await page.getByTestId('login-here-pin').fill(pin);
    await page.getByTestId('login-here-pin2').fill(pin);
    await page.getByTestId('login-here-submit').click();
    return;
  }
  await pinBox.fill(pin);
  await page.getByTestId('login-submit').click();
}

export async function signInOwner(page: Page): Promise<void> {
  await signIn(page, OWNER.name, OWNER.pin);
}

/** Adds a cashier, pharmacist, stock clerk and dispenser (signed in as the owner). */
export async function seedUsers(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_USERS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_USERS__) throw new Error('__DAWA_TEST_SEED_USERS__ not available');
    await win.__DAWA_TEST_SEED_USERS__();
  });
}

/** PIN switching: open the picker and sign in as someone else, with the cart behind untouched. */
export async function switchTo(page: Page, name: string, pin: string): Promise<void> {
  await page.getByTestId('session-switch').click();
  await signIn(page, name, pin);
}

/**
 * The POS search index is rebuilt in a worker after seeding. Once the till has been open a while
 * (sign-in comes first now), a test that types straight away can beat the rebuild; wait for hits.
 */
export async function waitForSearchReady(page: Page, term = 'pcm'): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill(term);
    await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible({
      timeout: 1_000,
    });
  }).toPass({ timeout: 15_000 });
  await search.fill('');
}

/**
 * A sale needs an open shift on the till (final review A), so the till must have one before the
 * first payment. Opens one with the default float on the retail POS screen; does nothing if a
 * shift is already open. Call it after navigating to the retail POS.
 */
export async function openShiftOnPos(page: Page): Promise<void> {
  const shiftButton = page.getByTestId('shift-zreport-btn');
  await expect(shiftButton).toBeVisible();
  // the till reads its shift first: "Checking shift…" until it knows
  await expect(shiftButton).toBeEnabled();
  if ((await shiftButton.textContent())?.includes('Shift Open')) return;
  await shiftButton.click();
  const dialog = page.getByRole('dialog', { name: 'Shift & Z-Report' });
  await dialog.getByRole('button', { name: 'Open Shift', exact: true }).click();
  // The dialog stays open on the Z-report of the new shift: close it and check the till knows.
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(shiftButton).toContainText('Shift Open');
}

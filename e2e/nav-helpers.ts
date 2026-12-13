import type { Page } from '@playwright/test';
import { OWNER } from './auth-helpers.js';

/**
 * Screens that ask the owner for their password again (not just the PIN) before they open, with
 * what each shows once it is open (or to someone who may not use it).
 */
const OWNER_SCREENS: Record<string, string[]> = {
  'nav-backup': ['backup-view', 'backup-denied'],
  'nav-devices': ['devices-view'],
  'nav-licence': ['licence-panel'],
  'ws-tab-settings': ['ws-settings', 'ws-settings-locked'],
};

/**
 * After opening one of the owner's screens: types the owner's password if the screen asks for it.
 * A sign-in by PIN (after a reload, a lock or a switch of user) is asked; right after first-run
 * setup or a password typed recently, it is not.
 */
export async function confirmOwnerIfAsked(
  page: Page,
  testId: string,
  password: string = OWNER.password,
): Promise<void> {
  const shown = OWNER_SCREENS[testId];
  if (!shown) return;
  const confirm = page.getByTestId('owner-confirm');
  let either = confirm;
  for (const id of shown) either = either.or(page.getByTestId(id));
  await either.first().waitFor({ state: 'visible', timeout: 30_000 });
  if (!(await confirm.isVisible())) return;
  await page.getByTestId('owner-confirm-password').fill(password);
  await page.getByTestId('owner-confirm-submit').click();
  await confirm.waitFor({ state: 'detached', timeout: 30_000 });
}

/** Opens the wholesale settings tab, typing the owner's password if it asks. */
export async function openWholesaleSettings(page: Page, password?: string): Promise<void> {
  await page.getByTestId('ws-tab-settings').click();
  await confirmOwnerIfAsked(page, 'ws-tab-settings', password);
}

/**
 * Opens a destination from the navigation. The main destinations (Sell, Receive, Products,
 * Wholesale, Reports) are always on screen; Users, Backups, Licence and Audit sit under "More".
 * The owner's screens may first ask for the owner's password: `ownerPassword` (default the
 * first-run owner's) is typed then.
 */
export async function goTo(page: Page, testId: string, ownerPassword?: string): Promise<void> {
  const target = page.getByTestId(testId);
  if (!(await target.isVisible())) {
    await page.getByTestId('nav-more').click();
  }
  await target.click();
  await confirmOwnerIfAsked(page, testId, ownerPassword);
}

/** Whether a destination exists for this user: opens "More" to look, then closes it again. */
export async function hasNavItem(page: Page, testId: string): Promise<boolean> {
  const direct = await page.getByTestId(testId).count();
  if (direct > 0) return true;
  const more = page.getByTestId('nav-more');
  if ((await more.count()) === 0) return false;
  await more.click();
  const found = (await page.getByTestId(testId).count()) > 0;
  await page.keyboard.press('Escape');
  return found;
}

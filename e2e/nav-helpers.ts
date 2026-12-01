import type { Page } from '@playwright/test';

/**
 * Opens a destination from the navigation. The main destinations (Sell, Receive, Products,
 * Wholesale, Reports) are always on screen; Users, Backups, Licence and Audit sit under "More".
 */
export async function goTo(page: Page, testId: string): Promise<void> {
  const target = page.getByTestId(testId);
  if (!(await target.isVisible())) {
    await page.getByTestId('nav-more').click();
  }
  await target.click();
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

import { expect, test, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { armDbFault, installDbFaults, releaseDbFaults } from './db-faults.js';

/**
 * The alert preferences screen reads the person's saved settings when it opens. A read that
 * finished after they had started editing put the stored values back, and Save then stored those:
 * e-mail went off and no alert was ever mailed (the old alerts.spec.ts:93 failure). A read that
 * failed offered the defaults, ready to be saved over what was stored.
 */

/** The screen's own read (the alerts engine reads every user's settings, with no `where`). */
const PREFS_READ = '^select \\* from "notification_prefs" where "user_id"';

async function openPrefs(page: Page): Promise<void> {
  await page.getByTestId('alerts-tab-prefs').click();
}

async function bootAlerts(page: Page): Promise<void> {
  await installDbFaults(page);
  await openApp(page);
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
  await page.keyboard.press('Alt+a');
  await expect(page.getByTestId('alerts-view')).toBeVisible();
}

test.describe('alert preferences: the saved settings read', () => {
  test('a slow read while the person edits: their edits survive Save', async ({ page }) => {
    await bootAlerts(page);
    await armDbFault(page, { sql: PREFS_READ, mode: 'hold', times: 1 });
    await openPrefs(page);

    // They start editing at once, while their saved settings are still being read.
    const editing = (async () => {
      await page.getByTestId('pref-all-email').check();
      await page.getByTestId('pref-all-address').fill('owner@example.ug');
    })();
    // Either the screen says it is still reading, or (without the fix) the edits went in.
    await Promise.race([
      editing,
      page
        .getByTestId('prefs-loading')
        .waitFor()
        .catch(() => undefined),
    ]);

    // The read answers now, after the edits started.
    await releaseDbFaults(page);
    await editing;
    await expect(page.getByTestId('pref-all-email')).toBeChecked();
    await expect(page.getByTestId('pref-all-address')).toHaveValue('owner@example.ug');
    await page.getByTestId('prefs-save').click();
    await expect(page.getByTestId('prefs-saved')).toBeVisible();

    // What was stored is what they typed.
    await page.getByTestId('alerts-tab-centre').click();
    await openPrefs(page);
    await expect(page.getByTestId('pref-all-email')).toBeChecked();
    await expect(page.getByTestId('pref-all-address')).toHaveValue('owner@example.ug');
  });

  test('a failed read: a plain message, nothing offered to save over, and Try again', async ({
    page,
  }) => {
    await bootAlerts(page);
    // Settings saved earlier.
    await openPrefs(page);
    await page.getByTestId('pref-all-email').check();
    await page.getByTestId('pref-all-address').fill('owner@example.ug');
    await page.getByTestId('prefs-save').click();
    await expect(page.getByTestId('prefs-saved')).toBeVisible();
    await page.getByTestId('alerts-tab-centre').click();

    // The next read fails.
    await armDbFault(page, { sql: PREFS_READ, mode: 'fail', times: 1 });
    await openPrefs(page);
    const failed = page.getByTestId('prefs-load-failed');
    await expect(failed).toBeVisible();
    await expect(failed).toContainText('Could not read your settings.');
    // No defaults to save over what is stored.
    await expect(page.getByTestId('pref-all-email')).toHaveCount(0);
    await expect(page.getByTestId('prefs-save')).toHaveCount(0);

    // Try again reads them, unchanged.
    await page.getByTestId('prefs-load-retry').click();
    await expect(failed).toHaveCount(0);
    await expect(page.getByTestId('pref-all-email')).toBeChecked();
    await expect(page.getByTestId('pref-all-address')).toHaveValue('owner@example.ug');
  });
});

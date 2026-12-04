import { expect, test, type Page } from '@playwright/test';
import { CASHIER, openApp, PHARMACIST, seedUsers, switchTo } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * PT1 screenshots (made-up people only), light and dark, written to docs/screenshots/pt1/. Opt-in
 * (they rewrite committed files):
 *   DAWA_SHOTS=1 pnpm test:e2e e2e/patients-shots.spec.ts
 */
test.skip(process.env['DAWA_SHOTS'] !== '1', 'opt-in: set DAWA_SHOTS=1');

async function seedPos(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
}

for (const scheme of ['light', 'dark'] as const) {
  test(`patients screens, ${scheme}`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await openApp(page);
    await seedPos(page);
    await seedUsers(page);
    await switchTo(page, PHARMACIST.name, PHARMACIST.pin);
    await goTo(page, 'nav-patients');

    for (const [name, phone] of [
      ['Mary Testwoman', '0701 000 222'],
      ['Jane Testperson', '0772 000 111'],
    ] as const) {
      await page.getByTestId('patients-add').click();
      await page.getByTestId('np-name').fill(name);
      await page.getByTestId('np-phone').fill(phone);
      await page.getByTestId('np-save').click();
      await expect(page.getByTestId('patient-title')).toHaveText(name);
    }

    // The new-patient form with a phone error.
    await page.getByTestId('patients-add').click();
    await page.getByTestId('np-name').fill('Sam Sample');
    await page.getByTestId('np-phone').fill('0772');
    await expect(page.getByTestId('np-phone-error')).toBeVisible();
    await page.screenshot({ path: `docs/screenshots/pt1/new-patient-error-${scheme}.png` });

    // A patient with health details and all consents.
    await page.getByTestId('patients-row').filter({ hasText: 'Jane Testperson' }).click();
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-records-give').click();
    await page.getByTestId('pd-allergies').fill('Rash with one antibiotic');
    await page.getByTestId('pd-class-input').fill('Antibiotics');
    await page.getByTestId('pd-class-input').press('Enter');
    await page.getByTestId('pd-conditions').fill('Asthma');
    await page.getByTestId('pd-save-details').click();
    await page.getByTestId('consent-contact-give').click();
    await expect(page.getByTestId('contact-panel')).toBeVisible();
    await page.screenshot({
      path: `docs/screenshots/pt1/patient-details-${scheme}.png`,
      fullPage: true,
    });

    // The contact panel on its own.
    await page.getByTestId('contact-panel').scrollIntoViewIfNeeded();
    await page
      .getByTestId('contact-panel')
      .screenshot({ path: `docs/screenshots/pt1/contact-${scheme}.png` });

    // The cashier's limited view.
    await switchTo(page, CASHIER.name, CASHIER.pin);
    await page.getByTestId('patients-row').filter({ hasText: 'Jane Testperson' }).click();
    await expect(page.getByTestId('pd-limited')).toBeVisible();
    await page.screenshot({
      path: `docs/screenshots/pt1/cashier-view-${scheme}.png`,
      fullPage: true,
    });

    // Sell: pick or quick-add a patient (F2).
    await goTo(page, 'nav-retail-pos');
    await page.keyboard.press('F2');
    await page.locator('#pos-customer').fill('mary');
    await expect(page.getByTestId('pos-patient-hit').first()).toBeVisible();
    await page.screenshot({
      path: `docs/screenshots/pt1/sell-pick-patient-${scheme}.png`,
      clip: { x: 0, y: 0, width: 1280, height: 420 },
    });
  });
}

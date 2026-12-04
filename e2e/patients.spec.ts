import { expect, test, type Page } from '@playwright/test';
import { CASHIER, openApp, OWNER, PHARMACIST, seedUsers, switchTo } from './auth-helpers.js';
import { goTo, hasNavItem } from './nav-helpers.js';

/** Made-up people and numbers only (the repository is public). */
const JANE = { name: 'Jane Testperson', typed: '0772 000 111', e164: '+256772000111' };

async function seedPos(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('test seed hooks not available');
    await win.__DAWA_TEST_SEED_POS__();
  });
}

async function addPatientOnScreen(page: Page, name: string, phone: string): Promise<void> {
  await page.getByTestId('patients-add').click();
  await page.getByTestId('np-name').fill(name);
  await page.getByTestId('np-phone').fill(phone);
  await page.getByTestId('np-save').click();
  await expect(page.getByTestId('patient-title')).toHaveText(name);
}

test.describe('PT1 patients', () => {
  test('add, validate the phone, consent gate, health details, contact buttons, history, audit and erase - offline', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await openApp(page);
    await seedPos(page);
    await seedUsers(page);
    await context.setOffline(true);
    // wa.me must never be requested by the app itself: only a click on the link may open it.
    const waRequests: string[] = [];
    await context.route('https://wa.me/**', (route) => {
      waRequests.push(route.request().url());
      return route.abort();
    });

    await goTo(page, 'nav-patients');
    await expect(page.getByTestId('patients-empty')).toBeVisible();

    // 1. Phone validation (Uganda numbers only), stored in +256 form.
    await page.getByTestId('patients-add').click();
    await page.getByTestId('np-name').fill(JANE.name);
    await page.getByTestId('np-phone').fill('0772');
    await expect(page.getByTestId('np-phone-error')).toContainText('10 digits');
    await page.getByTestId('np-phone').fill('+254 712 345 678');
    await expect(page.getByTestId('np-phone-error')).toContainText('Only Uganda numbers');
    await page.getByTestId('np-phone').fill(JANE.typed);
    await expect(page.getByText(`Saved as ${JANE.e164}`)).toBeVisible();
    await page.getByTestId('np-save').click();
    await expect(page.getByTestId('patient-title')).toHaveText(JANE.name);
    await expect(page.getByTestId('pd-phone')).toHaveValue('0772 000 111');

    // 2. Search by name and by phone typed several ways.
    for (const q of ['jane', 'test', '0772 000', '+256772000', '000111']) {
      await page.getByTestId('patients-search').fill(q);
      await expect(page.getByTestId('patients-row')).toHaveCount(1);
    }
    await page.getByTestId('patients-search').fill('zzz');
    await expect(page.getByTestId('patients-empty')).toBeVisible();
    await page.getByTestId('patients-search').fill('');
    await page.getByTestId('patients-row').first().click();

    // 3. No contact consent yet: no WhatsApp or SMS buttons, and the reason is shown.
    await expect(page.getByTestId('contact-no-consent')).toBeVisible();
    await expect(page.getByTestId('contact-whatsapp')).toHaveCount(0);

    // 4. Health details are opened on purpose (and recorded). Without the records consent they
    //    cannot be saved.
    await page.getByTestId('pd-open-details').click();
    await expect(page.getByTestId('pd-records-needed')).toBeVisible();
    await expect(page.getByTestId('pd-allergies')).toBeDisabled();
    await expect(page.getByTestId('consent-records-state')).toHaveText('Not given');
    await page.getByTestId('consent-records-give').click();
    await expect(page.getByTestId('consent-records-state')).toContainText(
      `recorded by ${OWNER.name}`,
    );
    await expect(page.getByTestId('pd-allergies')).toBeEnabled();
    await page.getByTestId('pd-allergies').fill('Penicillin rash');
    await page.getByTestId('pd-class-input').fill('Antibiotics');
    await page.getByTestId('pd-class-input').press('Enter');
    await page.getByTestId('pd-conditions').fill('Asthma');
    await page.getByTestId('pd-age-only').check();
    await page.getByTestId('pd-age').fill('34');
    await page.getByTestId('pd-save-details').click();
    await expect(page.getByTestId('pd-save-details')).toHaveCount(0);

    // 5. Contact consent is separate: giving it enables the buttons, with a prefilled editable text.
    await page.getByTestId('consent-contact-give').click();
    await expect(page.getByTestId('contact-panel')).toBeVisible();
    await expect(page.getByTestId('contact-text')).toHaveValue(/^Hello Jane, this is .*refill/);
    await page.getByTestId('contact-template').selectOption('rx_ready');
    await expect(page.getByTestId('contact-text')).toHaveValue(/ready for collection/);
    const href = await page.getByTestId('contact-whatsapp').getAttribute('href');
    expect(href).toMatch(/^https:\/\/wa\.me\/256772000111\?text=Hello%20Jane/);
    expect(await page.getByTestId('contact-sms').getAttribute('href')).toMatch(
      /^sms:\+256772000111\?body=Hello%20Jane/,
    );
    // The stock text names no medicine or condition, even though this patient has some on file.
    const text = await page.getByTestId('contact-text').inputValue();
    expect(text).not.toMatch(/penicillin|asthma|antibiotic/i);
    expect(waRequests).toEqual([]); // nothing is requested until a person clicks
    await page.getByTestId('contact-whatsapp').click({ modifiers: [] });
    await expect(page.getByTestId('contact-log')).toContainText(
      'Contacted via WhatsApp by Olivia Owner',
    );

    // 6. A sale linked to the patient on Sell (F2), then the history shows it.
    await goTo(page, 'nav-retail-pos');
    await page.keyboard.press('F2');
    await page.locator('#pos-customer').fill('jane');
    await page.getByTestId('pos-patient-hit').first().click();
    await expect(page.getByTestId('pos-patient-linked')).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();
    const search = page.getByTestId('pos-search-input');
    await expect(async () => {
      await search.focus();
      await search.fill('pcm');
      await page.keyboard.press('Enter');
      await expect(page.getByTestId('cart-total')).not.toHaveText('UGX 0', { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    await search.focus();
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toBeVisible();

    await goTo(page, 'nav-patients');
    await page.getByTestId('patients-row').first().click();
    await page.getByTestId('pd-open-history').click();
    await expect(page.getByTestId('pd-history')).toContainText('UGX 2,500');

    // 7. The audit trail records who opened health details and history, with no personal data.
    await goTo(page, 'nav-audit');
    await page.getByTestId('audit-category').selectOption('patients');
    const audit = page.getByTestId('audit-table');
    await expect(audit).toContainText('Opened health details of patient');
    await expect(audit).toContainText('Opened purchase history of patient');
    await expect(audit).toContainText('Contacted patient');
    await expect(audit).not.toContainText('Penicillin');
    await expect(audit).not.toContainText('Jane');
    await expect(audit).not.toContainText('000111');

    // 8. Erase on request: typed confirmation, then the patient is gone from search.
    await goTo(page, 'nav-patients');
    await page.getByTestId('patients-row').first().click();
    await page.getByTestId('pd-erase').click();
    await expect(page.getByTestId('erase-submit')).toBeDisabled();
    await page.getByTestId('erase-confirm').fill('ERASE');
    await page.getByTestId('erase-submit').click();
    await expect(page.getByTestId('patients-empty')).toBeVisible();
    await page.getByTestId('patients-search').fill('jane');
    await expect(page.getByTestId('patients-empty')).toBeVisible();

    // The erase is in the audit trail, and the chain still verifies with the scrubbed records.
    await goTo(page, 'nav-audit');
    await page.getByTestId('audit-category').selectOption('patients');
    await expect(page.getByTestId('audit-table')).toContainText('Erased patient');
    await expect(page.getByTestId('audit-table')).not.toContainText('Jane');
    await page.getByTestId('audit-verify').click();
    await expect(page.getByTestId('audit-integrity')).toContainText('Intact');
  });

  test('a cashier finds and adds patients by name and phone, and never sees health details or history', async ({
    page,
  }) => {
    await openApp(page);
    await seedPos(page);
    await seedUsers(page);
    // The pharmacist records a patient with health details first.
    await switchTo(page, PHARMACIST.name, PHARMACIST.pin);
    await goTo(page, 'nav-patients');
    await addPatientOnScreen(page, JANE.name, JANE.typed);
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-records-give').click();
    await page.getByTestId('pd-notes').fill('Private note for the pharmacist');
    await page.getByTestId('pd-save-details').click();
    await expect(page.getByTestId('pd-save-details')).toHaveCount(0);

    // The cashier: sees the patient (name and phone), nothing else.
    await switchTo(page, CASHIER.name, CASHIER.pin);
    expect(await hasNavItem(page, 'nav-patients')).toBe(true);
    await goTo(page, 'nav-patients');
    await page.getByTestId('patients-search').fill('jane');
    await page.getByTestId('patients-row').first().click();
    await expect(page.getByTestId('pd-limited')).toBeVisible();
    await expect(page.getByTestId('pd-open-details')).toHaveCount(0);
    await expect(page.getByTestId('pd-open-history')).toHaveCount(0);
    await expect(page.getByTestId('pd-erase')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Private note');

    // Quick-add on Sell by phone, linked to the sale at once.
    await goTo(page, 'nav-retail-pos');
    await page.keyboard.press('F2');
    await page.locator('#pos-customer').fill('0701 000 222');
    await page.getByTestId('pos-patient-new').click();
    await page.getByTestId('pos-np-name').fill('Mary Testwoman');
    await expect(page.getByTestId('pos-np-phone')).toHaveValue('0701 000 222');
    await page.getByTestId('pos-np-save').click();
    await expect(page.getByTestId('pos-patient-linked')).toBeVisible();

    // The cashier still cannot record consents or read the history (the core refuses).
    await goTo(page, 'nav-patients');
    await page.getByTestId('patients-search').fill('mary');
    await page.getByTestId('patients-row').first().click();
    await expect(page.getByTestId('contact-no-consent')).toBeVisible();
    await expect(page.getByTestId('contact-record-consent')).toHaveCount(0);
  });
});

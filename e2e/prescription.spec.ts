import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * PT1 part B (ADR-024): photograph a prescription, read it online ONLY with the patient's consent
 * (the Worker is mocked: CI never calls the model), review it beside the photo, and keep it.
 * Made-up people and drugs only.
 */

const READER = 'https://reader.dawatill.app';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type, x-dawa-device',
  'access-control-allow-methods': 'POST, OPTIONS',
};

const f = (value: unknown, confidence = 0.97) => ({
  value,
  confidence,
  uncertain: value !== null && confidence < 0.85,
});
const none = f(null, 0);

const RX_OK = {
  kind: 'prescription',
  prescriber: {
    name: f('Dr Test Prescriber'),
    qualification: f('MBChB', 0.6),
    address: f('Test Clinic, Kampala'),
  },
  date: f('2026-11-27'),
  patient: { name: f('Jane Testperson'), age: f(34), address: f('Plot 1, Test Road', 0.7) },
  items: [
    {
      drug: f('Panadol'),
      strength: f('500 mg'),
      form: f('tablet'),
      dose: f('1 tablet'),
      frequency: f('3 times a day'),
      duration: f('5 days'),
      quantity: f(15, 0.7),
      repeats: f(0),
    },
  ],
  signature: 'yes',
  notes: ['Repeat every 30 days'],
  meta: {
    model: 'claude-sonnet-5-5',
    latencyMs: 5000,
    images: 1,
    promptVersion: 'rx-test',
    allowance: { entitled: true },
  },
};
void none;

async function png(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 900;
    c.height = 600;
    const g = c.getContext('2d') as CanvasRenderingContext2D;
    g.fillStyle = '#f2efe6';
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#111';
    g.font = 'bold 40px Arial, sans-serif';
    g.fillText('Rx  (made-up test prescription)', 40, 120);
    g.fillText('Panadol 500 mg  1 x 3 x 5', 40, 220);
    return c.toDataURL('image/png').split(',')[1] as string;
  });
  return Buffer.from(b64, 'base64');
}

async function seed(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.localStorage.setItem('dawa.reading.device', 'cloud');
  });
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (/^(http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/|data:|blob:)/.test(u))
      return route.continue();
    if (u.startsWith(READER)) return route.fallback();
    return route.abort();
  });
  await openApp(page);
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });
}

async function mockReader(
  context: BrowserContext,
  respond: () => { status: number; body: unknown },
): Promise<{ count: number; forms: string[] }> {
  const seen = { count: 0, forms: [] as string[] };
  await context.route(`${READER}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS')
      return route.fulfill({ status: 204, headers: CORS });
    seen.count += 1;
    seen.forms.push(route.request().url());
    const r = respond();
    return route.fulfill({
      status: r.status,
      contentType: 'application/json',
      headers: CORS,
      body: JSON.stringify(r.body),
    });
  });
  return seen;
}

async function newPatient(page: Page, name: string, phone: string): Promise<void> {
  await page.getByTestId('patients-add').click();
  await page.getByTestId('np-name').fill(name);
  await page.getByTestId('np-phone').fill(phone);
  await page.getByTestId('np-save').click();
  await expect(page.getByTestId('patient-title')).toHaveText(name);
}

test.describe('PT1 part B: prescriptions', () => {
  test('with the cloud consent: read online, amber fields, the s.20 checklist, nothing saved until confirm, only ticked patient fields change', async ({
    page,
    context,
  }) => {
    test.setTimeout(150_000);
    const seen = await mockReader(context, () => ({ status: 200, body: RX_OK }));
    await seed(page);
    await goTo(page, 'nav-patients');
    await newPatient(page, 'Jane Testperson', '0772 000 111');
    // Online reading needs its own consent, recorded on the patient.
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-cloud_reading-give').click();
    await expect(page.getByTestId('consent-cloud_reading-state')).toContainText('Given');
    await expect(page.getByTestId('pd-address')).toHaveValue('');

    await page.getByTestId('pd-photograph-rx').click();
    await expect(page.getByTestId('rx-capture')).toBeVisible();
    await expect(page.getByTestId('rx-read')).toBeDisabled(); // no photo yet
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await expect(page.getByTestId('rx-thumbs')).toBeVisible();
    await expect(page.getByTestId('rx-cloud-note')).toContainText('agreed to online reading');
    expect(seen.count).toBe(0); // nothing is sent until the button is pressed
    await page.getByTestId('rx-read').click();

    // Review: the photo beside the fields; the reader's unsure values are amber.
    await expect(page.getByTestId('rx-review')).toBeVisible({ timeout: 30_000 });
    expect(seen.count).toBe(1);
    await expect(page.getByTestId('rx-photo')).toBeVisible();
    await expect(page.getByTestId('rx-prescriber-name')).toHaveValue('Dr Test Prescriber');
    await expect(page.getByTestId('rx-prescriber-qual')).toHaveAttribute('data-amber', 'true');
    await expect(page.getByTestId('rx-prescriber-name')).not.toHaveAttribute('data-amber', 'true');
    await expect(page.getByTestId('rx-item-0-quantity')).toHaveAttribute('data-amber', 'true');
    // Touching an amber field clears the flag.
    await page.getByTestId('rx-prescriber-qual').fill('MBChB, MMed');
    await expect(page.getByTestId('rx-prescriber-qual')).not.toHaveAttribute('data-amber', 'true');

    // The checklist: signed and indelible are the pharmacist's own ticks.
    await expect(page.getByTestId('rx-check-signed')).toHaveAttribute('data-ok', 'false');
    await expect(page.getByTestId('rx-check-indelible')).toHaveAttribute('data-ok', 'false');
    await expect(page.getByTestId('rx-check-dated')).toHaveAttribute('data-ok', 'true');
    await expect(page.getByTestId('rx-check-totals')).toHaveAttribute('data-ok', 'true');
    await expect(page.getByTestId('rx-tick-not-supplied')).not.toBeChecked();
    await expect(page.getByTestId('rx-check-not_fully_dispensed')).toHaveAttribute(
      'data-ok',
      'false',
    );
    await page.getByTestId('rx-tick-signed').check();
    await page.getByTestId('rx-tick-indelible').check();
    await page.getByTestId('rx-tick-not-supplied').check();
    await expect(page.getByTestId('rx-check-signed')).toHaveAttribute('data-ok', 'true');
    await expect(page.getByTestId('rx-check-indelible')).toHaveAttribute('data-ok', 'true');

    // Patient suggestions are off until ticked: confirm with only the address ticked.
    await expect(page.getByTestId('rx-update-address')).not.toBeChecked();
    await expect(page.getByTestId('rx-update-age')).not.toBeChecked();
    await page.getByTestId('rx-update-address').check();

    // Nothing is stored before Confirm.
    await page.getByTestId('rx-close').click();
    await page.getByTestId('pd-open-rx').click();
    await expect(page.getByTestId('pd-rx-empty')).toBeVisible();

    await page.getByTestId('pd-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await page.getByTestId('rx-read').click();
    await expect(page.getByTestId('rx-review')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('rx-tick-signed').check();
    await page.getByTestId('rx-tick-indelible').check();
    await page.getByTestId('rx-tick-not-supplied').check();
    await page.getByTestId('rx-update-address').check();
    await page.getByTestId('rx-confirm').click();
    await expect(page.getByTestId('rx-done')).toBeVisible();
    await page.getByTestId('rx-finish').click();

    // Kept: listed on the patient; the ticked address was written, the unticked age was not.
    await page.getByTestId('pd-open-rx').click();
    await expect(page.getByTestId('pd-rx-list')).toContainText('Dr Test Prescriber');
    await expect(page.getByTestId('pd-rx-list')).toContainText('Panadol 500 mg');
    await expect(page.getByTestId('pd-rx-list')).toContainText('supplied 0 of 1');
    // The stored photo opens through the audited viewer.
    await page.locator('[data-testid^="pd-rx-photo-rx-"]').first().click();
    await expect(page.getByTestId('pd-rx-photo-modal')).toBeVisible();
    await page.getByTestId('pd-rx-photo-close').click();
    // The open details form shows the stored address (written because it was ticked).
    await expect(page.getByTestId('pd-address')).toHaveValue('Plot 1, Test Road');
    await expect(page.getByTestId('pd-age-only')).not.toBeChecked();
    await expect(page.getByTestId('pd-dob')).toHaveValue('');
  });

  test('consent withdrawn after the read: the record is refused, "Keep as manual entry" clears what was read and keeps the photo, and it saves as manual', async ({
    page,
    context,
  }) => {
    test.setTimeout(150_000);
    await mockReader(context, () => ({ status: 200, body: RX_OK }));
    await seed(page);
    await goTo(page, 'nav-patients');
    await newPatient(page, 'Jane Testperson', '0772 000 111');
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-cloud_reading-give').click();
    await expect(page.getByTestId('consent-cloud_reading-state')).toContainText('Given');
    await page.getByTestId('pd-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await page.getByTestId('rx-read').click();
    await expect(page.getByTestId('rx-review')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('rx-prescriber-name')).toHaveValue('Dr Test Prescriber');
    await expect(page.getByTestId('rx-amber-note')).toBeVisible();

    // Another window or till withdraws the consent while this review is open.
    await page.evaluate(async () => {
      const w = window as unknown as {
        __DAWA_TEST_WITHDRAW_CLOUD_CONSENT__?: (n: string) => Promise<void>;
      };
      await w.__DAWA_TEST_WITHDRAW_CLOUD_CONSENT__?.('Jane Testperson');
    });
    await page.getByTestId('rx-tick-signed').check();
    await page.getByTestId('rx-tick-indelible').check();
    await page.getByTestId('rx-tick-not-supplied').check();
    await page.getByTestId('rx-update-address').check();
    await page.getByTestId('rx-confirm').click();

    // Refused with a clear choice, not a raw error; nothing is saved.
    await expect(page.getByTestId('rx-consent-gone')).toBeVisible();
    await expect(page.getByTestId('rx-error')).toHaveCount(0);
    await page.getByTestId('rx-keep-manual').click();

    // Nothing read online survives; the photo stays beside the form.
    await expect(page.getByTestId('rx-consent-gone')).toHaveCount(0);
    await expect(page.getByTestId('rx-notice')).toContainText('withdrew');
    await expect(page.getByTestId('rx-photo')).toBeVisible();
    await expect(page.getByTestId('rx-amber-note')).toHaveCount(0);
    await expect(page.getByTestId('rx-prescriber-name')).toHaveValue('');
    await expect(page.getByTestId('rx-patient-name')).toHaveValue('');
    await expect(page.getByTestId('rx-item-0-drug')).toHaveValue('');
    await expect(page.getByTestId('rx-tick-signed')).not.toBeChecked();
    await expect(page.getByTestId('rx-update-address')).toHaveCount(0);

    // Typed by hand, it saves.
    await page.getByTestId('rx-item-0-drug').fill('Panadol');
    await page.getByTestId('rx-confirm').click();
    await expect(page.getByTestId('rx-done')).toBeVisible();
    await page.getByTestId('rx-finish').click();
    await page.getByTestId('pd-open-rx').click();
    await expect(page.getByTestId('pd-rx-list')).toContainText('Panadol');
    await expect(page.getByTestId('pd-rx-list')).not.toContainText('Dr Test Prescriber');
  });

  test('without the cloud consent nothing is sent: the pharmacist enters it by hand with the photo beside the form', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    const seen = await mockReader(context, () => ({ status: 200, body: RX_OK }));
    await seed(page);
    await goTo(page, 'nav-patients');
    await newPatient(page, 'Mary Testwoman', '0701 000 222');
    await page.getByTestId('pd-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await expect(page.getByTestId('rx-cloud-why')).toContainText(
      'has not agreed to online reading',
    );
    await expect(page.getByTestId('rx-read')).toBeDisabled();
    await page.getByTestId('rx-by-hand').click();
    await expect(page.getByTestId('rx-photo')).toBeVisible();
    await expect(page.getByTestId('rx-amber-note')).toHaveCount(0);

    // A by-hand form: the checklist is mostly open, and saving needs only a medicine.
    await expect(page.getByTestId('rx-confirm')).toBeDisabled();
    await page.getByTestId('rx-item-0-drug').fill('Panadol');
    await page.getByTestId('rx-item-0-quantity').fill('10');
    await expect(page.getByTestId('rx-check-prescriber')).toHaveAttribute('data-ok', 'false');
    await expect(page.getByTestId('rx-confirm')).toBeEnabled();
    await page.getByTestId('rx-confirm').click();
    await expect(page.getByTestId('rx-done')).toBeVisible();
    expect(seen.count).toBe(0);
  });

  test('a reader failure or no licence allowance falls back to entry by hand, with a clear message', async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000);
    await mockReader(context, () => ({
      status: 402,
      body: {
        error: { code: 'not_entitled', message: 'x' },
        allowance: { entitled: false, used: 0, limit: 0 },
      },
    }));
    await seed(page);
    await goTo(page, 'nav-patients');
    await newPatient(page, 'Jane Testperson', '0772 000 111');
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-cloud_reading-give').click();
    await page.getByTestId('pd-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await page.getByTestId('rx-read').click();
    await expect(page.getByTestId('rx-notice')).toContainText('part of DawaTill Plus', {
      timeout: 30_000,
    });
    await expect(page.getByTestId('rx-photo')).toBeVisible();
  });

  test('on Sell: photograph, add the items to the cart, sell, and the prescription counts the supply', async ({
    page,
    context,
  }) => {
    test.setTimeout(180_000);
    await mockReader(context, () => ({ status: 200, body: RX_OK }));
    await seed(page);
    await goTo(page, 'nav-patients');
    await newPatient(page, 'Jane Testperson', '0772 000 111');
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-cloud_reading-give').click();

    await goTo(page, 'nav-retail-pos');
    await page.keyboard.press('F2');
    await page.locator('#pos-customer').fill('jane');
    await page.getByTestId('pos-patient-hit').first().click();
    await page.getByTestId('pos-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await page.getByTestId('rx-read').click();
    await expect(page.getByTestId('rx-review')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('rx-tick-signed').check();
    await page.getByTestId('rx-tick-indelible').check();
    await page.getByTestId('rx-tick-not-supplied').check();
    await page.getByTestId('rx-confirm').click();
    await expect(page.getByTestId('rx-done')).toBeVisible();
    await page.getByTestId('rx-add-to-cart').click();
    // Nothing is in the cart until the pharmacist has confirmed (or skipped) every line.
    await expect(page.getByTestId('rx-match')).toBeVisible();
    await expect(page.getByTestId('pos-cart-lines')).toHaveCount(0);
    await expect(page.getByTestId('rx-match-add')).toBeDisabled();
    const line = page.getByTestId('rx-match-line-0');
    await expect(line.getByRole('radio').first()).toBeVisible({ timeout: 15_000 });
    if (!(await line.getByRole('radio').first().isChecked()))
      await line.getByRole('radio').first().check();
    const unit = page.getByTestId('rx-match-unit-0');
    if ((await unit.inputValue()) === '') await unit.selectOption({ index: 1 });
    await page.getByTestId('rx-match-use-0').click();
    await expect(page.getByTestId('rx-match-add')).toBeEnabled();
    await page.getByTestId('rx-match-add').click();
    await expect(page.getByTestId('pos-cart-lines')).toContainText('Panadol');
    await expect(page.getByTestId('cart-total')).not.toHaveText('UGX 0');

    await page.getByRole('button', { name: 'Done' }).click();
    await page.getByTestId('pos-search-input').focus();
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toBeVisible({ timeout: 20_000 });

    await goTo(page, 'nav-patients');
    await page.getByTestId('patients-row').first().click();
    await page.getByTestId('pd-open-rx').click();
    await expect(page.getByTestId('pd-rx-list')).toContainText('supplied 1 of 1');
    await expect(page.getByTestId('pd-rx-list')).toContainText('fully dispensed');
  });
});

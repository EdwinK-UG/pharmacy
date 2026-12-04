import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { openApp } from './auth-helpers.js';
import { goTo } from './nav-helpers.js';

/**
 * PT1 part B screenshots (made-up people and drugs only), light and dark, written to
 * docs/screenshots/pt1/. Opt-in (they rewrite committed files):
 *   DAWA_SHOTS=1 pnpm test:e2e e2e/prescription-shots.spec.ts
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

test.skip(process.env['DAWA_SHOTS'] !== '1', 'opt-in: set DAWA_SHOTS=1');

for (const scheme of ['light', 'dark'] as const) {
  test(`prescription screens, ${scheme}`, async ({ page, context }) => {
    test.setTimeout(150_000);
    await page.setViewportSize({ width: 1400, height: 1000 });
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    await mockReader(context, () => ({ status: 200, body: RX_OK }));
    await seed(page);
    await goTo(page, 'nav-patients');
    await newPatient(page, 'Mary Testwoman', '0701 000 222');
    await newPatient(page, 'Jane Testperson', '0772 000 111');
    await page.getByTestId('pd-open-details').click();
    await page.getByTestId('consent-cloud_reading-give').click();

    await page.getByTestId('pd-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await expect(page.getByTestId('rx-cloud-note')).toBeVisible();
    await page.screenshot({ path: `docs/screenshots/pt1/rx-capture-${scheme}.png` });
    await page.getByTestId('rx-read').click();
    await expect(page.getByTestId('rx-review')).toBeVisible({ timeout: 30_000 });
    await page.getByTestId('rx-flow').evaluate((el) => (el.scrollTop = 0));
    await page.screenshot({ path: `docs/screenshots/pt1/rx-review-${scheme}.png` });
    await page.getByTestId('rx-checklist').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `docs/screenshots/pt1/rx-checklist-${scheme}.png` });
    await page.getByTestId('rx-tick-signed').check();
    await page.getByTestId('rx-tick-indelible').check();
    await page.getByTestId('rx-tick-not-supplied').check();
    await page.getByTestId('rx-confirm').click();
    await expect(page.getByTestId('rx-done')).toBeVisible();
    await page.getByTestId('rx-finish').click();

    // The photo can be looked at later (audited), from the patient's prescription list.
    await page.getByTestId('pd-open-rx').click();
    await page.locator('[data-testid^="pd-rx-photo-rx-"]').first().click();
    await expect(page.getByTestId('pd-rx-photo-modal')).toBeVisible();
    await page.screenshot({ path: `docs/screenshots/pt1/rx-view-photo-${scheme}.png` });
    await page.getByTestId('pd-rx-photo-close').click();

    // Sell: every line is matched by the pharmacist before it enters the cart.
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
    await page.getByTestId('rx-confirm').click();
    await expect(page.getByTestId('rx-done')).toBeVisible();
    await page.getByTestId('rx-add-to-cart').click();
    await expect(page.getByTestId('rx-match-line-0').getByRole('radio').first()).toBeVisible({
      timeout: 15_000,
    });
    await page.screenshot({ path: `docs/screenshots/pt1/rx-match-${scheme}.png` });
    await page.getByTestId('rx-close').click();
    await goTo(page, 'nav-patients');

    // No consent: entered by hand beside the photo.
    await page.getByTestId('patients-row').filter({ hasText: 'Mary Testwoman' }).click();
    await page.getByTestId('pd-photograph-rx').click();
    await page
      .getByTestId('rx-file')
      .setInputFiles({ name: 'rx.png', mimeType: 'image/png', buffer: await png(page) });
    await expect(page.getByTestId('rx-cloud-why')).toBeVisible();
    await page.screenshot({ path: `docs/screenshots/pt1/rx-no-consent-${scheme}.png` });
  });
}

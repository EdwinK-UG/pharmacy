import { expect, test } from '@playwright/test';
import { openApp, waitForSearchReady, OWNER } from './auth-helpers.js';
import { armDbFault, installDbFaults } from './db-faults.js';
import { goTo } from './nav-helpers.js';

test('Voice sale holds ambiguous speech, preserves base quantity and rechecks a changed course', async ({
  page,
}) => {
  const by = (id: string) => page.getByTestId(id);
  await installDbFaults(page);
  // This test types every order. CI's headless Chromium crashed the page as the Voice sale
  // screen asked about local speech, so the speech API is hidden here. Real Chrome and
  // WebView2 still need a manual check of that path.
  await page.addInitScript(() => {
    for (const key of ['SpeechRecognition', 'webkitSpeechRecognition']) {
      Object.defineProperty(window, key, { value: undefined, configurable: true });
    }
  });
  await openApp(page, '/?experiments=voice-sale');
  await page.evaluate(async () => {
    const app = window as unknown as {
      __DAWA_TEST_SEED_POS__: (o: { registered: boolean }) => Promise<void>;
    };
    await app.__DAWA_TEST_SEED_POS__({ registered: true });
  });
  await waitForSearchReady(page);
  await goTo(page, 'nav-voice-sale');
  await by('owner-confirm').or(by('voice-sale-view')).first().waitFor();
  if (await by('owner-confirm').isVisible()) {
    await by('owner-confirm-password').fill(OWNER.password);
    await by('owner-confirm-submit').click();
  }
  await by('voice-sale-enabled').check();
  await by('voice-sale-save').click();
  await expect(by('voice-sale-saved')).toBeVisible();
  await goTo(page, 'nav-retail-pos');
  const check = async (text: string) => {
    await by('voice-sale-input').fill(text);
    await by('voice-sale-understand-btn').click();
    await expect(by('voice-row-0')).toBeVisible();
  };
  await by('pos-voice-sale-btn').click();
  await check('Panadol one-half a tablet twice daily for five days');
  await expect(by('voice-sale-add-btn')).toBeDisabled();
  await check('Panadol two tablets');
  await by('voice-sale-add-btn').click();
  await expect(by('cart-total')).toHaveText('UGX 600');
  await page.locator('#cl-unit-0').click();
  await expect(by('cart-total')).toHaveText('UGX 600');
  // An audit write that fails after checkout must leave the payment alone.
  await armDbFault(page, {
    sql: '^insert into "ops"',
    params: 'voice_sale.recorded',
    mode: 'fail',
    times: 1,
  });
  await page.keyboard.press('F9');
  await expect(by('cart-total')).toHaveText('UGX 0');
  await by('pos-voice-sale-btn').click();
  await check('Panadol 1x2x5');
  await by('voice-sale-add-btn').click();
  await expect(by('cart-total')).toHaveText('UGX 3,000');
  await page.locator('#cl-unit-0').click();
  await expect(by('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F9');
  await expect(by('approval-dialog')).toContainText('10 base units');
  await expect(by('approval-dialog')).toContainText('Take 1 tablet twice a day for 5 days');
  await by('approval-cancel').click();
  await expect(by('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F9');
  await by('approval-submit').click();
  await expect(by('cart-total')).toHaveText('UGX 0');
  const stats = await page.evaluate(() =>
    (
      window as unknown as {
        __DAWA_TEST_LEDGER_STATS__: () => Promise<{ sales: number; integrityValid: boolean }>;
      }
    ).__DAWA_TEST_LEDGER_STATS__(),
  );
  expect(stats).toMatchObject({ sales: 2, integrityValid: true });
});

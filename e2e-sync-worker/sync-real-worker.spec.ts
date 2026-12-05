/**
 * A PC and a phone join and sync through the REAL relay Worker (run by the config under
 * `wrangler dev --local --env staging`), as on staging: TEST builds with the built-in test licence.
 * It proves the staging path end to end, including R1: the joining phone does not issue itself a
 * test licence; the PC adds it to the test licence once it claims the code and hands the revision
 * to the relay; the phone fetches it with "Get my licence". Then the owner removes the phone from the
 * PC as broken (ADR-026, "sync first, then remove"): the phone, back online, sends a change it made
 * offline and removes itself; it locks, and the PC re-signs the test licence without it.
 * Made-up data only.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { goTo } from '../e2e/nav-helpers.js';

const OWNER = { name: 'Olivia Owner', pin: '1234', password: 'owner-pass-1' };

async function cheapHashes(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: { N: 1024, r: 8, p: 1 },
      password: { N: 1024, r: 8, p: 1 },
    };
  });
}

async function firstRun(page: Page): Promise<void> {
  await page.goto('/');
  await page.getByTestId('eula-agree').check();
  await page.getByTestId('eula-name').fill(OWNER.name);
  await page.getByTestId('eula-accept').click();
  await page.getByTestId('fr-name').fill(OWNER.name);
  await page.getByTestId('fr-password').fill(OWNER.password);
  await page.getByTestId('fr-password2').fill(OWNER.password);
  await page.getByTestId('fr-pin').fill(OWNER.pin);
  await page.getByTestId('fr-pin2').fill(OWNER.pin);
  await page.getByTestId('fr-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 60_000 });
}

async function signIn(page: Page): Promise<void> {
  await page.getByTestId(`login-user-${OWNER.name}`).click();
  await page.getByTestId('login-pin').fill(OWNER.pin);
  await page.getByTestId('login-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
}

/** Presses Sync now until the status says Synced (the other side may still be uploading). */
async function syncUntil(page: Page, check: () => Promise<boolean>): Promise<void> {
  await expect
    .poll(
      async () => {
        await goTo(page, 'nav-devices');
        await page.getByTestId('sync-now').click();
        await expect(page.getByTestId('sync-status-text')).not.toHaveText('Syncing…', {
          timeout: 30_000,
        });
        return check();
      },
      { timeout: 90_000, intervals: [1_000, 2_000] },
    )
    .toBe(true);
}

test('a PC and a phone join and sync through the real relay Worker (staging path)', async ({
  browser,
}) => {
  // --- The PC: a TEST build installs the test licence by itself; owner, sample stock. ---
  const pcCtx = await browser.newContext();
  await cheapHashes(pcCtx);
  const pc = await pcCtx.newPage();
  await firstRun(pc);
  await pc.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('__DAWA_TEST_SEED_POS__ not available');
    await win.__DAWA_TEST_SEED_POS__();
  });

  // Add a device: the code registers a pairing token with the real Worker.
  await goTo(pc, 'nav-devices');
  await pc.getByTestId('add-device').click();
  await pc.getByText('Cannot scan? Show the link').click();
  await expect(pc.getByTestId('add-device-link')).toHaveValue(/&k=.+&p=/, { timeout: 60_000 });
  const link = await pc.getByTestId('add-device-link').inputValue();

  // --- The phone opens the link (a fresh TEST build: no test licence of its own). ---
  const phoneCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  await cheapHashes(phoneCtx);
  const phone = await phoneCtx.newPage();
  await phone.goto(link.replace(/^https?:\/\/[^/]+/, ''));
  await expect(phone.getByTestId('join-banner')).toBeVisible({ timeout: 30_000 });

  // The PC sees the claim, adds the phone to the test licence (so the dialog says it is on the
  // licence) and hands the revision to the relay.
  await expect(pc.getByTestId('add-device-added')).toBeVisible({ timeout: 60_000 });
  // The phone fetches the new revision, which lists it (the PC may take a moment to post it).
  await expect
    .poll(
      async () => {
        // Once the licence is in, the button is gone (the agreement screen shows).
        if (await phone.getByTestId('join-get-licence').isVisible()) {
          await phone.getByTestId('join-get-licence').click();
        }
        return phone.getByTestId('eula-agree').isVisible();
      },
      { timeout: 60_000, intervals: [1_000, 2_000] },
    )
    .toBe(true);
  await phone.getByTestId('eula-agree').check();
  await phone.getByTestId('eula-name').fill(OWNER.name);
  await phone.getByTestId('eula-accept').click();

  // It downloads the pharmacy and offers sign-in with the PC's owner (no first-run setup).
  await expect(phone.getByTestId(`login-user-${OWNER.name}`)).toBeVisible({ timeout: 120_000 });
  await signIn(phone);
  await phone.getByTestId('nav-products').click();
  await expect(phone.getByTestId('catalogue-list')).toContainText('Panadol', { timeout: 30_000 });

  // --- A product made on the phone reaches the PC, through the real Worker. ---
  await phone.getByTestId('quick-add-product-btn').click();
  await phone.getByTestId('qa-brand').fill('Sim Zinc Syrup');
  await phone.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await phone.getByTestId('qa-strength').fill('20');
  await phone.getByTestId('qa-price').fill('3000');
  await phone.getByTestId('qa-submit').click();
  await expect(phone.getByTestId('catalogue-list')).toContainText('Sim Zinc Syrup');
  await syncUntil(phone, async () =>
    /Synced/.test((await phone.getByTestId('sync-status-text').textContent()) ?? ''),
  );

  await pc.getByTestId('add-device-close').click();
  await syncUntil(pc, async () => {
    await pc.getByTestId('nav-products').click();
    return (
      (await pc.getByTestId('catalogue-list').textContent())?.includes('Sim Zinc Syrup') ?? false
    );
  });

  // Both devices are on the licence (the test licence lists them both now).
  await goTo(pc, 'nav-devices');
  await expect(pc.getByTestId('devices-view')).toContainText(/2 of \d+ seats/);

  // --- The newer phone asks to remove the older PC: only after 24 hours, and the PC can cancel. ---
  await goTo(phone, 'nav-devices');
  await phone.locator('[data-testid^="remove-device-dev"]').first().click();
  await expect(phone.getByTestId('remove-device-wait')).toBeVisible();
  await phone.getByTestId('remove-reason-lost').check();
  await phone.getByTestId('remove-device-next').click();
  await phone.getByTestId('remove-device-pin').fill(OWNER.pin);
  await phone.getByTestId('remove-device-confirm').click();
  await expect(phone.getByTestId('remove-device-done')).toContainText('unless it is cancelled', {
    timeout: 30_000,
  });
  await phone.getByTestId('remove-device-close').click();
  // The PC shows the banner on every screen; Cancel with the owner PIN.
  await expect
    .poll(
      async () => {
        if (await pc.getByTestId('removal-request-banner').isVisible()) return true;
        await pc.getByTestId('sync-now').click();
        return pc.getByTestId('removal-request-banner').isVisible();
      },
      { timeout: 60_000, intervals: [1_000, 2_000] },
    )
    .toBe(true);
  await pc.getByTestId('removal-request-cancel').click();
  await pc.getByTestId('cancel-removal-pin').fill(OWNER.pin);
  await pc.getByTestId('cancel-removal-confirm').click();
  await expect(pc.getByTestId('cancel-removal-done')).toBeVisible({ timeout: 30_000 });
  await pc.getByRole('button', { name: 'Close' }).last().click();
  await expect(pc.getByTestId('removal-request-banner')).toHaveCount(0);

  // --- The owner removes the phone from the PC (ADR-026): "sync first, then remove". ---
  // The phone makes a change while offline: it has not reached the cloud yet.
  await phoneCtx.setOffline(true);
  await phone.getByTestId('nav-products').click();
  await phone.getByTestId('quick-add-product-btn').click();
  await phone.getByTestId('qa-brand').fill('Sim Last Sale Syrup');
  await phone.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await phone.getByTestId('qa-strength').fill('10');
  await phone.getByTestId('qa-price').fill('2500');
  await phone.getByTestId('qa-submit').click();
  await expect(phone.getByTestId('catalogue-list')).toContainText('Sim Last Sale Syrup');

  // The owner removes it as broken (owner PIN): the PC asks it to send everything first.
  await pc.locator('[data-testid^="remove-device-dev"]').first().click();
  await pc.getByTestId('remove-reason-broken').check();
  await expect(pc.getByTestId('remove-effect')).toContainText('it sends its last sales first');
  await pc.getByTestId('remove-device-next').click();
  await pc.getByTestId('remove-device-pin').fill(OWNER.pin);
  await pc.getByTestId('remove-device-confirm').click();
  await expect(pc.getByTestId('remove-device-progress')).toContainText(
    'to send its last sales… (waiting up to 10 minutes)',
    { timeout: 30_000 },
  );

  // The phone comes back online: it sends the change, then removes itself.
  await phoneCtx.setOffline(false);
  await expect(pc.getByTestId('remove-device-done')).toContainText(
    'All its sales arrived. Removed.',
    { timeout: 90_000 },
  );
  await pc.getByTestId('remove-device-close').click();
  await expect(phone.getByTestId('device-removed-screen')).toContainText(
    'It sent all its sales first, so nothing was lost',
    { timeout: 30_000 },
  );
  // On a TEST build the PC re-signed the test licence without the phone, as the vendor would.
  await expect(pc.getByTestId('devices-view')).toContainText(/1 of \d+ seats/, {
    timeout: 30_000,
  });
  // The change the phone made offline reached the PC.
  await syncUntil(pc, async () => {
    await pc.getByTestId('nav-products').click();
    return (
      (await pc.getByTestId('catalogue-list').textContent())?.includes('Sim Last Sale Syrup') ??
      false
    );
  });

  // The PC keeps syncing.
  await syncUntil(pc, async () =>
    /Synced/.test((await pc.getByTestId('sync-status-text').textContent()) ?? ''),
  );

  await pcCtx.close();
  await phoneCtx.close();
});

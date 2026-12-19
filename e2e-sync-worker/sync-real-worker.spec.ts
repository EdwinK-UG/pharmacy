/**
 * A PC and a phone join and sync through the REAL relay Worker (run by the config under
 * `wrangler dev --local --env staging`), as on staging: TEST builds with the built-in test licence.
 * It proves the staging path end to end, including R1: the joining phone does not issue itself a
 * test licence; the PC adds it to the test licence once it claims the code and hands the revision
 * to the relay; the phone fetches it with "Get my licence". Then the owner removes the phone from the
 * PC as broken (ADR-026, "sync first, then remove"): the phone, back online, sends a change it made
 * offline and removes itself; it locks, and the PC re-signs the test licence without it. Then the
 * removed phone is set up as a new device: it wipes itself, scans a new code from the PC, joins
 * with a new key and syncs again, while its old key stays refused by the relay.
 * Made-up data only.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { goTo } from '../e2e/nav-helpers.js';
import { createDeviceProof } from '../packages/licensing/dist/index.js';
import { issueTestLicenceForDevice } from '../packages/licensing/dist/test-issuer.js';
import {
  createCloudTransport,
  memoryStateStore,
  SyncHttpError,
} from '../packages/sync/dist/index.js';

const RELAY = 'http://127.0.0.1:8788';

const OWNER = { name: 'Olivia Owner', pin: '123456', password: 'owner-pass-1' };

async function cheapHashes(context: BrowserContext): Promise<void> {
  await context.route('**/*', (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === '127.0.0.1' ? route.continue() : route.abort();
  });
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

/** PINs are kept on each till: on a till that joined, the owner's password sets the PIN here. */
async function setPinHereAndSignIn(page: Page): Promise<void> {
  await page.getByTestId(`login-user-${OWNER.name}`).click();
  await expect(page.getByTestId('login-here')).toBeVisible();
  await expect(page.getByTestId('login-pin')).toHaveCount(0);
  await page.getByTestId('login-here-password').fill(OWNER.password);
  await page.getByTestId('login-here-pin').fill(OWNER.pin);
  await page.getByTestId('login-here-pin2').fill(OWNER.pin);
  await page.getByTestId('login-here-submit').click();
  await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
}

/** Shows a new "add a device" code on the PC and returns its link (the old one was used). */
async function addDeviceLink(pc: Page): Promise<string> {
  await goTo(pc, 'nav-devices');
  await pc.getByTestId('add-device').click();
  await pc.getByText('Cannot scan? Show the link').click();
  await expect(pc.getByTestId('add-device-link')).toHaveValue(/&k=.+&p=/, { timeout: 60_000 });
  return pc.getByTestId('add-device-link').inputValue();
}

/** The phone opens the link (as the camera would) and joins: licence, agreement, sign-in. */
async function joinByLink(pc: Page, phone: Page, link: string): Promise<void> {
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
  await setPinHereAndSignIn(phone);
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
  const link = await addDeviceLink(pc);

  // --- The phone opens the link (a fresh TEST build: no test licence of its own). ---
  const phoneCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  await cheapHashes(phoneCtx);
  const phone = await phoneCtx.newPage();
  await joinByLink(pc, phone, link);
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

  // --- The removed phone is set up as a new device and joins again with the pharmacy's code. ---
  const old = await phone.evaluate(() => ({
    keys: JSON.parse(localStorage.getItem('dawa.device.key.v1') ?? 'null') as {
      secretKeyHex: string;
      publicKeyHex: string;
    } | null,
    deviceId: localStorage.getItem('dawa.deviceId'),
    sync: JSON.parse(localStorage.getItem('dawa.sync.v1') ?? 'null') as {
      key: string;
      licenceId: string;
    } | null,
  }));
  expect(old.keys && old.deviceId && old.sync).toBeTruthy();
  await phone.getByTestId('fresh-start-open').click();
  // Removed after sending everything: its sales are already on the PC.
  await expect(phone.getByTestId('fresh-start-confirm')).toContainText(
    'Its sales are already on the pharmacy',
  );
  await expect(phone.getByTestId('fresh-start-go')).toBeDisabled();
  await phone.getByTestId('fresh-start-input').fill('reset');
  await phone.getByTestId('fresh-start-go').click();
  // Wiped: it waits for the pharmacy's code, with nothing of the old device left.
  await expect(phone.getByTestId('await-join-screen')).toBeVisible({ timeout: 30_000 });
  const after = await phone.evaluate(() => Object.keys(localStorage).sort());
  expect(after).toEqual(['dawa.device.awaitJoin']);

  // The PC shows a new code; the phone scans it and joins as a new device (a new seat on the test
  // licence, added by the PC as the vendor would).
  const again = await addDeviceLink(pc);
  await joinByLink(pc, phone, again);
  const fresh = await phone.evaluate(() => ({
    pub: (
      JSON.parse(localStorage.getItem('dawa.device.key.v1') ?? '{}') as { publicKeyHex?: string }
    ).publicKeyHex,
    deviceId: localStorage.getItem('dawa.deviceId'),
  }));
  expect(fresh.pub).toBeTruthy();
  expect(fresh.pub).not.toBe(old.keys?.publicKeyHex);
  expect(fresh.deviceId).not.toBe(old.deviceId);
  await expect(phone.getByTestId('device-removed-screen')).toHaveCount(0);
  // It has the pharmacy's data, the change it sent before it was removed included.
  await phone.getByTestId('nav-products').click();
  await expect(phone.getByTestId('catalogue-list')).toContainText('Sim Last Sale Syrup', {
    timeout: 60_000,
  });
  // And it syncs: a change made on it now reaches the PC.
  await phone.getByTestId('quick-add-product-btn').click();
  await phone.getByTestId('qa-brand').fill('Sim New Device Drops');
  await phone.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await phone.getByTestId('qa-strength').fill('5');
  await phone.getByTestId('qa-price').fill('1500');
  await phone.getByTestId('qa-submit').click();
  await syncUntil(phone, async () =>
    /Synced/.test((await phone.getByTestId('sync-status-text').textContent()) ?? ''),
  );
  await pc.getByTestId('add-device-close').click();
  await syncUntil(pc, async () => {
    await pc.getByTestId('nav-products').click();
    return (
      (await pc.getByTestId('catalogue-list').textContent())?.includes('Sim New Device Drops') ??
      false
    );
  });
  await goTo(pc, 'nav-devices');
  await expect(pc.getByTestId('devices-view')).toContainText(/2 of \d+ seats/);
  // The PC lists the new phone as synced (its signed beacon holds the pharmacy's data), not as
  // still waiting for its first sync.
  await expect
    .poll(
      async () => {
        await pc.getByTestId('sync-now').click();
        return pc.getByTestId(`device-state-${fresh.deviceId ?? ''}`).textContent();
      },
      // The list reads the beacons at most once a minute.
      { timeout: 150_000, intervals: [5_000] },
    )
    .toContain('Last change');

  // The old key stays refused by the relay, even with a validly signed test licence that lists it
  // again (the test key is public): the owner's removal notice holds for that key for good.
  const keys = old.keys;
  const deviceId = old.deviceId;
  const sync = old.sync;
  if (!keys || !deviceId || !sync) throw new Error('the old device was not read');
  const relisted = issueTestLicenceForDevice(
    { deviceId, pubKey: keys.publicKeyHex, fingerprintHash: '0'.repeat(64) },
    Date.now(),
  );
  const transport = createCloudTransport({
    baseUrl: RELAY,
    state: memoryStateStore(),
    autoRetry: false,
  });
  await transport.init({
    syncKey: new Uint8Array(Buffer.from(sync.key, 'base64url')),
    licenceJson: JSON.stringify(relisted),
    licence: relisted,
    deviceId,
    signer: (purpose, bind) =>
      Promise.resolve(
        createDeviceProof({
          deviceId,
          secretKeyHex: keys.secretKeyHex,
          licenceId: relisted.licenceId,
          purpose,
          nowMs: Date.now(),
          bind,
        }),
      ),
  });
  const refused = await transport.heads().then(
    () => null,
    (e: unknown) => e,
  );
  expect(refused).toBeInstanceOf(SyncHttpError);
  expect((refused as SyncHttpError).code).toBe('device_removed');

  await pcCtx.close();
  await phoneCtx.close();
});

test('start over keeps the catalogue and lets a removed phone join the new ledger', async ({
  browser,
}) => {
  const pcCtx = await browser.newContext();
  const phoneCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  await cheapHashes(pcCtx);
  await cheapHashes(phoneCtx);
  await phoneCtx.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_KDF_COST__?: unknown }).__DAWA_TEST_KDF_COST__ = {
      m: 64,
      t: 1,
      p: 1,
    };
  });
  const pc = await pcCtx.newPage();
  const phone = await phoneCtx.newPage();
  await firstRun(pc);
  await pc.evaluate(async () => {
    const hooks = window as unknown as { __DAWA_TEST_SEED_POS__: () => Promise<void> };
    await hooks.__DAWA_TEST_SEED_POS__();
  });

  await joinByLink(pc, phone, await addDeviceLink(pc));
  await pc.getByTestId('add-device-close').click();
  const saleCount = (till: Page) =>
    till.evaluate(async () => {
      const hooks = window as unknown as {
        __DAWA_TEST_LEDGER_STATS__: () => Promise<{ sales: number }>;
      };
      return (await hooks.__DAWA_TEST_LEDGER_STATS__()).sales;
    });
  for (const [before, till] of [pc, phone].entries()) {
    await expect.poll(() => saleCount(till)).toBe(before);
    await goTo(till, 'nav-retail-pos');
    const shift = till.getByTestId('shift-zreport-btn');
    await expect(shift).toBeEnabled();
    if (!(await shift.textContent())?.includes('Shift Open')) {
      await shift.click();
      const shiftDialog = till.getByRole('dialog', { name: 'Shift & Z-Report' });
      await shiftDialog.getByRole('button', { name: 'Open Shift', exact: true }).click();
      await shiftDialog.getByRole('button', { name: 'Close', exact: true }).click();
    }
    await till.getByTestId('pos-search-input').fill('Panadol');
    await till
      .getByTestId('pos-search-results')
      .getByRole('listitem')
      .filter({ hasText: 'Panadol' })
      .first()
      .click();
    await till.getByTestId('exact-cash-btn').click();
    await expect.poll(() => saleCount(till)).toBe(before + 1);
    await syncUntil(till, async () =>
      /Synced/.test((await till.getByTestId('sync-status-text').textContent()) ?? ''),
    );
  }

  await goTo(pc, 'nav-backup');
  await pc.getByRole('button', { name: 'Start over…' }).click();
  const dialog = pc.getByTestId('start-over-dialog');
  await expect(dialog).toContainText('Anything they have not sent will be lost');
  await dialog.getByLabel('Skip the backup (test data)').check();
  const name = await dialog
    .locator('label')
    .filter({ hasText: 'Type the pharmacy name exactly:' })
    .locator('strong')
    .innerText();
  await dialog.getByLabel('Type the pharmacy name exactly:', { exact: false }).fill(name);
  await dialog.getByLabel('Owner PIN').fill(OWNER.pin);
  await dialog.getByRole('button', { name: 'Erase and start over' }).click();
  await expect(pc.getByTestId(`login-user-${OWNER.name}`)).toBeVisible({ timeout: 60_000 });
  // Starting over erases the PINs kept on this till: the owner sets theirs again.
  await setPinHereAndSignIn(pc);
  await expect(phone.getByTestId('device-removed-screen')).toContainText(
    'The owner started this pharmacy over',
    { timeout: 45_000 },
  );
  await phone.getByRole('button', { name: 'Back up this device to a file' }).click();
  const backup = phone.getByRole('dialog', { name: 'Back up this device' });
  await backup.getByLabel('Owner PIN').fill(OWNER.pin);
  await backup.getByRole('button', { name: 'Continue' }).click();
  await backup.getByTestId('bk-pass').fill('fixture reset backup passphrase');
  await backup.getByTestId('bk-pass2').fill('fixture reset backup passphrase');
  await backup.getByTestId('bk-create-keys').click();
  await backup.getByTestId('recovery-saved').check();
  await backup.getByTestId('recovery-continue').click();
  const [download] = await Promise.all([
    phone.waitForEvent('download'),
    backup.getByRole('button', { name: 'Save backup file' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.dawabak$/);
  await backup.getByRole('button', { name: 'Close', exact: true }).click();
  await phone.getByTestId('fresh-start-open').click();
  await phone.getByTestId('fresh-start-input').fill('RESET');
  await phone.getByTestId('fresh-start-go').click();
  await expect(phone.getByTestId('await-join-screen')).toBeVisible();
  await joinByLink(pc, phone, await addDeviceLink(pc));
  await goTo(phone, 'nav-products');
  await expect(phone.getByTestId('catalogue-list')).toContainText('Panadol');
  for (const till of [pc, phone]) {
    expect(await saleCount(till)).toBe(0);
  }
  await pcCtx.close();
  await phoneCtx.close();
});

test('the later device can leave only with owner approval and syncs its retirement record', async ({
  browser,
}) => {
  const pcCtx = await browser.newContext();
  const phoneCtx = await browser.newContext();
  await cheapHashes(pcCtx);
  await cheapHashes(phoneCtx);
  const pc = await pcCtx.newPage();
  const phone = await phoneCtx.newPage();
  await firstRun(pc);
  await joinByLink(pc, phone, await addDeviceLink(pc));
  await pc.getByTestId('add-device-close').click();

  // The owner signed in on the phone with a PIN: adding people asks for their password once, to sign
  // those changes.
  const seeding = phone.evaluate(async () => {
    const hooks = window as unknown as { __DAWA_TEST_SEED_USERS__: () => Promise<void> };
    await hooks.__DAWA_TEST_SEED_USERS__();
  });
  await phone.getByTestId('sign-password').fill(OWNER.password);
  await phone.getByTestId('sign-submit').click();
  await seeding;
  await expect(phone.getByTestId('sign-dialog')).toHaveCount(0);
  await phone.getByRole('button', { name: 'Switch user', exact: true }).click();
  await phone.getByTestId('login-user-Cara Cashier').click();
  await phone.getByTestId('login-pin').fill('4321');
  await phone.getByTestId('login-submit').click();
  await expect(phone.getByTestId('session-user')).toHaveText('Cara Cashier');
  if (await phone.getByTestId('nav-more').isVisible()) await phone.getByTestId('nav-more').click();
  await expect(phone.getByTestId('nav-backup')).toHaveCount(0);
  await expect(phone.getByRole('button', { name: /leave this pharmacy/i })).toHaveCount(0);
  if (await phone.getByRole('button', { name: 'Close', exact: true }).isVisible()) {
    await phone.getByRole('button', { name: 'Close', exact: true }).click();
  }

  await phone.getByRole('button', { name: 'Switch user', exact: true }).click();
  await signIn(phone);
  const deviceId = await phone.evaluate(() => localStorage.getItem('dawa.deviceId'));
  expect(deviceId).toBeTruthy();
  await goTo(phone, 'nav-backup');
  await expect(phone.getByRole('button', { name: 'Start over…', exact: true })).toHaveCount(0);
  await phone.getByRole('button', { name: 'Leave this pharmacy and erase this device…' }).click();
  const dialog = phone.getByTestId('retire-device-panel');
  await dialog.getByLabel('Type RESET to confirm').fill('RESET');
  const leave = dialog.getByRole('button', { name: 'Leave and erase' });
  await expect(leave).toBeDisabled();
  await dialog.getByPlaceholder('Owner PIN').fill('9876');
  await leave.click();
  await expect(dialog.getByTestId('retire-device-error')).toContainText('Wrong PIN');
  await dialog.getByPlaceholder('Owner PIN').fill(OWNER.pin);
  await leave.click();
  await expect(phone.getByTestId('await-join-screen')).toBeVisible({ timeout: 60_000 });
  await syncUntil(pc, async () => {
    await goTo(pc, 'nav-audit');
    // The list loads after the view opens, showing "Nothing matches." until then, so wait for its
    // rows. A failed wait here ends the poll at once, so it gets the same room as the sync above.
    await expect(pc.getByTestId('audit-row').first()).toBeVisible({ timeout: 30_000 });
    return (
      (await pc.getByTestId('audit-view').textContent())?.includes(
        `Retired this device (${deviceId})`,
      ) ?? false
    );
  });
  await pcCtx.close();
  await phoneCtx.close();
});

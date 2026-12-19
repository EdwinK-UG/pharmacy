import { goTo, hasNavItem } from './nav-helpers.js';
import { readFileSync } from 'node:fs';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { CASHIER, openApp, openShiftOnPos, OWNER, seedUsers, signIn } from './auth-helpers.js';
import { installMockDrive, newMockDrive } from './drive-mock.js';
import { issueForRequest } from './licence-helpers.js';

const PASS = 'correct horse battery staple';
const NEW_OWNER = { pin: '778899', password: 'brand-new-pass-9' } as const;
/** Cheap Argon2 for the browser tests only; the cost is stored in every backup header. */
const CHEAP_KDF = { m: 64, t: 1, p: 1 };

async function newPage(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.addInitScript((cost) => {
    (window as unknown as { __DAWA_TEST_KDF_COST__?: unknown }).__DAWA_TEST_KDF_COST__ = cost;
  }, CHEAP_KDF);
  return page;
}

async function seedPos(page: Page): Promise<void> {
  await page.evaluate(async () => {
    if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    if (!win.__DAWA_TEST_SEED_POS__) throw new Error('seed hook missing');
    await win.__DAWA_TEST_SEED_POS__();
  });
  const search = page.getByTestId('pos-search-input');
  await expect(async () => {
    await search.fill('pcm');
    await expect(page.getByTestId('pos-search-results').locator('li').first()).toBeVisible({
      timeout: 1_000,
    });
  }).toPass({ timeout: 15_000 });
  await search.fill('');
}

async function sellOnePanadol(page: Page): Promise<void> {
  await page.getByTestId('nav-retail-pos').click();
  await openShiftOnPos(page); // a sale needs an open shift on this till
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F9');
  await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
}

/** Sets the passphrase, reads the printed recovery key, and returns its 24 words. */
async function setUpKeys(page: Page): Promise<string[]> {
  await goTo(page, 'nav-backup');
  await expect(page.getByTestId('last-backup')).toContainText('No backup has been made yet');
  await page.getByTestId('bk-pass').fill(PASS);
  await page.getByTestId('bk-pass2').fill(PASS);
  await page.getByTestId('bk-create-keys').click();
  await expect(page.getByTestId('recovery-key-step')).toBeVisible();
  // the UI says, plainly, what losing both means
  await expect(page.getByTestId('loss-warning')).toContainText('cannot be restored');
  const rows = await page.getByTestId('recovery-words').locator('li').allTextContents();
  const words = rows.map((r) => r.replace(/^\s*\d+\.\s*/, '').trim());
  expect(words).toHaveLength(24);
  // the Continue button stays disabled until the person confirms they stored it
  await expect(page.getByTestId('recovery-continue')).toBeDisabled();
  await page.getByTestId('recovery-saved').check();
  await page.getByTestId('recovery-continue').click();
  await expect(page.getByTestId('backup-now')).toBeVisible();
  return words;
}

async function digestNow(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_DB_DIGEST__?: () => Promise<string> };
    if (!win.__DAWA_TEST_DB_DIGEST__) throw new Error('digest hook missing');
    return win.__DAWA_TEST_DB_DIGEST__();
  });
}

/** Opens the restore screen on a fresh install and returns to the wizard. */
async function openRestoreOnFreshInstall(page: Page): Promise<void> {
  await page.goto('/');
  // A fresh install first creates its ledger ("Opening the ledger…"): about 4 s of the default
  // 5 s on a dev machine, over 5 s with the page at half speed. openApp gives the same first start
  // 30 s (activateThroughScreen); a reload of an existing install takes about 0.5 s.
  await expect(page.getByTestId('activation-screen')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('restore-from-backup-open').click();
  await expect(page.getByTestId('restore-wizard')).toBeVisible();
}

test.describe('M12 backup & restore', () => {
  test('encrypted file backup, wipe, restore on a fresh install: identical hash, owner back in once', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(240_000);
    // ---- the pharmacy that is about to lose its PC -------------------------------------------
    const old = await newPage(browser);
    const licence = await openApp(old);
    await seedUsers(old);
    await seedPos(old);
    await sellOnePanadol(old);

    const words = await setUpKeys(old);
    await expect(old.getByTestId('last-backup')).toContainText('No backup has been made yet');

    const before = await digestNow(old);
    const [download] = await Promise.all([
      old.waitForEvent('download'),
      old.getByTestId('backup-now').click(),
    ]);
    const filePath = testInfo.outputPath('pharmacy.dawabak');
    await download.saveAs(filePath);
    await expect(old.getByTestId('backup-note')).toContainText('Saved dawa-backup-');
    // the backup recorded exactly the content the database had a moment ago
    await expect(old.getByTestId('backup-digest')).toHaveText(before);
    await expect(old.getByTestId('last-backup')).toContainText('Last backup:');
    await expect(old.getByTestId('backup-chip')).toContainText('Backup just now');

    // the file is encrypted: no readable data, no PIN or password hashes
    const bytes = readFileSync(filePath);
    const text = bytes.toString('latin1');
    expect(text.startsWith('DAWABAK1')).toBe(true);
    for (const secret of ['Panadol', 'Olivia', 'Cara', 'scrypt$', 'sale.completed']) {
      expect(text).not.toContain(secret);
    }
    await old.context().close(); // the PC is gone

    // ---- a brand-new install -------------------------------------------------------------------
    const fresh = await newPage(browser);
    await openRestoreOnFreshInstall(fresh);
    await fresh.getByTestId('restore-file-input').setInputFiles(filePath);

    // a wrong passphrase changes nothing and says so
    await fresh.getByTestId('restore-pass').fill('this is not the passphrase');
    await fresh.getByTestId('restore-run').click();
    await expect(fresh.getByTestId('restore-error')).toContainText('does not open this backup');
    await expect(fresh.getByTestId('restore-wizard')).toBeVisible();

    // the 24-word recovery key works when the passphrase is forgotten
    await fresh.getByTestId('restore-secret-recovery').check();
    await fresh.getByTestId('restore-words').fill(words.join(' '));
    await fresh.getByTestId('restore-run').click();
    await expect(fresh.getByTestId('restore-done')).toBeVisible({ timeout: 60_000 });
    // DB hash equality: the restored data hashes to what the backup said (and the source had)
    await expect(fresh.getByTestId('restore-digest')).toHaveText(before);
    // Interrupted restore: this PC's local copy of the backup keys is lost before the next start.
    // The proof below must not depend on it (the key wraps are recorded in the ledger).
    await fresh.evaluate(() => window.localStorage.removeItem('dawa.backup.keyset.v1'));
    await fresh.getByTestId('restore-continue').click();

    // ---- credentials: backups never carry them, so the key holder sets the owner's ---------------
    await expect(fresh.getByTestId('restore-credentials')).toBeVisible();
    await fresh.getByTestId('rc-pass').fill('wrong guess here');
    await fresh.getByTestId('rc-prove').click();
    await expect(fresh.getByTestId('rc-error')).toContainText('does not open this backup');
    await fresh.getByTestId('rc-pass').fill(PASS);
    await fresh.getByTestId('rc-prove').click();
    await fresh.getByTestId('rc-password').fill(NEW_OWNER.password);
    await fresh.getByTestId('rc-password2').fill(NEW_OWNER.password);
    await fresh.getByTestId('rc-pin').fill(NEW_OWNER.pin);
    await fresh.getByTestId('rc-pin2').fill(NEW_OWNER.pin);
    await fresh.getByTestId('rc-save').click();

    // signed in as the owner, on the licence recovery screen (the licence is bound to the old PC)
    await expect(fresh.getByTestId('recovery-screen')).toBeVisible();
    await expect(fresh.getByTestId('recovery-screen')).toContainText(OWNER.name);
    // The code is built asynchronously (it may carry the join proof, #88).
    await expect(fresh.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
      timeout: 30_000,
    });
    const request = await fresh.getByTestId('activation-request-code').inputValue();
    const reissued = issueForRequest(request, { licenceId: licence.licenceId });
    await fresh.getByTestId('licence-input').fill(JSON.stringify(reissued));
    await fresh.getByTestId('licence-install').click();

    // the owner is NOT asked to sign in a second time
    await expect(fresh.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
    await expect(fresh.getByTestId('login-pin')).toHaveCount(0);

    // the data is back: stock and the earlier sale's effect on it
    await fresh.getByTestId('nav-retail-pos').click();
    const search = fresh.getByTestId('pos-search-input');
    await expect(async () => {
      await search.fill('pcm');
      await expect(fresh.getByTestId('pos-search-results')).toContainText('Panadol', {
        timeout: 1_000,
      });
    }).toPass({ timeout: 20_000 });

    // the new password is real (it unlocks user management), and the cashier, whose PIN was never
    // in the backup, gets a new one from the owner
    await goTo(fresh, 'nav-users');
    await fresh.getByTestId('users-password').fill(NEW_OWNER.password);
    await fresh.getByTestId('users-unlock').click();
    const cara = fresh.getByTestId(`user-row-${CASHIER.name}`);
    await expect(cara).toBeVisible();
    await cara.getByRole('button', { name: 'Set PIN' }).click();
    await fresh.getByTestId('user-reset-value').fill('1122');
    await fresh.getByTestId('user-reset-save').click();
    await expect(fresh.getByTestId('users-ok')).toContainText('PIN set');

    // the owner signs in with the NEW pin; the old one (123456) is gone with the old PC
    await fresh.getByTestId('session-lock').click();
    await fresh.getByTestId(`login-user-${OWNER.name}`).click();
    await fresh.getByTestId('login-pin').fill(OWNER.pin);
    await fresh.getByTestId('login-submit').click();
    await expect(fresh.getByTestId('login-error')).toBeVisible();
    await signIn(fresh, OWNER.name, NEW_OWNER.pin);

    // the restore is in the audit trail, and the whole ledger still verifies
    await goTo(fresh, 'nav-audit');
    await expect(fresh.getByTestId('audit-view')).toContainText('Restored from a file backup');
    await fresh.getByTestId('audit-verify').click();
    await expect(fresh.getByTestId('audit-integrity')).toContainText('Intact');
    await expect(fresh.getByTestId('audit-integrity')).toContainText(
      'checked by their place in the chain',
    );
    await fresh.context().close();
  });

  test('a damaged backup file is refused and the fresh install is left untouched', async ({
    browser,
  }, testInfo) => {
    test.setTimeout(180_000);
    const old = await newPage(browser);
    await openApp(old);
    await setUpKeys(old);
    const [download] = await Promise.all([
      old.waitForEvent('download'),
      old.getByTestId('backup-now').click(),
    ]);
    const good = testInfo.outputPath('good.dawabak');
    await download.saveAs(good);
    await old.context().close();

    const bytes = readFileSync(good);
    const bad = Buffer.from(bytes);
    bad[bad.length - 40] = (bad[bad.length - 40] ?? 0) ^ 0xff;
    const badPath = testInfo.outputPath('bad.dawabak');
    (await import('node:fs')).writeFileSync(badPath, bad);

    const fresh = await newPage(browser);
    await openRestoreOnFreshInstall(fresh);
    await fresh.getByTestId('restore-file-input').setInputFiles(badPath);
    await fresh.getByTestId('restore-pass').fill(PASS);
    await fresh.getByTestId('restore-run').click();
    await expect(fresh.getByTestId('restore-error')).toContainText('damaged or has been changed');
    // still a clean install: reload shows the activation screen, not a restored pharmacy
    await fresh.reload();
    await expect(fresh.getByTestId('activation-screen')).toBeVisible();
    await fresh.context().close();
  });

  test('automatic Google Drive backup (mocked Drive): encrypted pieces upload, offline queues, a new PC restores', async ({
    browser,
  }) => {
    test.setTimeout(240_000);
    const drive = newMockDrive();
    const old = await newPage(browser);
    await installMockDrive(old.context(), drive);
    await openApp(old);
    const words = await setUpKeys(old);

    // connect: the owner approves in Google, then pastes the address the browser ended on
    await old.getByTestId('drive-connect-open').click();
    await old.getByTestId('drive-client-id').fill('test-client.apps.googleusercontent.com');
    await old.getByTestId('drive-connect-start').click();
    const authUrl = new URL((await old.getByTestId('drive-auth-url').inputValue()) ?? '');
    expect(authUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/drive.file');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authUrl.searchParams.get('state') ?? '';
    await old
      .getByTestId('drive-auth-paste')
      .fill(`http://127.0.0.1:1/dawa-oauth?state=${state}&code=TEST-AUTH-CODE&scope=drive.file`);
    await old.getByTestId('drive-connect-finish').click();
    await expect(old.getByTestId('drive-connected')).toBeVisible();
    await expect(old.getByTestId('drive-enabled')).toBeChecked();

    // the scheduler (or the button) uploads a snapshot; everything in Drive is sealed
    await old.getByTestId('drive-backup-now').click();
    await expect(old.getByTestId('last-backup-drive')).not.toContainText('never', {
      timeout: 60_000,
    });
    expect(drive.files.size).toBeGreaterThanOrEqual(2); // the folder and a snapshot
    const uploaded = [...drive.files.values()].filter((f) => f.data.length > 0);
    expect(uploaded.length).toBeGreaterThanOrEqual(1);
    for (const f of uploaded) {
      expect(f.data.toString('latin1').startsWith('DAWABAK1')).toBe(true);
      expect(f.data.toString('latin1')).not.toContain('scrypt$');
      expect(f.data.toString('latin1')).not.toContain('Olivia');
    }
    // only the drive.file scope was ever used (every Drive call carried the app's own token)
    expect(drive.tokenGrants).toContain('authorization_code');

    // offline: nothing breaks, the failure is shown and the work waits
    drive.offline = true;
    await old.getByTestId('drive-backup-now').click();
    await expect(old.getByTestId('backup-error')).toContainText('Could not reach Google Drive');
    drive.offline = false;
    await old.getByTestId('drive-backup-now').click();
    await expect(old.getByTestId('backup-error')).toHaveCount(0);
    const digestOnDrive = await digestNow(old);
    await old.context().close();

    // a new PC: restore from Google Drive with the 24-word recovery key
    const fresh = await newPage(browser);
    await installMockDrive(fresh.context(), drive);
    await fresh.goto('/');
    await fresh.getByTestId('restore-from-backup-open').click();
    await fresh.getByTestId('restore-source-drive').check();
    await fresh.getByTestId('drive-client-id').fill('test-client.apps.googleusercontent.com');
    await fresh.getByTestId('drive-connect-start').click();
    const url2 = new URL((await fresh.getByTestId('drive-auth-url').inputValue()) ?? '');
    await fresh
      .getByTestId('drive-auth-paste')
      .fill(
        `http://127.0.0.1:1/dawa-oauth?state=${url2.searchParams.get('state') ?? ''}&code=TEST-AUTH-CODE`,
      );
    await fresh.getByTestId('drive-connect-finish').click();
    await expect(fresh.getByTestId('restore-drive-connected')).toBeVisible();
    await fresh.getByTestId('restore-secret-recovery').check();
    await fresh.getByTestId('restore-words').fill(words.join(' '));
    await fresh.getByTestId('restore-run').click();
    await expect(fresh.getByTestId('restore-done')).toBeVisible({ timeout: 60_000 });
    await expect(fresh.getByTestId('restore-digest')).toHaveText(/^sha256:[0-9a-f]{64}$/);
    expect(digestOnDrive).toMatch(/^sha256:/);
    await fresh.getByTestId('restore-continue').click();
    await expect(fresh.getByTestId('restore-credentials')).toBeVisible();
    await fresh.context().close();
  });

  test('"backups are overdue" is raised in the alerts centre and clears after a backup', async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const page = await newPage(browser);
    // a PC clock that can be moved forward from the test (E2E only)
    await page.addInitScript(() => {
      const w = window as unknown as { __skew?: number };
      const real = Date.now.bind(Date);
      Date.now = () => real() + (w.__skew ?? 0);
    });
    await openApp(page);
    await setUpKeys(page);
    await expect(page.getByTestId('backup-chip')).toContainText('No backup yet');

    await page.evaluate(() => {
      (window as unknown as { __skew: number }).__skew = 4 * 24 * 3_600_000;
    });
    await page.getByTestId('nav-alerts').click();
    await page.getByTestId('alerts-check-now').click();
    const row = page.locator('[data-testid="alert-row"]', {
      hasText: 'No backup has been made yet',
    });
    await expect(row).toBeVisible();
    await expect(row).toContainText('Back up now');
    await expect(page.getByTestId('backup-chip')).toHaveClass(/bg-red-600/);

    await goTo(page, 'nav-backup');
    await expect(page.getByTestId('last-backup')).toContainText('No backup has been made yet');
    await Promise.all([page.waitForEvent('download'), page.getByTestId('backup-now').click()]);
    await expect(page.getByTestId('backup-note')).toBeVisible();
    await page.getByTestId('nav-alerts').click();
    await page.getByTestId('alerts-check-now').click();
    await expect(
      page.locator('[data-testid="alert-row"]', { hasText: 'No backup has been made yet' }),
    ).toHaveCount(0);
    await expect(page.getByTestId('backup-chip')).not.toHaveClass(/bg-red-600/);
  });

  test('only the owner sees Backups; other roles are not offered it', async ({ browser }) => {
    const page = await newPage(browser);
    await openApp(page);
    await seedUsers(page);
    await page.getByTestId('session-switch').click();
    await signIn(page, CASHIER.name, CASHIER.pin);
    expect(await hasNavItem(page, 'nav-backup')).toBe(false);
    await expect(page.getByTestId('backup-chip')).toHaveCount(0);
  });
});

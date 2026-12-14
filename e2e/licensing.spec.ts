import { goTo } from './nav-helpers.js';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { generateKeyPair, issueLicence } from '../packages/licensing/src/index.js';
import { CASHIER, openApp, OWNER, seedUsers, signInOwner, switchTo } from './auth-helpers.js';
import {
  PILOT_TENANT,
  installFromPanel,
  issueForRequest,
  reissueLicence,
} from './licence-helpers.js';

/** Seeds three OTC products with stock (E2E build hook) and waits for the search index. */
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

/** One Panadol, paid in exact cash with F9. */
async function sellOnePanadol(page: Page): Promise<void> {
  await page.getByTestId('nav-retail-pos').click();
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await page.keyboard.press('F9');
}

/** Sign-in on the licence recovery screen, which has no main-app header to wait for. */
async function pickAndEnterPin(page: Page, name: string, pin: string): Promise<void> {
  await page.getByTestId(`login-user-${name}`).click();
  await page.getByTestId('login-pin').fill(pin);
  await page.getByTestId('login-submit').click();
}

async function downloadExport(page: Page) {
  await goTo(page, 'nav-licence');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-data').click(),
  ]);
  const text = readFileSync((await download.path()) ?? '', 'utf8');
  // A PIN has few digits: credential hashes must never leave the device in an export.
  expect(text).not.toContain('scrypt$');
  return JSON.parse(text) as {
    meta: { licence: { licenceId: string; verified: boolean }; watermark: { tag: string } };
    ops: { type: string }[];
    tables: { sales: unknown[] };
  };
}

test.describe('M11 licensing, activation and branding', () => {
  test('the activation screen is friendly, sends the request to the website, and keeps Copy code', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      (window as unknown as { __opened: string[] }).__opened = [];
      window.open = (url) => {
        (window as unknown as { __opened: string[] }).__opened.push(String(url));
        return null;
      };
    });
    await page.goto('/');
    const screen = page.getByTestId('activation-screen');
    // A fresh install first creates its ledger (about 4 s here, more on a slower CI runner): the
    // same 30 s first start that openApp allows.
    await expect(screen).toBeVisible({ timeout: 30_000 });
    await expect(
      screen.getByRole('heading', { name: 'This computer is not activated yet' }),
    ).toBeVisible();
    // "Unlicensed copy" is for printed documents only, never a title on this screen.
    await expect(screen).not.toContainText('Unlicensed');
    await expect(screen.getByTestId('brand-wordmark')).toBeVisible();
    await expect(screen.getByTestId('copy-activation-code')).toHaveText('Copy code');

    // The code is built asynchronously (it may carry the join proof, #88).
    await expect(page.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
      timeout: 30_000,
    });
    const code = await page.getByTestId('activation-request-code').inputValue();
    await screen.getByTestId('send-activation-request').click();
    const opened = await page.evaluate(
      () => (window as unknown as { __opened: string[] }).__opened,
    );
    expect(opened).toEqual([`https://dawatill.app/activate/#code=${code}`]);
  });

  test('a new copy cannot be used until it is activated; identity comes only from the signed licence', async ({
    page,
  }) => {
    await page.goto('/');
    // Fresh install: the ledger is created first (see the test above).
    await expect(page.getByTestId('activation-screen')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('licence-state-message')).toContainText(
      'No licence is installed',
    );
    // Export is offered even before a licence exists.
    await expect(page.getByTestId('export-data')).toBeVisible();
    // The offline activation code is a signed request, not a bare id.
    // The code is built asynchronously (it may carry the join proof, #88).
    await expect(page.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
      timeout: 30_000,
    });
    expect(await page.getByTestId('activation-request-code').inputValue()).toMatch(/^DAWA-REQ-/);

    // Junk and a licence from another vendor key are refused.
    await page.getByTestId('licence-input').fill('hello');
    await page.getByTestId('licence-install').click();
    await expect(page.getByTestId('licence-error')).toBeVisible();
    const stranger = issueLicence(
      {
        type: 'perpetual',
        tenant: { ...PILOT_TENANT },
        licenceProfile: 'wholesale_and_retail',
        seats: 3,
        nowMs: Date.now(),
      },
      generateKeyPair().secretKeyHex,
    );
    await page.getByTestId('licence-input').fill(JSON.stringify(stranger));
    await page.getByTestId('licence-install').click();
    await expect(page.getByTestId('licence-error')).toContainText(
      'not signed by a key this app trusts',
    );
    await expect(page.getByTestId('activation-screen')).toBeVisible();
  });

  test('walks activation, the draft licence agreement, then first run; the pharmacy name is the licensed one', async ({
    page,
  }) => {
    const licence = await openApp(page, '/', {
      tenant: {
        legalName: 'ACME HEALTH LIMITED',
        tradingName: 'Acme Health',
        premisesLicenceNo: 'NDA/PRE/ACME/0001',
        address: 'Plot 9, Jinja Road, Kampala',
        tin: null,
      },
    });
    await expect(page.getByRole('heading', { name: 'Acme Health' })).toBeVisible();
    await expect(page.locator('header')).toContainText('ACME HEALTH LIMITED');
    await expect(page.locator('header')).toContainText('NDA/PRE/ACME/0001');
    await expect(page.locator('header')).not.toContainText('Sample Ridge');

    await goTo(page, 'nav-licence');
    await expect(page.getByTestId('licence-legal-name')).toHaveText('ACME HEALTH LIMITED');
    await expect(page.getByTestId('licence-id')).toHaveText(licence.licenceId);
    await expect(page.getByTestId('licence-panel')).toContainText('Not provided'); // TIN optional
    await expect(page.getByTestId('licence-panel')).toContainText('Accepted');
    await expect(page.getByTestId('attribution')).toHaveText('Powered by DawaTill · dawatill.app');

    // The agreement click-through is a ledger op, and the draft marker is on screen at first run.
    const exp = await downloadExport(page);
    expect(exp.ops.map((o) => o.type)).toEqual(
      expect.arrayContaining(['licence.installed', 'eula.accepted']),
    );
  });

  test('"Powered by DawaTill" shows by default and only a vendor-issued licence hides it (Q14)', async ({
    page,
  }) => {
    await openApp(page, '/', { showAttribution: false });
    await expect(page.getByTestId('session-user')).toBeVisible();
    await expect(page.getByTestId('attribution')).toHaveCount(0);
    // The sign-in (lock) screen follows the same licence term.
    await page.getByTestId('session-lock').click();
    await expect(page.getByTestId('lock-screen')).toBeVisible();
    await expect(page.getByTestId('lock-screen').getByTestId('powered-by')).toHaveCount(0);
  });

  test('the draft agreement text is marked for legal review', async ({ page }) => {
    await page.goto('/');
    // The code is built asynchronously (it may carry the join proof, #88).
    await expect(page.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
      timeout: 30_000,
    });
    const requestCode = await page.getByTestId('activation-request-code').inputValue();
    await page.getByTestId('licence-input').fill(JSON.stringify(issueForRequest(requestCode)));
    await page.getByTestId('licence-install').click();
    await expect(page.getByTestId('eula-text')).toContainText('[DRAFT — LEGAL REVIEW REQUIRED]');
    // Cannot continue without ticking the box and giving a name.
    await expect(page.getByTestId('eula-accept')).toBeDisabled();
  });

  test('a perpetual licence whose maintenance has ended still sells (only updates stop)', async ({
    page,
  }) => {
    await openApp(page, '/', { type: 'perpetual', maintenanceUntil: '2020-01-01' });
    await expect(page.getByTestId('licence-banner-maintenance_lapsed')).toContainText(
      'Selling is not affected',
    );
    await seedPos(page);
    await sellOnePanadol(page);
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  });

  test('an activated till installs the vendor CLI details update and can still sell', async ({
    page,
  }, testInfo) => {
    const licence = await openApp(page, '/', {
      tenant: {
        legalName: 'EXAMPLE PHARMACY LIMITED',
        tradingName: 'Example Pharmacy',
        premisesLicenceNo: 'TEST/PRE/0001',
        address: '1 Example Road',
        tin: null,
      },
    });
    const original = testInfo.outputPath('original.licence.json');
    const updated = testInfo.outputPath('updated.licence.json');
    mkdirSync(testInfo.outputDir, { recursive: true });
    writeFileSync(original, JSON.stringify(licence));
    execFileSync(process.execPath, [
      fileURLToPath(new URL('../packages/licensing/dist/cli.js', import.meta.url)),
      'update-details',
      '--key',
      fileURLToPath(new URL('./.keys/secret.hex', import.meta.url)),
      '--licence',
      original,
      '--premises-licence-no',
      'TEST/PRE/0002',
      '--address',
      '2 Example Road',
      '--tin',
      '0000000000',
      '--out',
      updated,
    ]);

    await goTo(page, 'nav-licence');
    await page.getByTestId('licence-input').fill(readFileSync(updated, 'utf8'));
    await page.getByTestId('licence-install').click();
    const panel = page.getByTestId('licence-panel');
    await expect(panel.getByText('TEST/PRE/0002', { exact: true })).toBeVisible();
    await expect(panel.getByText('2 Example Road', { exact: true })).toBeVisible();
    await expect(panel.getByText('0000000000', { exact: true })).toBeVisible();
    await expect(panel.getByTestId('licence-id')).toHaveText(licence.licenceId);
    await expect(panel).toContainText('Accepted');

    await page.getByTestId('nav-retail-pos').click();
    await seedPos(page);
    await sellOnePanadol(page);
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  });

  test('a tampered licence blocks sales, while data export still works', async ({ page }) => {
    const licence = await openApp(page);
    await seedPos(page);
    await sellOnePanadol(page);
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');

    // Someone edits the stored licence (the pharmacy identity) in the database.
    await page.evaluate(async () => {
      const win = window as unknown as { __DAWA_TEST_TAMPER_LICENCE__?: () => Promise<void> };
      if (!win.__DAWA_TEST_TAMPER_LICENCE__) throw new Error('tamper hook missing');
      await win.__DAWA_TEST_TAMPER_LICENCE__();
    });
    await expect(page.getByTestId('licence-banner-invalid')).toContainText('has been changed');
    // No verified licence: no pharmacy identity is shown or printed.
    await expect(page.getByRole('heading', { name: 'Unlicensed copy' })).toBeVisible();
    await expect(page.locator('header')).not.toContainText('RESOLD COPY');

    await page.getByTestId('nav-retail-pos').click();
    const search = page.getByTestId('pos-search-input');
    await search.focus();
    await search.fill('pcm');
    await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-safety-alert')).toContainText('Selling is blocked');
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500'); // nothing was sold

    // Export still works and names the licence it came from, flagged as unverified.
    const exp = await downloadExport(page);
    expect(exp.meta.licence).toEqual({ licenceId: licence.licenceId, verified: false });
    expect(exp.meta.watermark.tag).toMatch(/^wm_[0-9a-f]{16}$/);
    expect(exp.tables.sales).toHaveLength(1);

    // Installing the real licence file again fixes it.
    await installFromPanel(page, licence);
    await expect(page.getByTestId('licence-legal-name')).toHaveText(PILOT_TENANT.legalName);
    await page.getByTestId('nav-retail-pos').click();
    // The cart that was blocked is still there (the draft survives the tab switch).
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  });

  test('a subscription goes read-only after its 30-day grace; export works and renewing restores selling', async ({
    page,
  }) => {
    const licence = await openApp(page, '/', { type: 'subscription', validUntil: '2099-12-31' });
    await seedPos(page);
    await sellOnePanadol(page);
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');

    // The vendor re-issues it, lapsed far beyond the grace period.
    const lapsed = reissueLicence(licence, { validUntil: '2020-01-01' });
    await installFromPanel(page, lapsed);
    await expect(page.getByTestId('licence-banner-read_only')).toContainText('read-only');
    await expect(page.getByTestId('licence-status-message')).toHaveAttribute(
      'data-state',
      'read_only',
    );

    await page.getByTestId('nav-retail-pos').click();
    const search = page.getByTestId('pos-search-input');
    await search.focus();
    await search.fill('pcm');
    await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
    await page.keyboard.press('Enter');
    // F9 only once the line is in the cart (otherwise it can land on an empty cart).
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
    // Right after opening the till its shift may still be loading ("try again in a moment"):
    // press F9 again until the read-only refusal shows (no sale can go through either way).
    await expect(async () => {
      await page.keyboard.press('F9');
      await expect(page.getByTestId('pos-safety-alert')).toContainText('read-only', {
        timeout: 1_000,
      });
    }).toPass({ timeout: 15_000 });

    const exp = await downloadExport(page);
    expect(exp.tables.sales).toHaveLength(1);

    const renewed = reissueLicence(lapsed, { validUntil: '2099-12-31' });
    await installFromPanel(page, renewed);
    await expect(page.getByTestId('licence-banner')).toHaveCount(0);
    await page.getByTestId('nav-retail-pos').click();
    // The cart that was blocked is still there (the draft survives the tab switch).
    await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  });
  test('a pharmacy with users recovers a lost licence by signing in as the owner (cashier cannot), then sells again', async ({
    page,
  }) => {
    const licence = await openApp(page);
    await seedPos(page);
    await seedUsers(page);
    await sellOnePanadol(page);
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');

    // The licence row disappears (profile reset, restore, tampering).
    await page.evaluate(async () => {
      const win = window as unknown as { __DAWA_TEST_DELETE_LICENCE__?: () => Promise<void> };
      if (!win.__DAWA_TEST_DELETE_LICENCE__) throw new Error('delete hook missing');
      await win.__DAWA_TEST_DELETE_LICENCE__();
    });

    // Not the open first-run activation screen: after a reload, people sign in first.
    await page.reload();
    await expect(page.getByTestId('activation-screen')).toHaveCount(0);
    await pickAndEnterPin(page, CASHIER.name, CASHIER.pin);
    await expect(page.getByTestId('recovery-screen')).toBeVisible();
    await expect(page.getByTestId('recovery-owner-only')).toBeVisible();
    await expect(page.getByTestId('licence-input')).toHaveCount(0);
    await expect(page.getByTestId('export-data')).toHaveCount(0);

    await page.getByTestId('recovery-switch-user').click();
    await pickAndEnterPin(page, OWNER.name, OWNER.pin);
    await expect(page.getByTestId('licence-state-message')).toContainText(
      'No licence is installed',
    );
    // A PIN alone does not open the licence or the export: the owner types the password too.
    await expect(page.getByTestId('licence-input')).toHaveCount(0);
    await expect(page.getByTestId('export-data')).toHaveCount(0);
    await page.getByTestId('owner-confirm-password').fill(OWNER.password);
    await page.getByTestId('owner-confirm-submit').click();
    await expect(page.getByTestId('export-data')).toBeVisible();
    await page.getByTestId('licence-input').fill(JSON.stringify(licence));
    await page.getByTestId('licence-install').click();

    // Licence is back: the owner is still signed in (M11 NIT: no second sign-in), and selling works.
    await expect(page.getByTestId('session-user')).toHaveText(OWNER.name, { timeout: 30_000 });
    await expect(page.getByTestId(`login-user-${OWNER.name}`)).toHaveCount(0);
    await page.getByTestId('nav-retail-pos').click();
    await sellOnePanadol(page);
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed');
  });

  test('only the owner can export: a cashier is offered no export, the owner downloads a file without credentials', async ({
    page,
  }) => {
    await openApp(page);
    await seedUsers(page);
    await switchTo(page, CASHIER.name, CASHIER.pin);
    await goTo(page, 'nav-licence');
    await expect(page.getByTestId('licence-panel')).toBeVisible();
    await expect(page.getByTestId('export-data')).toHaveCount(0);
    await expect(page.getByTestId('licence-input')).toHaveCount(0);

    await page.getByTestId('session-switch').click();
    await signInOwner(page);
    const exp = await downloadExport(page); // asserts no credential hashes in the file
    expect(exp.ops.some((o) => o.type === 'user.created')).toBe(true);
  });
});

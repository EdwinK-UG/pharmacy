/**
 * Cloud sync (ADR-025 §6): a phone joins the pharmacy from the PC's "Add a device" code, gets its
 * licence from the cloud, downloads the pharmacy, and the two devices then keep each other in step.
 *
 * The cloud relay is played by the transport's in-memory stand-in (same wire contract, no
 * authentication; the real Worker has its own tests), behind Playwright's request routing. The ops
 * travel end-to-end encrypted exactly as in production. Made-up data only.
 */
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { pairingMac } from '../packages/sync/src/cloud/protocol.js';
import { FakeSyncServer } from '../packages/sync/src/cloud/testkit.js';
import { parseActivationRequestCode, type Licence } from '../packages/licensing/src/index.js';
import {
  CASHIER,
  OWNER,
  openApp,
  openShiftOnPos,
  seedUsers,
  setPinHereAndSignIn,
  signInOwner,
} from './auth-helpers.js';
import { addDeviceToLicence } from './licence-helpers.js';
import { attachLanShell, lanBridgeBuilt } from './lan-hub-helpers.js';
import { goTo, hasNavItem } from './nav-helpers.js';
import { scanLikeAScanner } from './scanner-helpers.js';

const READER = 'https://reader.dawatill.app';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
};
const FEATURES = ['pos', 'receiving', 'wholesale', 'alerts', 'cloud-sync'];

/** The relay, plus the licence endpoint: the newest revision, to a device it lists. */
/**
 * Which device (id and key) claimed each pairing token (by its hash), how many others tried it, and
 * whether it was used, as the cloud keeps them (#88).
 */
const claims = new Map<
  string,
  { device: string; pubKey: string; refused: number; used: boolean }
>();

async function routeRelay(
  context: BrowserContext,
  server: FakeSyncServer,
  newest: { licence: Licence | null },
  /** While `down` is true this device cannot reach the cloud (no data bundle). */
  link: { down: boolean; noPairing?: boolean } = { down: false },
): Promise<void> {
  await context.route(`${READER}/**`, async (route) => {
    const req = route.request();
    if (link.down) return route.abort('internetdisconnected');
    if (link.noPairing && req.url().includes('/sync/pairing')) {
      return route.abort('internetdisconnected');
    }
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    if (url.pathname.endsWith('/sync/pairing/status')) {
      const { hash } = JSON.parse(req.postData() ?? '{}') as { hash?: string };
      const c = hash ? claims.get(hash) : undefined;
      const live = hash !== undefined && server.pairings.has(hash);
      return route.fulfill({
        status: 200,
        headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify(
          c
            ? { state: c.used ? 'used' : 'claimed', device: c.device, refused: c.refused }
            : { state: live ? 'waiting' : 'expired', refused: 0 },
        ),
      });
    }
    if (url.pathname.endsWith('/sync/licence')) {
      const body = JSON.parse(req.postData() ?? '{}') as {
        licenceId?: string;
        deviceId?: string;
        nonce?: string;
        mac?: string;
        pubKey?: string;
        current?: string;
      };
      const l = newest.licence;
      // As the cloud (ADR-026, #88): a proof made with a pairing token a paired device registered,
      // or a till's own older copy that lists it.
      let allowed = false;
      let usedBy: string | null = null;
      let matched: string | null = null;
      if (typeof body.mac === 'string') {
        for (const hash of server.pairings) {
          const mac = await pairingMac(
            hash,
            body.licenceId ?? '',
            body.deviceId ?? '',
            body.nonce ?? '',
          );
          if (mac !== body.mac) continue;
          matched = hash;
          // Claimed by the first device (id and key) that signs for it; another one is told it is
          // used, and counted for the PC's warning. (The real relay checks the signature first.)
          const claim = claims.get(hash);
          if (!body.pubKey) usedBy = 'no key';
          else if (
            claim &&
            (claim.device !== body.deviceId || claim.pubKey !== body.pubKey || claim.used)
          ) {
            usedBy = claim.device;
            claim.refused += 1;
          } else {
            if (!claim) {
              claims.set(hash, {
                device: body.deviceId ?? '',
                pubKey: body.pubKey,
                refused: 0,
                used: false,
              });
            }
            allowed = true;
          }
        }
      } else if (typeof body.current === 'string') {
        const held = JSON.parse(body.current) as Licence;
        allowed = held.devices.some((d) => d.deviceId === body.deviceId);
      }
      if (usedBy) {
        return route.fulfill({
          status: 409,
          headers: { ...CORS, 'content-type': 'application/json' },
          body: JSON.stringify({ error: { code: 'pairing_used', message: 'Used' } }),
        });
      }
      const listed =
        allowed &&
        l?.devices.some(
          (d) => d.deviceId === body.deviceId && (!body.pubKey || d.pubKey === body.pubKey),
        );
      // Used up once the device has its licence.
      if (listed && matched) {
        const c = claims.get(matched);
        if (c) c.used = true;
      }
      return route.fulfill({
        status: listed ? 200 : 404,
        headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify(
          listed ? { licence: JSON.stringify(l) } : { error: { code: 'not_found' } },
        ),
      });
    }
    if (!url.pathname.startsWith('/v1/sync/')) return route.abort();
    const headers = new Headers();
    for (const [k, v] of Object.entries(await req.allHeaders())) headers.set(k, v);
    const buf = req.postDataBuffer();
    try {
      const res = await server.fetch(
        new Request(req.url(), {
          method: req.method(),
          headers,
          ...(buf && req.method() !== 'GET' ? { body: new Uint8Array(buf) } : {}),
        }),
      );
      return route.fulfill({
        status: res.status,
        headers: { ...CORS, 'content-type': res.headers.get('content-type') ?? 'application/json' },
        body: Buffer.from(await res.arrayBuffer()),
      });
    } catch {
      return route.abort();
    }
  });
  // No socket in this stand-in: the client falls back to polling.
  await context.routeWebSocket(/reader\.dawatill\.app/, (ws) => ws.close());
}

/** `SYNC_SHOTS=1` saves screenshots for the PR (docs/screenshots/sy3b). */
async function shot(page: Page, name: string): Promise<void> {
  if (!process.env['SYNC_SHOTS']) return;
  await page.screenshot({ path: `docs/screenshots/sy3b/${name}.png` });
}

async function syncNow(page: Page): Promise<void> {
  await goTo(page, 'nav-devices');
  await page.getByTestId('sync-now').click();
  await expect(page.getByTestId('sync-status-text')).toContainText('Synced', { timeout: 30_000 });
}

test('a phone joins from the PC code, downloads the pharmacy, and changes flow both ways', async ({
  browser,
}) => {
  test.setTimeout(240_000);
  const server = new FakeSyncServer();
  const newest: { licence: Licence | null } = { licence: null };

  // --- The PC: an activated pharmacy with stock and the cloud-sync feature. ---
  const pcCtx = await browser.newContext();
  await routeRelay(pcCtx, server, newest);
  const pc = await pcCtx.newPage();
  newest.licence = await openApp(pc, '/', { features: FEATURES });
  await seedUsers(pc);
  await pc.evaluate(async () => {
    const win = window as unknown as { __DAWA_TEST_SEED_POS__?: () => Promise<void> };
    await win.__DAWA_TEST_SEED_POS__?.();
  });

  await goTo(pc, 'nav-devices');
  await pc.getByTestId('add-device').click();
  await expect(pc.getByTestId('add-device-qr').locator('svg')).toBeVisible({ timeout: 30_000 });
  await shot(pc, '1-pc-add-device');
  await pc.getByText('Cannot scan? Show the link').click();
  await expect(pc.getByTestId('add-device-link')).toHaveValue(/&k=.+&p=/, { timeout: 30_000 });
  const link = await pc.getByTestId('add-device-link').inputValue();
  // Only the bare flag is in the query: licence, names, key and token are in the fragment.
  expect(link).toMatch(/\?join#l=[^&]+&f=[^&]+&n=[^&]+&k=[A-Za-z0-9_-]{43}&p=[A-Za-z0-9_-]{32}$/);
  // Making the key starts sync on the PC: everything it has goes up.
  await expect.poll(() => server.batches.length, { timeout: 30_000 }).toBeGreaterThan(0);

  // --- The phone opens the link. ---
  const phoneCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  await routeRelay(phoneCtx, server, newest);
  const phone = await phoneCtx.newPage();
  await phone.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: { N: 1024, r: 8, p: 1 },
      password: { N: 1024, r: 8, p: 1 },
    };
  });
  await phone.goto(link.replace(/^https:\/\/[^/]+/, ''));
  await expect(phone.getByTestId('join-banner')).toContainText('Titanium Family Medicare');
  await shot(phone, '2-phone-join');
  // The key left the address bar at once.
  expect(phone.url()).not.toContain('k=');

  // Not added yet: the cloud has nothing for it.
  await phone.getByTestId('join-get-licence').click();
  await expect(phone.getByTestId('join-get-licence-note')).toContainText('Not ready yet');

  // Opening the code claimed it for this phone: someone with a photo of it is told it is used.
  const otherCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  await routeRelay(otherCtx, server, newest);
  const other = await otherCtx.newPage();
  await other.goto(link.replace(/^https:\/\/[^/]+/, ''));
  await expect(other.getByTestId('join-get-licence-note')).toContainText(
    'already used by another device',
    { timeout: 30_000 },
  );
  await otherCtx.close();
  // The PC, still showing the code, hides it once the phone has claimed it, names the phone, and
  // warns that another device tried it.
  await expect(pc.getByTestId('add-device-claimed')).toContainText('Scanned by device', {
    timeout: 30_000,
  });
  await expect(pc.getByTestId('add-device-qr')).toHaveCount(0);
  await expect(pc.getByTestId('add-device-code-tried')).toContainText('someone may have');
  await shot(pc, '1b-pc-code-claimed-and-tried');
  await pc.getByTestId('add-device-close').click();
  // The warning stays on Devices & sync after the code is closed, until the owner dismisses it.
  await expect(pc.getByTestId('sync-contested-code')).toContainText('another device tried');
  await expect(pc.getByTestId('sync-status-text')).toContainText('Synced', { timeout: 30_000 });

  // The vendor adds the phone (its request code) to the licence: the next revision. The request
  // proves the phone scanned the code (the vendor's tool checks that with the relay, #88).
  await expect(phone.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
    timeout: 30_000,
  });
  const request = await phone.getByTestId('activation-request-code').inputValue();
  expect(parseActivationRequestCode(request).join).toMatch(/^[0-9a-f]{64}$/);
  if (!newest.licence) throw new Error('no licence');
  newest.licence = addDeviceToLicence(newest.licence, request);
  await phone.getByTestId('join-get-licence').click();
  await phone.getByTestId('eula-agree').check();
  await phone.getByTestId('eula-name').fill(OWNER.name);
  await phone.getByTestId('eula-accept').click();

  // It downloads the pharmacy, then offers sign-in with the PC's users (no first-run setup).
  await expect(phone.getByTestId(`login-user-${OWNER.name}`)).toBeVisible({ timeout: 60_000 });
  await shot(phone, '3-phone-sign-in-after-download');
  await setPinHereAndSignIn(phone, OWNER.name, OWNER.pin);
  await phone.getByTestId('nav-products').click();
  await expect(phone.getByTestId('catalogue-list')).toContainText('Panadol');

  // --- A product made on the phone reaches the PC (which installs the newer licence by itself). ---
  await phone.getByTestId('quick-add-product-btn').click();
  await phone.getByTestId('qa-brand').fill('Sim Zinc Syrup');
  await phone.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await phone.getByTestId('qa-strength').fill('20');
  await phone.getByTestId('qa-price').fill('3000');
  await phone.getByTestId('qa-submit').click();
  await expect(phone.getByTestId('catalogue-list')).toContainText('Sim Zinc Syrup');
  await syncNow(phone);

  // The PC's first round meets a phone its licence does not list yet: it fetches the newer
  // revision (which lists both), installs it and syncs again.
  await goTo(pc, 'nav-devices');
  await expect
    .poll(
      async () => {
        await pc.getByTestId('sync-now').click();
        const text = pc.getByTestId('sync-status-text');
        await expect(text).not.toHaveText('Syncing…', { timeout: 30_000 });
        return text.textContent();
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toContain('Synced');
  await pc.getByTestId('nav-products').click();
  await expect(pc.getByTestId('catalogue-list')).toContainText('Sim Zinc Syrup', {
    timeout: 30_000,
  });

  // Both devices list each other.
  await goTo(pc, 'nav-devices');
  await expect(pc.getByTestId('devices-view')).toContainText('2 of 3 seats');
  await shot(pc, '4-pc-devices-synced');

  // An already signed-in member of staff gains access as soon as the new permissions sync.
  await phone.getByTestId('session-switch').click();
  await setPinHereAndSignIn(phone, CASHIER.name, CASHIER.pin);
  expect(await hasNavItem(phone, 'nav-dashboard')).toBe(false);
  await goTo(pc, 'nav-users');
  await pc.getByTestId('users-password').fill(OWNER.password);
  await pc.getByTestId('users-unlock').click();
  await pc.getByTestId('role-pick').selectOption('cashier');
  await expect(pc.getByTestId('perm-reports.view')).toHaveValue('deny');
  await pc.getByTestId('perm-reports.view').selectOption('allow');
  await pc.getByTestId('perm-audit.view').selectOption('allow');
  await pc.getByTestId('perm-backup.manage').selectOption('allow');
  await pc.getByTestId('role-save').click();
  await expect(pc.getByTestId('users-ok')).toHaveText('Role saved.');
  await syncNow(pc);
  await syncNow(phone);

  await goTo(phone, 'nav-dashboard');
  await expect(phone.getByTestId('session-user')).toHaveText(CASHIER.name);
  const dashboard = phone.getByTestId('dashboard-view');
  await expect(dashboard.getByRole('region', { name: 'Last backup' })).toBeVisible();
  await dashboard.getByRole('button', { name: 'Audit log' }).click();
  await expect(phone.getByTestId('audit-view')).toBeVisible();
  await goTo(phone, 'nav-dashboard');
  await dashboard.getByRole('button', { name: 'Backups' }).click();
  await expect(phone.getByTestId('backup-view')).toBeVisible();

  // Leave Backups open on the phone while the owner changes its access on the PC.
  await goTo(pc, 'nav-users');
  await pc.getByTestId('users-password').fill(OWNER.password);
  await pc.getByTestId('users-unlock').click();
  await pc.getByTestId('role-pick').selectOption('cashier');
  await expect(pc.getByTestId('perm-backup.manage')).toHaveValue('allow');
  await pc.getByTestId('perm-backup.manage').selectOption('deny');
  await pc.getByTestId('role-save').click();
  await expect(pc.getByTestId('users-ok')).toHaveText('Role saved.');
  await syncNow(pc);
  await expect(phone.getByTestId('backup-denied')).toBeVisible({ timeout: 45_000 });
  await expect(phone.getByTestId('backup-view')).toHaveCount(0);
  await expect(phone.getByTestId('session-user')).toHaveText(CASHIER.name);
  await goTo(phone, 'nav-dashboard');
  await expect(dashboard).toBeVisible();
  await expect(dashboard.getByRole('region', { name: 'Last backup' })).toHaveCount(0);
  expect(await hasNavItem(phone, 'nav-backup')).toBe(false);

  await pcCtx.close();
  await phoneCtx.close();
});

test('a join link that lost its secret part says so; nothing is set up until the person chooses', async ({
  page,
}) => {
  // Damaged key, and a link whose `#...` part was dropped on the way (some QR readers do).
  for (const url of ['/?join#l=lic_X&f=dev&n=Sim&k=short', '/?join']) {
    await page.goto(url);
    await expect(page.getByTestId('join-link-incomplete')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('join-banner')).toHaveCount(0);
    await expect(page.getByTestId('activation-screen')).toHaveCount(0);
    expect(new URL(page.url()).search).toBe('');
  }
  // A pasted link that is still incomplete is refused, with nothing set up.
  await page.getByTestId('join-link-paste').fill('https://example.invalid/?join#l=lic_X&k=short');
  await page.getByTestId('join-link-paste-go').click();
  await expect(page.getByRole('alert')).toContainText('not a complete link');
  // On its own: the app starts as usual.
  await page.getByTestId('join-link-alone').click();
  await expect(page.getByTestId('activation-screen')).toBeVisible({ timeout: 30_000 });
});

test('the PC cannot reach the cloud: the code says so, and the phone is told to paste the licence', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const server = new FakeSyncServer();
  const newest: { licence: Licence | null } = { licence: null };
  const pcCtx = await browser.newContext();
  await routeRelay(pcCtx, server, newest, { down: false, noPairing: true });
  const pc = await pcCtx.newPage();
  newest.licence = await openApp(pc, '/', { features: FEATURES });
  await goTo(pc, 'nav-devices');
  await pc.getByTestId('add-device').click();
  await expect(pc.getByTestId('add-device-offline')).toBeVisible({ timeout: 40_000 });
  await pc.getByText('Cannot scan? Show the link').click();
  const link = await pc.getByTestId('add-device-link').inputValue();
  expect(link).not.toContain('&p=');
  const phoneCtx = await browser.newContext({ viewport: { width: 412, height: 915 } });
  await routeRelay(phoneCtx, server, newest);
  const phone = await phoneCtx.newPage();
  await phone.goto(link.replace(/^https:\/\/[^/]+/, ''));
  await phone.getByTestId('join-get-licence').click();
  await expect(phone.getByTestId('join-get-licence-note')).toContainText('Paste the licence');
  await pcCtx.close();
  await phoneCtx.close();
});

test('a join link is not followed on a device that has its own data, or another licence', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  // An activated till with its own owner and catalogue.
  const mine = await openApp(page, '/', { features: FEATURES });
  const k = 'A'.repeat(43);
  // A link for another pharmacy: dropped before anything is shown.
  await page.goto(`/?join#l=lic_SIM_OTHER&f=dev-x&n=Sim%20Other&k=${k}&p=${'p'.repeat(32)}`);
  await expect(page.getByTestId('join-refused')).toContainText('another pharmacy', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('join-catch-up')).toHaveCount(0);
  // The sign-in screen is above it; signed in, the owner dismisses it.
  await signInOwner(page);
  await page.getByTestId('join-refused-ok').click();
  // A link for its own licence: this device already has its own data, so it does not join.
  await page.goto(`/?join#l=${mine.licenceId}&f=dev-x&n=Sim&k=${k}&p=${'p'.repeat(32)}`);
  await expect(page.getByTestId('join-refused')).toContainText('already has its own data', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('join-catch-up')).toHaveCount(0);
  await ctx.close();
});

/** A PC with stock and a phone that joined it (a desktop-size phone, so the till fits). */
async function joinedPair(browser: Browser) {
  const server = new FakeSyncServer();
  const newest: { licence: Licence | null } = { licence: null };
  const pcLink = { down: false };
  const phoneLink = { down: false };
  const pcCtx = await browser.newContext();
  await routeRelay(pcCtx, server, newest, pcLink);
  const pc = await pcCtx.newPage();
  newest.licence = await openApp(pc, '/', { features: FEATURES });
  await pc.evaluate(async () => {
    const win = window as unknown as {
      __DAWA_TEST_SEED_POS__?: (o?: { openShift?: boolean }) => Promise<void>;
    };
    await win.__DAWA_TEST_SEED_POS__?.({ openShift: false });
  });
  await goTo(pc, 'nav-devices');
  await pc.getByTestId('add-device').click();
  await pc.getByText('Cannot scan? Show the link').click();
  await expect(pc.getByTestId('add-device-link')).toHaveValue(/&k=.+&p=/, { timeout: 30_000 });
  const link = await pc.getByTestId('add-device-link').inputValue();
  await pc.getByTestId('add-device-close').click();
  await expect(pc.getByTestId('sync-status-text')).toContainText('Synced', { timeout: 30_000 });

  const phoneCtx = await browser.newContext();
  await routeRelay(phoneCtx, server, newest, phoneLink);
  const phone = await phoneCtx.newPage();
  await phone.addInitScript(() => {
    (window as unknown as { __DAWA_TEST_HASH_COSTS__?: unknown }).__DAWA_TEST_HASH_COSTS__ = {
      pin: { N: 1024, r: 8, p: 1 },
      password: { N: 1024, r: 8, p: 1 },
    };
    window.localStorage.setItem('dawa.reading.device', 'offline');
  });
  await phone.goto(link.replace(/^https:\/\/[^/]+/, ''));
  // The code is built asynchronously (it may carry the join proof, #88).
  await expect(phone.getByTestId('activation-request-code')).toHaveValue(/^DAWA-REQ-/, {
    timeout: 30_000,
  });
  const request = await phone.getByTestId('activation-request-code').inputValue();
  if (!newest.licence) throw new Error('no licence');
  newest.licence = addDeviceToLicence(newest.licence, request);
  await phone.getByTestId('join-get-licence').click();
  await phone.getByTestId('eula-agree').check();
  await phone.getByTestId('eula-name').fill(OWNER.name);
  await phone.getByTestId('eula-accept').click();
  await expect(phone.getByTestId(`login-user-${OWNER.name}`)).toBeVisible({ timeout: 60_000 });
  await setPinHereAndSignIn(phone, OWNER.name, OWNER.pin);
  return {
    server,
    pc,
    phone,
    pcLink,
    phoneLink,
    pcCtx,
    close: () => Promise.all([pcCtx.close(), phoneCtx.close()]),
  };
}

/** Units on hand of the seeded paracetamol, as the till shows it. */
async function onHand(page: Page): Promise<number> {
  const search = page.getByTestId('pos-search-input');
  const results = page.getByTestId('pos-search-results');
  let n = Number.NaN;
  await expect(async () => {
    await search.fill('');
    await expect(results).toBeEmpty();
    await search.fill('pcm');
    // The hits come from a worker, after the typing. Wait for them: typing again drops them.
    await expect(results).toContainText(/tablets? in stock/, { timeout: 5_000 });
    const text = (await results.textContent()) ?? '';
    const m = /([\d,]+) tablets? in stock/.exec(text);
    expect(m).not.toBeNull();
    n = Number(m?.[1].replaceAll(',', ''));
  }).toPass({ timeout: 20_000 });
  await search.fill('');
  return n;
}

async function sellOnePcm(page: Page): Promise<void> {
  const search = page.getByTestId('pos-search-input');
  await search.focus();
  await search.fill('pcm');
  await expect(page.getByTestId('pos-search-results')).toContainText('Panadol');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await expect(async () => {
    await page.keyboard.press('F9');
    await expect(page.getByTestId('pos-status-banner')).toContainText('completed', {
      timeout: 2_000,
    });
  }).toPass({ timeout: 20_000 });
}

/** Sync now on the Devices screen until a round finishes cleanly, then back to the till. */
async function syncUntilClean(page: Page): Promise<void> {
  await goTo(page, 'nav-devices');
  await expect
    .poll(
      async () => {
        await page.getByTestId('sync-now').click();
        const text = page.getByTestId('sync-status-text');
        await expect(text).not.toHaveText('Syncing…', { timeout: 30_000 });
        return text.textContent();
      },
      { timeout: 90_000, intervals: [1_000] },
    )
    .toMatch(/^Synced/);
  await page.keyboard.press('Alt+r');
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
}

test('both devices sell while offline; after sync both show the same stock (ADR-025 SY4)', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  // The PC learns of the phone (newer licence) and both are in step.
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  const start = await onHand(pc);
  expect(await onHand(phone)).toBe(start);

  for (const page of [pc, phone]) await openShiftOnPos(page);

  // No data bundle on either: each sells one strip.
  pair.pcLink.down = true;
  pair.phoneLink.down = true;
  await sellOnePcm(pc);
  await sellOnePcm(phone);
  const sold = start - (await onHand(pc));
  expect(sold).toBeGreaterThan(0);
  expect(await onHand(phone)).toBe(start - sold);
  await goTo(phone, 'nav-devices');
  await phone.getByTestId('sync-now').click();
  await expect(phone.getByTestId('sync-status-text')).toContainText(
    /Offline, \d+ changes? waiting/,
    {
      timeout: 30_000,
    },
  );
  await phone.keyboard.press('Alt+r');

  // Back online: both sales are on both devices.
  pair.pcLink.down = false;
  pair.phoneLink.down = false;
  await syncUntilClean(phone);
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  await expect.poll(() => onHand(pc), { timeout: 30_000 }).toBe(start - 2 * sold);
  await expect.poll(() => onHand(phone), { timeout: 30_000 }).toBe(start - 2 * sold);
  await pair.close();
});

test("another till's sale reaches a till with a cart open: only its products are read again, and scans go on (R3-M4)", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  for (const page of [pc, phone]) await openShiftOnPos(page);
  const start = await onHand(pc);
  const fullLoads = () =>
    pc.evaluate(
      () =>
        (
          window as unknown as {
            __DAWA_TEST_POS_STORE__?: { fullLoads: () => number };
          }
        ).__DAWA_TEST_POS_STORE__?.fullLoads() ?? Number.NaN,
    );

  // Till A (the PC) is serving a customer: one pack in the cart.
  const cdp = await pair.pcCtx.newCDPSession(pc);
  await pc.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, '6161100123463');
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 8,500');
  const loadsBefore = await fullLoads();
  expect(loadsBefore).toBeGreaterThan(0);

  // Till B (the phone) sells; the PC's next pull brings the sale while its cart stays open.
  await sellOnePcm(phone);
  const sold = start - (await onHand(phone));
  expect(sold).toBeGreaterThan(0);
  await expect.poll(() => onHand(pc), { timeout: 90_000, intervals: [2_000] }).toBe(start - sold);

  // The stock on screen followed, the catalogue was not read again in full, the cart is untouched.
  expect(await fullLoads()).toBe(loadsBefore);
  await expect(pc.getByTestId('pos-cart-lines').locator(':scope > li')).toHaveCount(1);
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 8,500');

  // Two packs scanned at once: both are added, none is dropped.
  await pc.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, '6161100123456');
  await scanLikeAScanner(cdp, '6161100123470');
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 26,000');
  await expect(pc.getByTestId('pos-rescan-reminder')).toHaveCount(0);
  expect(await fullLoads()).toBe(loadsBefore);
  await pair.close();
});

test("a customer added on another device shows on this device's open wholesale desk (review of #185)", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  // The PC's wholesale desk is open on its customer list, and stays open: nothing is done on it.
  await goTo(pc, 'nav-wholesale');
  await pc.getByTestId('ws-tab-customers').click();
  await expect(pc.getByTestId('ws-customers')).toBeVisible();

  // The phone adds a customer and sends it.
  await goTo(phone, 'nav-wholesale');
  await phone.getByTestId('ws-tab-customers').click();
  await phone.getByTestId('ws-cust-name').fill('Test Remote Clinic');
  await phone.getByTestId('ws-cust-save').click();
  await expect(phone.getByTestId('ws-cust-saved')).toContainText('Test Remote Clinic');
  await syncUntilClean(phone);

  // The PC's next pull brings it, and its open desk lists the new customer. Before, a remote change
  // only re-read the desk's stock, so the customer appeared only after something was done on it.
  await expect(pc.getByTestId('ws-customer-list')).toContainText('Test Remote Clinic', {
    timeout: 90_000,
  });
  await pair.close();
});

test('a product added on another device is found by its first scan, with a cart open (#185 review NIT)', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  await openShiftOnPos(pc);
  // The PC is serving a customer: one pack in the cart.
  const cdp = await pair.pcCtx.newCDPSession(pc);
  await pc.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, '6161100123463');
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 8,500');

  // The phone adds a product and sends it; on the PC the full load it needs is owed (cart open).
  await quickAdd(phone, 'Test Remote Scan Syrup', '2000000000046');
  await syncUntilClean(phone);
  await expect
    .poll(
      () =>
        pc.evaluate(
          () =>
            (
              window as unknown as {
                __DAWA_TEST_POS_STORE__?: { remoteEditOwed: () => boolean };
              }
            ).__DAWA_TEST_POS_STORE__?.remoteEditOwed() ?? false,
        ),
      { timeout: 90_000, intervals: [2_000] },
    )
    .toBe(true);

  // The customer hands over that new product: its first scan finds it (it has no stock yet, so the
  // till asks for the manager's approval). Before, the scan said the barcode was not in the
  // catalogue until the cart was emptied.
  await pc.getByTestId('pos-search-input').focus();
  await scanLikeAScanner(cdp, '2000000000046');
  await expect(pc.getByRole('dialog', { name: /Negative Stock/ })).toContainText(
    'Test Remote Scan Syrup',
  );
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 8,500');
  await pair.close();
});

test('no internet: the PC is the hub and both devices stay in step through it (ADR-027)', async ({
  browser,
}) => {
  // CI builds the bridge (apps/desktop/lan-hub, `bridge` example) first; a developer without Rust
  // is told how instead of failing on a missing program.
  test.skip(!lanBridgeBuilt() && !process.env['CI'], 'cargo build the lan-hub bridge first');
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  const start = await onHand(pc);
  for (const page of [pc, phone]) await openShiftOnPos(page);
  if (process.env['DEBUG_LAN']) {
    for (const page of [pc, phone]) {
      page.on('console', (m) => console.log('PAGE', m.type(), m.text().slice(0, 300)));
      page.on('pageerror', (e) => console.log('PAGEERR', e.message));
    }
  }

  // The PC turns the local network on (as the desktop app: its hub commands reach the real Rust
  // WebRTC hub) and shows its signed code.
  const shell = await attachLanShell(pair.pcCtx);
  try {
    await pc.reload();
    await signInOwner(pc);
    await goTo(pc, 'nav-devices');
    await pc.getByTestId('lan-hub-switch').click();
    await expect(pc.getByTestId('lan-status')).toHaveText('Local network: connected (0 devices)', {
      timeout: 30_000,
    });
    await pc.getByText('Cannot scan? Show the link').last().click();
    await expect(pc.getByTestId('lan-link')).toHaveValue(/\?lan#/);
    const link = await pc.getByTestId('lan-link').inputValue();

    // The internet is gone for the day. The phone opens the PC's code.
    pair.pcLink.down = true;
    pair.phoneLink.down = true;
    await phone.goto(link.replace(/^https:\/\/[^/]+/, ''));
    await signInOwner(phone);
    await goTo(phone, 'nav-devices');
    await expect(phone.getByTestId('lan-status')).toHaveText('Local network: connected', {
      timeout: 60_000,
    });
    await expect(pc.getByTestId('lan-status')).toHaveText('Local network: connected (1 device)', {
      timeout: 30_000,
    });
    expect(shell.connected()).toBe(1);
    await phone.keyboard.press('Alt+r');
    await pc.keyboard.press('Alt+r');

    await sellOnePcm(pc);
    const sold = start - (await onHand(pc));
    expect(sold).toBeGreaterThan(0);
    await sellOnePcm(phone);
    // Each sale reaches the other device through the hub; the cloud is still unreachable.
    await expect.poll(() => onHand(pc), { timeout: 90_000 }).toBe(start - 2 * sold);
    await expect.poll(() => onHand(phone), { timeout: 90_000 }).toBe(start - 2 * sold);
    await goTo(phone, 'nav-devices');
    await expect(phone.getByTestId('sync-status-text')).toContainText(/Offline|waiting/, {
      timeout: 30_000,
    });
  } finally {
    shell.stop();
  }
  await pair.close();
});

async function quickAdd(page: Page, brand: string, barcode: string): Promise<void> {
  await goTo(page, 'nav-products');
  await page.getByTestId('quick-add-product-btn').click();
  await page.getByTestId('qa-brand').fill(brand);
  await page.getByTestId('qa-generic').selectOption('gen-paracetamol');
  await page.getByTestId('qa-strength').fill('250');
  await page.getByTestId('qa-price').fill('1500');
  await page.getByTestId('qa-barcode').fill(barcode);
  await page.getByTestId('qa-submit').click();
  await expect(page.getByTestId('catalogue-list')).toContainText(brand);
}

test("a product added on another device is found on this device's open opening count (review of #185)", async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  // The PC is counting opening stock, and the count screen stays open.
  await goTo(pc, 'nav-products');
  await pc.getByTestId('count-opening-stock-btn').click();
  await pc.getByTestId('oc-start').click();
  await expect(pc.getByTestId('oc-search')).toBeVisible();

  // The phone adds a product (its counter found one the shop did not have) and sends it.
  await quickAdd(phone, 'Test Remote Count Syrup', '2000000000039');
  await syncUntilClean(phone);

  // The PC's next pull brings it, and the open count finds it by name. Before, the count screen
  // followed only this device's catalogue edits, so it was found only after the screen reopened,
  // and the counter would add it a second time.
  const search = pc.getByTestId('oc-search');
  await expect(async () => {
    await search.fill('');
    await search.fill('Test Remote Count');
    await expect(pc.getByTestId('oc-suggestions')).toContainText('Test Remote Count Syrup', {
      timeout: 2_000,
    });
  }).toPass({ timeout: 90_000 });
  await pair.close();
});

test('a barcode given to two products offline: the late change waits for the open cart, then both devices warn (ADR-025 SY4)', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const CODE = '6009900000017';
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);

  // Offline, the phone gives the code to one new product, then the PC to another.
  pair.pcLink.down = true;
  pair.phoneLink.down = true;
  await quickAdd(phone, 'Sim Beta Syrup', CODE);
  await quickAdd(pc, 'Sim Alpha Drops', CODE);

  // The phone's change reaches the cloud; the PC has a customer at the till.
  pair.phoneLink.down = false;
  await syncUntilClean(phone);
  await pc.keyboard.press('Alt+r');
  await openShiftOnPos(pc);
  const search = pc.getByTestId('pos-search-input');
  await search.fill('pcm');
  await expect(pc.getByTestId('pos-search-results')).toContainText('Panadol');
  await pc.keyboard.press('Enter');
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 2,500');

  // Back online with the cart open: the phone's earlier claim arrives late and needs a replay,
  // which must wait. The till keeps working and the dot says why the change is not shown yet.
  pair.pcLink.down = false;
  await expect(pc.getByTestId('sync-chip')).toHaveAttribute(
    'aria-label',
    'Changes from other devices show when the till is free',
    { timeout: 60_000 },
  );
  await expect(pc.getByTestId('cart-total')).toHaveText('UGX 2,500');
  await shot(pc, '5-pc-replay-waits-for-cart');
  await expect(async () => {
    await pc.keyboard.press('F9');
    await expect(pc.getByTestId('pos-status-banner')).toContainText('completed', {
      timeout: 2_000,
    });
  }).toPass({ timeout: 20_000 });

  // The cart is closed: Sync now shows the phone's changes at once, and both list the clash.
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  for (const page of [pc, phone]) {
    await goTo(page, 'nav-devices');
    const conflicts = page.getByTestId('sync-conflicts');
    await expect(conflicts).toContainText(`Barcode ${CODE} was given to two products`, {
      timeout: 30_000,
    });
    // The first claim (the phone's, made earlier) is kept.
    await expect(conflicts).toContainText('Sim Beta Syrup keeps it');
    await expect(conflicts).toContainText('Give Sim Alpha Drops its own barcode');
  }
  await shot(pc, '6-pc-conflict-listed');

  // Scanning the contested code adds neither product, whichever form the scanner sends: the plain
  // EAN-13, the same code as a 14-digit GTIN, or a GS1 DataMatrix string with expiry and batch.
  const scans = [CODE, `0${CODE}`, `(01)0${CODE}(17)291231(10)SIM-LOT`];
  const scan = async (page: Page, raw: string) => {
    const box = page.getByTestId('pos-search-input');
    await box.fill(raw);
    await page.keyboard.press('Enter');
  };
  for (const page of [pc, phone]) {
    await page.keyboard.press('Alt+r');
    await expect(page.getByTestId('pos-search-input')).toBeVisible();
    for (const raw of scans) {
      await scan(page, raw);
      await expect(page.getByTestId('pos-safety-alert')).toContainText(
        'this barcode was given to two different products',
      );
      await expect(page.getByTestId('cart-total')).toHaveText('UGX 0');
    }
  }

  // The owner fixes it on the PC (the losing product gets its own barcode): the PC's till scans the
  // code again at once, without waiting for another device to send anything.
  await goTo(pc, 'nav-products');
  const loser = pc.getByTestId('catalogue-item').filter({ hasText: 'Sim Alpha Drops' });
  await loser.getByTestId('item-more').click();
  await pc.getByTestId('item-make-barcode').click();
  await expect(loser.getByTestId('item-barcode')).toHaveText(/^2\d{12}$/);
  await pc.keyboard.press('Alt+r');
  await openShiftOnPos(pc);
  // It now finds the product (Sim Beta Syrup has no stock, so the till asks for approval to sell
  // it unallocated) instead of refusing the scan as contested.
  await expect(async () => {
    await scan(pc, CODE);
    await expect(pc.getByText('Sim Beta Syrup has insufficient sellable stock')).toBeVisible({
      timeout: 2_000,
    });
  }).toPass({ timeout: 20_000 });
  await expect(
    pc.getByTestId('pos-safety-alert').filter({ hasText: 'two different products' }),
  ).toHaveCount(0);
  await pair.close();
});

test('one sale refunded on the PC and voided on the phone while offline: stock comes back once and both warn (R1-M1)', async ({
  browser,
}) => {
  test.setTimeout(300_000);
  const pair = await joinedPair(browser);
  const { pc, phone } = pair;
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  for (const page of [pc, phone]) await openShiftOnPos(page);
  const start = await onHand(pc);
  await sellOnePcm(pc);
  const sold = start - (await onHand(pc));
  expect(sold).toBeGreaterThan(0);
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  await expect.poll(() => onHand(phone), { timeout: 30_000 }).toBe(start - sold);

  // No data bundle on either: the PC refunds the sale, then the phone voids the same sale.
  pair.pcLink.down = true;
  pair.phoneLink.down = true;
  const reverse = async (page: Page, button: 'sale-refund-btn' | 'sale-void-btn') => {
    await page.getByTestId('shift-zreport-btn').click();
    const dialog = page.getByRole('dialog', { name: 'Shift & Z-Report' });
    await dialog.getByTestId(button).first().click();
    await page.getByTestId('approval-reason').fill('Customer brought it back');
    await page.getByTestId('approval-submit').click();
    await expect(page.getByTestId('approval-dialog')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.poll(() => onHand(page), { timeout: 30_000 }).toBe(start);
  };
  await reverse(pc, 'sale-refund-btn');
  await reverse(phone, 'sale-void-btn');

  // Back online: the sale counts as reversed once (the refund, which came first), the stock came
  // back once, and both devices tell the owner the phone's drawer may be short.
  pair.pcLink.down = false;
  pair.phoneLink.down = false;
  await syncUntilClean(phone);
  await syncUntilClean(pc);
  await syncUntilClean(phone);
  for (const page of [pc, phone]) {
    await expect.poll(() => onHand(page), { timeout: 30_000 }).toBe(start);
    await goTo(page, 'nav-devices');
    const conflicts = page.getByTestId('sync-conflicts');
    await expect(conflicts).toContainText(
      'was refunded on one device and voided on another while they were offline. Only the first counts.',
      { timeout: 30_000 },
    );
    await expect(conflicts).toContainText('its cash will be short by that much');
    await expect(conflicts).toContainText('UGX 2,500');
  }
  if (process.env['SYNC_SHOTS']) {
    // Only the card (no header): docs/screenshots/t06, at desktop and phone width.
    await pc.getByTestId('sync-conflicts').screenshot({
      path: 'docs/screenshots/t06/sale-reversed-twice-desktop.png',
    });
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.getByTestId('sync-conflicts').screenshot({
      path: 'docs/screenshots/t06/sale-reversed-twice-phone.png',
      // The fixed bottom bar would cover the card's last lines.
      style: '.ds-bottombar { display: none !important; }',
    });
  }
  await pair.close();
});

// Exercise the installed APK against a desktop web till and a real local relay.
// No URL navigation on the phone, no keys or pairing codes in artifacts.
import { _android as android, chromium, expect } from '@playwright/test';
import { randomBytes, randomInt } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export async function testJoin(pc, phone, usePhoto = false) {
  const owner = 'Practice Owner';
  const password = randomBytes(16).toString('hex');
  const pcPin = String(randomInt(100000, 500000));
  const phonePin = String(randomInt(500000, 1000000));
  const id = (page, name) => page.getByTestId(name);
  const computer = (name) => id(pc, name);
  const mobile = (name) => id(phone, name);
  async function agreement(page) {
    await id(page, 'eula-agree').check({ timeout: 180000 });
    await id(page, 'eula-name').fill(owner);
    await id(page, 'eula-accept').click();
  }
  async function devices(page) {
    if (!(await id(page, 'nav-devices').isVisible())) await id(page, 'nav-more').click();
    await id(page, 'nav-devices').click();
    await id(page, 'owner-confirm').or(id(page, 'devices-view')).first().waitFor();
    if (await id(page, 'owner-confirm').isVisible()) {
      await id(page, 'owner-confirm-password').fill(password);
      await id(page, 'owner-confirm-submit').click();
    }
    await id(page, 'devices-view').waitFor();
  }
  async function product(page, name) {
    await id(page, 'nav-products').click();
    await id(page, 'quick-add-product-btn').click();
    await id(page, 'qa-brand').fill(name);
    await id(page, 'qa-generic').selectOption('gen-paracetamol');
    await id(page, 'qa-strength').fill('500');
    await id(page, 'qa-price').fill('2500');
    await id(page, 'qa-submit').click();
    await expect(id(page, 'catalogue-list')).toContainText(name, { timeout: 30000 });
  }
  async function send(page) {
    await devices(page);
    await id(page, 'sync-now').click();
    await expect(id(page, 'sync-status-text')).toContainText('Synced', { timeout: 90000 });
  }
  async function receive(page, name) {
    await expect
      .poll(
        async () => {
          await send(page);
          await id(page, 'nav-products').click();
          await id(page, 'catalogue-list').waitFor();
          return id(page, 'catalogue-item').filter({ hasText: name }).count();
        },
        { timeout: 120000, intervals: [1500, 3000] },
      )
      .toBe(1);
  }
  pc.setDefaultTimeout(90000);
  phone.setDefaultTimeout(90000);
  await pc.goto('http://127.0.0.1:4175');
  await agreement(pc);
  await computer('fr-name').fill(owner);
  await computer('fr-password').fill(password);
  await computer('fr-password2').fill(password);
  await computer('fr-pin').fill(pcPin);
  await computer('fr-pin2').fill(pcPin);
  await computer('fr-submit').click();
  await product(pc, 'Cedar Desktop');
  await devices(pc);
  await computer('add-device').click();
  await pc.getByText('Cannot scan? Show the link').click();
  await expect
    .poll(async () => (await computer('add-device-link').inputValue()).includes('&p='), {
      timeout: 60000,
    })
    .toBe(true);
  console.log('PC registered a pairing code');
  if (usePhoto) {
    const buffer = await computer('add-device-qr').screenshot();
    await mobile('phone-scan').click();
    await mobile('camera-file').setInputFiles({ name: 'join.png', mimeType: 'image/png', buffer });
  } else {
    await mobile('phone-paste').click();
    await mobile('phone-link').fill(await computer('add-device-link').inputValue());
    await mobile('phone-check').click();
  }
  await mobile('phone-confirm-join').click();
  await mobile('join-banner').waitFor();
  await computer('add-device-added').waitFor();
  await expect
    .poll(
      async () => {
        if (await mobile('join-get-licence').isVisible())
          await mobile('join-get-licence')
            .click({ timeout: 5000 })
            .catch(() => {});
        return mobile('eula-agree').isVisible();
      },
      { timeout: 90000, intervals: [1500, 3000] },
    )
    .toBe(true);
  await computer('add-device-close').click();
  console.log('Phone received desktop licence');
  const start = Date.now();
  await agreement(phone);
  await mobile('login-user-' + owner).click({ timeout: 180000 });
  console.log('First sync through sign-in screen (ms)', Date.now() - start);
  await expect(mobile('login-pin')).toHaveCount(0);
  await mobile('login-here-password').fill(password);
  await mobile('login-here-pin').fill(phonePin);
  await mobile('login-here-pin2').fill(phonePin);
  await mobile('login-here-submit').click();
  await mobile('nav-products').click();
  await expect(mobile('catalogue-list')).toContainText('Cedar Desktop', { timeout: 30000 });
  // Let the desktop write while the phone is offline. Both edits must
  // survive reconnect, including the earlier change replayed on the phone.
  await phone.context().setOffline(true);
  await product(pc, 'Birch Desktop');
  await send(pc);
  await product(phone, 'Maple Phone');
  await phone.context().setOffline(false);
  await send(phone);
  await receive(pc, 'Maple Phone');
  console.log('Offline phone change received on desktop');
  await receive(phone, 'Birch Desktop');
  await devices(phone);
  await expect(mobile('devices-view')).toContainText(/2 of \d+ seats/);
  await expect(mobile('lan-scan')).toBeVisible();
  await expect(mobile('phone-join-settings')).toBeVisible();
  const secure = await phone.evaluate(
    () =>
      ['dawa.sync.v1', 'dawa.sync.joining.v1'].every((key) => !localStorage.getItem(key)) &&
      !globalThis.location.hash,
  );
  expect(secure).toBe(true);
  const replay = await phone.evaluate(() => {
    const start = globalThis.performance.getEntriesByName('dawa:phone-replay-start')[0]?.startTime;
    const end = globalThis.performance.getEntriesByName('dawa:phone-replay-end')[0]?.startTime;
    return start !== undefined && end !== undefined ? Math.round(end - start) : null;
  });
  console.log('First deferred replay (ms)', replay);
  console.log('Desktop change received on phone. Two devices, independent PINs.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const devices = await android.devices({ omitDriverInstall: true });
  const browser = await chromium.launch();
  try {
    if (devices.length !== 1 || !process.argv[2])
      throw new Error('Expected a single test emulator');
    const view = await devices[0].webView({ pkg: process.argv[2] }, { timeout: 90000 });
    const phone = await view.page();
    await testJoin(await browser.newPage(), phone);
    await phone.screenshot({ path: 'android-sync.png' });
  } finally {
    await browser.close();
    await Promise.all(devices.map((d) => d.close()));
  }
}

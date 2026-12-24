// Voice sale in the installed app in a CI emulator, with computer speech in place of a microphone
// (the emulator has none) and with the network off. Called by android-smoke.mjs.
import { expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { tapNative } from './android-print.mjs';

async function openSetup(page) {
  await page.getByTestId('pos-more-btn').click();
  await page.getByTestId('pos-phone-voice').click();
}

/** A phone that cannot run the engine says why, and stays off. */
export async function testNoVoice(page, why) {
  await openSetup(page);
  await expect(page.getByTestId('phone-voice-status')).toHaveText('Voice sale is off.');
  await page.getByTestId('phone-voice-on').click();
  await expect(page.getByTestId('phone-voice-problem')).toContainText(why, { timeout: 30_000 });
  console.log(
    'Voice sale stays off: ' + (await page.getByTestId('phone-voice-problem').textContent()),
  );
  await page.getByTestId('phone-voice-close').click();
  await expect(page.getByRole('button', { name: 'Voice sale' })).toHaveCount(0);
}

/**
 * The engine that is in the phone APK, in an emulator that translates its ARM code. That is many
 * times slower than a phone, so this shows only that it runs and reads, not how fast.
 */
export async function testPhoneEngine(page, wav) {
  await openSetup(page);
  await page.getByTestId('phone-voice-on').click();
  const said = page
    .getByTestId('phone-voice-status')
    .filter({ hasText: 'is on.' })
    .or(page.getByTestId('phone-voice-problem'));
  await expect(said).toBeVisible({ timeout: 300_000 });
  console.log('The check in the app: ' + (await said.textContent()));
  await expect(said).toContainText(/A short order takes|too slow for Voice sale/);

  // Filled up with silence to the length the app uses. The sound starts after the word "data".
  const file = readFileSync(wav);
  const order = Buffer.alloc(139_520 * 2);
  file.copy(order, 0, file.indexOf('data') + 8);
  const read = () =>
    page.evaluate(
      (data) =>
        globalThis.__TAURI_INTERNALS__.invoke('phone_voice', { path: '/orders', hint: '', data }),
      order.toString('base64'),
    );
  // The check may have given up on an order that is still being read. Then the engine says "busy".
  let answer;
  await expect
    .poll(async () => (answer = await read()).status, { timeout: 400_000, intervals: [5000] })
    .toBe(200);
  console.log('The phone engine heard: ' + answer.body);
  expect(JSON.parse(answer.body).text).toMatch(/(two|2) tablets/i);
}

/** Plays the order instead of listening. Everything after that is the app's own path. */
async function speakInstead(page, wav) {
  await page.evaluate(async (encoded) => {
    const bytes = Uint8Array.from(globalThis.atob(encoded), (c) => c.charCodeAt(0));
    const speaker = new globalThis.AudioContext();
    const sound = await speaker.decodeAudioData(bytes.buffer);
    globalThis.navigator.mediaDevices.getUserMedia = async () => {
      await speaker.resume();
      const microphone = speaker.createMediaStreamDestination();
      const voice = speaker.createBufferSource();
      voice.buffer = sound;
      voice.connect(microphone);
      globalThis.spoken = new Promise((done) => (voice.onended = done));
      voice.start(speaker.currentTime + 0.5);
      return microphone.stream;
    };
  }, readFileSync(wav).toString('base64'));
}

/** One recording straight to the engine, with a stock check of it, as the shared code asks. */
function askEngine(page, wav, product) {
  return page.evaluate(
    async ([encoded, name]) => {
      const { fetch, OfflineAudioContext } = globalThis;
      const engine = 'http://127.0.0.1:18796';
      const bytes = Uint8Array.from(globalThis.atob(encoded), (c) => c.charCodeAt(0));
      const sound = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(bytes.buffer);
      const samples = Int16Array.from(sound.getChannelData(0), (v) => v * 32767);
      const ready = await fetch(engine + '/ready');
      const order = await fetch(engine + '/orders', { method: 'POST', body: samples });
      const { text, take } = await order.json();
      const search = (number) =>
        fetch(engine + '/orders/search', {
          method: 'POST',
          body: JSON.stringify({
            take: number,
            before: '',
            names: [name, 'Paracetamol'],
            programs: [
              [{ t: [` ${name}, two strips.`, ' Paracetamol, two strips.'] }],
              [{ t: [text] }],
            ],
            pinned: 1,
            end: true,
            prior: false,
          }),
        });
      const found = await search(take);
      const { paths } = await found.json();
      const best = paths.filter((p) => p.p === 0).sort((a, b) => b.t - a.t)[0];
      return {
        ready: await ready.text(),
        rechecks: ready.headers.get('X-Dawa-Search'),
        text,
        take,
        best: [name, 'Paracetamol'][best.k[0]],
        old: (await search(take + 1)).status,
      };
    },
    [readFileSync(wav).toString('base64'), product],
  );
}

/** Sends an order and gives back a promise of what the page hears: 'read', or the reason why not. */
function startReading(page, wav) {
  return page.evaluate(async (encoded) => {
    const { fetch, OfflineAudioContext, AbortSignal } = globalThis;
    const bytes = Uint8Array.from(globalThis.atob(encoded), (c) => c.charCodeAt(0));
    const sound = await new OfflineAudioContext(1, 1, 16000).decodeAudioData(bytes.buffer);
    // Filled up with silence to the length the app uses, so it takes as long as a real order.
    const body = new Int16Array(139_520);
    body.set(Int16Array.from(sound.getChannelData(0), (v) => v * 32767).slice(0, body.length));
    return fetch('http://127.0.0.1:18796/orders', {
      method: 'POST',
      body,
      signal: AbortSignal.timeout(90_000),
    }).then(
      (answer) => (answer.ok ? 'read' : String(answer.status)),
      (error) => error.message,
    );
  }, readFileSync(wav).toString('base64'));
}

/** `wav` says "Cedar Test, two tablets.". Without a `device` this runs in a browser (development). */
export async function testVoice(page, { product, wav, device, pkg }) {
  const byId = (id) => page.getByTestId(id);
  const shell = async (command) => (await device.shell(command)).toString().trim();
  const engine = () => shell(`pidof ${pkg}:voice || true`);
  const memory = async () => {
    const pid = await engine();
    const status = await shell(`su 0 cat /proc/${pid}/status`);
    const mb = (key) =>
      Math.round(Number(new RegExp(key + ':\\s+(\\d+)').exec(status)?.[1]) / 1024);
    return `${mb('VmRSS')} MB now, ${mb('VmHWM')} MB at most`;
  };
  if (device) await shell('cmd connectivity airplane-mode enable');

  // Off until the owner turns it on, which first tries the engine on this phone.
  await expect(page.getByRole('button', { name: 'Voice sale' })).toHaveCount(0);
  await openSetup(page);
  const status = byId('phone-voice-status');
  await expect(status).toHaveText('Voice sale is off.');
  await byId('phone-voice-on').click();
  const problem = byId('phone-voice-problem');
  await expect(status.filter({ hasText: 'is on.' }).or(problem)).toBeVisible({ timeout: 300_000 });
  if (await problem.isVisible()) throw new Error((await problem.textContent()) ?? '');
  console.log(await status.textContent());
  if (device) {
    await device.screenshot({ path: 'android-voice-on.png' });
    console.log('Engine memory after the check: ' + (await memory()));
  }
  await byId('phone-voice-close').click();

  const entry = page.getByRole('button', { name: 'Voice sale' });
  const talk = page.getByRole('button', { name: 'Start recording' });
  if (device) {
    // Android asks for the microphone at the talk button, and not before.
    expect(await shell(`dumpsys package ${pkg}`)).toMatch(/RECORD_AUDIO: granted=false/);
    await entry.click();
    await talk.click();
    await tapNative(device, /^Don.t allow$/i);
    await expect(page.getByText('Allow the microphone for this app')).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Voice sale' })).toHaveCount(0);
    console.log('Microphone refused: said so before any talking');
  }
  await speakInstead(page, wav);
  await entry.click();
  await talk.click();
  if (device) await tapNative(device, /^While using the app$/i);
  const stop = page.getByRole('button', { name: 'Stop & review' });
  await expect(stop).toBeVisible({ timeout: 30_000 });
  if (device) await device.screenshot({ path: 'android-voice-listening.png' });
  await page.evaluate(() => globalThis.spoken);
  await stop.click();
  const began = Date.now();
  const panel = page.getByRole('dialog', { name: 'Voice sale' });
  await expect(panel.getByRole('heading', { name: 'Review order' })).toBeVisible({
    timeout: 180_000,
  });
  console.log(`Stop to review: ${((Date.now() - began) / 1000).toFixed(1)} seconds`);
  console.log('Heard: ' + (await panel.locator('details').textContent()));
  if (device) await device.screenshot({ path: 'android-voice-review.png' });
  await expect(panel.locator('.voice-item')).toHaveCount(1);
  await expect(panel.getByLabel('Quantity 1')).toHaveValue('2');
  // Nothing is sold on the engine's word: the dispenser picks the product.
  const add = panel.getByRole('button', { name: 'Add to cart' });
  if (await add.isDisabled()) {
    await panel.locator('.voice-choice').click();
    await panel.locator('.voice-options button').filter({ hasText: product }).first().click();
  }
  await add.click();
  await page.getByRole('button', { name: 'Exit voice' }).click();
  await expect(byId('pos-cart-lines')).toContainText(product);

  const direct = await askEngine(page, wav, product);
  console.log(JSON.stringify(direct));
  expect(direct).toMatchObject({ ready: 'dawa-native-1', rechecks: '1', best: product, old: 409 });
  expect(direct.text.length).toBeGreaterThan(5);
  if (!device) return;
  console.log('Engine memory after two orders: ' + (await memory()));

  // Android takes the engine's memory back: the till stays as it is, and the next order works.
  const before = await engine();
  await shell(`su 0 kill -9 ${before}`);
  await expect(byId('pos-cart-lines')).toContainText(product);
  await expect.poll(async () => (await engine()) !== before, { timeout: 30_000 }).toBe(true);
  expect((await askEngine(page, wav, product)).best).toBe(product);
  console.log('The engine was ended by Android: the cart stayed and the next order was read');

  // The same in the middle of an order. Two seconds in, the engine is still reading.
  const cut = startReading(page, wav);
  await page.waitForTimeout(2000);
  await shell(`su 0 kill -9 ${await engine()}`);
  expect(await cut).toContain('Voice sale stopped');
  expect((await askEngine(page, wav, product)).best).toBe(product);
  console.log('Ended while it was reading: said so, and the next order was read');

  // An engine that hangs is given up, and does not block the next order.
  const stuckOne = await engine();
  await shell(`su 0 kill -STOP ${stuckOne}`);
  const asked = Date.now();
  expect(await startReading(page, wav)).toContain('took too long');
  await expect(byId('pos-cart-lines')).toContainText(product);
  expect((await askEngine(page, wav, product)).best).toBe(product);
  expect(await engine()).not.toBe(stuckOne);
  console.log(
    `Hung: given up, and the next order read, in ${String(Math.round((Date.now() - asked) / 1000))} seconds`,
  );

  // Behind another app it gives its memory back by itself.
  await shell('input keyevent KEYCODE_HOME');
  await expect.poll(engine, { timeout: 60_000 }).toBe('');
  await shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
  await expect(byId('pos-cart-lines')).toContainText(product);
  console.log('In the background: the engine stopped, the cart stayed');
  // The order that was spoken is sold like any other.
  await byId('exact-cash-btn').click();
  await expect(byId('pos-status-banner')).toContainText(/Sale .+ completed/, { timeout: 60_000 });
  console.log('The spoken order was sold');
  // Android's own "isn't responding" windows are hidden here, so ask for the app's.
  const stuck = (await shell('logcat -b events -d -s am_anr')).split('\n');
  expect(stuck.filter((line) => line.includes(pkg))).toEqual([]);
}

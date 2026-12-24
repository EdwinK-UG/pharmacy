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
 * The engine that is in the phone APK, in an emulator that translates its ARM code. It must start and
 * answer there. It did not read an order within a minute that way, so the app may say that this phone
 * is too slow. Reading is checked on a real ARM processor (android-voice.mjs check).
 */
export async function testPhoneEngine(page) {
  await openSetup(page);
  const ready = () =>
    page.evaluate(() =>
      globalThis.__TAURI_INTERNALS__.invoke('phone_voice', { path: '/ready', hint: '', data: '' }),
    );
  await expect.poll(ready, { timeout: 60_000 }).toMatchObject({
    status: 200,
    body: 'dawa-native-1',
    search: true,
  });
  await page.getByTestId('phone-voice-on').click();
  const said = page
    .getByTestId('phone-voice-status')
    .filter({ hasText: 'is on.' })
    .or(page.getByTestId('phone-voice-problem'));
  await expect(said).toBeVisible({ timeout: 120_000 });
  console.log('The phone engine starts. The check in the app: ' + (await said.textContent()));
  await expect(said).toContainText(/A short order takes|too slow for Voice sale/);
  await page.getByTestId('phone-voice-close').click();
  await expect(page.getByTestId('pos-search-input')).toBeVisible();
}

/** Plays the order instead of listening. Everything after that is the app's own path. */
async function speakInstead(page, wav) {
  await page.evaluate(async (encoded) => {
    const bytes = Uint8Array.from(globalThis.atob(encoded), (c) => c.charCodeAt(0));
    const speaker = new globalThis.AudioContext();
    const once = await speaker.decodeAudioData(bytes.buffer);
    // The same order twice, with a second of silence between them.
    const twice = speaker.createBuffer(1, once.length * 2 + once.sampleRate, once.sampleRate);
    twice.copyToChannel(once.getChannelData(0), 0, 0);
    twice.copyToChannel(once.getChannelData(0), 0, once.length + once.sampleRate);
    globalThis.navigator.mediaDevices.getUserMedia = async () => {
      await speaker.resume();
      const microphone = speaker.createMediaStreamDestination();
      const voice = speaker.createBufferSource();
      voice.buffer = globalThis.sayTwice ? twice : once;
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
      const drops = ready.headers.get('X-Dawa-Stop');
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
      const asked = globalThis.performance.now();
      const found = await search(take);
      const { paths } = await found.json();
      const searched = Math.round(globalThis.performance.now() - asked);
      const best = paths.filter((p) => p.p === 0).sort((a, b) => b.t - a.t)[0];
      return {
        ready: await ready.text(),
        rechecks: ready.headers.get('X-Dawa-Search'),
        drops,
        text,
        take,
        best: [name, 'Paracetamol'][best.k[0]],
        searched,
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

/** More was said while the engine reads: the page drops that reading, and the engine is free at once. */
async function dropReading(page, wav) {
  const reading = startReading(page, wav);
  const ask = (path, body) =>
    page.evaluate(
      async ([to, text]) => {
        const url = 'http://127.0.0.1:18796/orders/' + to;
        return (await globalThis.fetch(url, { method: 'POST', body: text })).status;
      },
      [path, body],
    );
  // Any other question is refused as "busy" once it reads. That takes several seconds here.
  await expect
    .poll(() => ask('search', '{"before":"","take":-1}'), { intervals: [100], timeout: 30_000 })
    .toBe(429);
  await page.waitForTimeout(200);
  const asked = Date.now();
  expect(await ask('stop', '')).toBe(204);
  expect(await reading).toBe('409');
  const ms = Date.now() - asked;
  expect(ms).toBeLessThan(2000);
  console.log(`Dropped in the middle of a reading, in ${String(ms)} ms`);
}

/**
 * The order twice, with Stop two seconds after the last word. Gives the wait for the review. When the
 * page reads in the pauses, the engine reads the first one while the second is spoken: it must still
 * be heard. With the small speech model (`slow`) that reading is not finished by then, and is dropped.
 */
async function timeOrders(page, ahead, slow) {
  await page.evaluate((on) => {
    globalThis.sayTwice = true;
    if (!globalThis.asked) {
      const network = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        globalThis.asked.push(String(input).replace(/.*:18796/, ''));
        return network(input, init);
      };
    }
    globalThis.asked = [];
    if (on) globalThis.localStorage.removeItem('dawa.voice.ahead');
    else globalThis.localStorage.setItem('dawa.voice.ahead', 'off');
  }, ahead);
  const panel = page.getByRole('dialog', { name: 'Voice sale' });
  await panel.getByRole('button', { name: 'Start recording' }).click();
  const stop = panel.getByRole('button', { name: 'Stop & review' });
  await expect(stop).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => globalThis.spoken);
  await page.waitForTimeout(2000);
  const early = (await page.evaluate(() => globalThis.asked)).filter((path) => path !== '/ready');
  if (ahead) {
    expect(early[0]).toBe('/orders');
    if (slow) expect(early).toContain('/orders/stop');
  } else expect(early).toEqual([]);
  await stop.click();
  const began = Date.now();
  await expect(panel.getByRole('heading', { name: 'Review order' })).toBeVisible({
    timeout: 180_000,
  });
  const seconds = (Date.now() - began) / 1000;
  console.log(
    `Two orders, ${slow ? 'small' : 'widened'} model, ${ahead ? 'read in the pauses' : 'read after Stop'}: ` +
      `${seconds.toFixed(1)} seconds. ${String(await panel.locator('details').textContent())}`,
  );
  await expect(panel.locator('.voice-item')).toHaveCount(2);
  await expect(panel.getByLabel('Quantity 1')).toHaveValue('2');
  await expect(panel.getByLabel('Quantity 2')).toHaveValue('2');
  await panel.getByRole('button', { name: 'Cancel' }).click();
}

/** 'on', 'off', or null to let the app choose how large the speech model is in memory. */
function setRoom(page, value) {
  return page.evaluate((wanted) => {
    const { localStorage } = globalThis;
    if (wanted) localStorage.setItem('dawa.voice.wide', wanted);
    else localStorage.removeItem('dawa.voice.wide');
  }, value);
}

/**
 * The same order with the speech model as the app chooses it for this phone's memory, as small as in the
 * APK, and with its numbers widened (apps/voice/android/wide.h). `rest` puts the app behind another one
 * for a while, which ends the engine and must not change what the app chooses. `end` ends it as Android
 * does when memory is short: after that the app must choose the small one on every phone.
 */
async function compareRoom(page, { wav, product, memory, shell, rest, end, phoneIsLarge }) {
  const most = {};
  for (const [name, value] of [
    ['chosen by the app', null],
    ['small', 'off'],
    ['widened', 'on'],
    ['chosen after Android ended it', null],
  ]) {
    await setRoom(page, value);
    await (name === 'chosen by the app' ? rest : end)();
    const times = [];
    for (let i = 0; i < 4; i++) {
      const began = Date.now();
      expect(await startReading(page, wav)).toBe('read');
      times.push((Date.now() - began) / 1000);
    }
    const heard = await askEngine(page, wav, product);
    expect(heard.best).toBe(product);
    expect(heard.text).toMatch(/\b(two|2|to)\b/i);
    const { now, highest } = await memory();
    most[name] = highest;
    const free = /MemAvailable:\s+(\d+)/.exec(await shell('cat /proc/meminfo'))?.[1];
    console.log(
      `Speech model ${name}: a short order takes ${Math.min(...times.slice(1)).toFixed(1)} seconds ` +
        `(${times.map((t) => t.toFixed(1)).join(', ')}), a stock check ` +
        `${(heard.searched / 1000).toFixed(1)}. Engine memory ${now} MB now, ${highest} MB at most. ` +
        `The phone has ${Math.round(Number(free) / 1024)} MB left. Heard:${heard.text}`,
    );
  }
  expect(most.widened - most.small).toBeGreaterThan(50);
  const near = (name, other) => expect(Math.abs(most[name] - most[other])).toBeLessThan(30);
  near('chosen by the app', phoneIsLarge ? 'widened' : 'small');
  near('chosen after Android ended it', 'small');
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
    return { now: mb('VmRSS'), highest: mb('VmHWM') };
  };
  const memoryWords = async () => {
    const { now, highest } = await memory();
    return `${now} MB now, ${highest} MB at most`;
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
    console.log('Engine memory after the check: ' + (await memoryWords()));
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
  expect(direct).toMatchObject({
    ready: 'dawa-native-1',
    rechecks: '1',
    drops: '1',
    best: product,
    old: 409,
  });
  expect(direct.text.length).toBeGreaterThan(5);
  if (!device) return;
  console.log('Engine memory after two orders: ' + (await memoryWords()));
  await dropReading(page, wav);
  expect((await askEngine(page, wav, product)).best).toBe(product);

  const total = /MemTotal:\s+(\d+)/.exec(await shell('cat /proc/meminfo'))?.[1];
  const phoneIsLarge = Number(total) >= 3_300_000;
  const end = async () => {
    const before = await engine();
    if (before) await shell(`su 0 kill -9 ${before}`);
    await expect.poll(async () => (await engine()) !== before || !before).toBe(true);
    // The till hears of it a moment later. "Stop" is the one call that never loads the model.
    const stop = { path: '/orders/stop', hint: '', data: '' };
    const answers = () =>
      page.evaluate((call) => globalThis.__TAURI_INTERNALS__.invoke('phone_voice', call), stop);
    await expect.poll(answers, { timeout: 30_000 }).toMatchObject({ status: 204 });
  };
  // Behind another app the engine gives its memory back by itself.
  const rest = async () => {
    await shell('input keyevent KEYCODE_HOME');
    await expect.poll(engine, { timeout: 60_000 }).toBe('');
    await shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`);
    await expect(byId('pos-cart-lines')).toContainText(product);
  };
  await compareRoom(page, { wav, product, memory, shell, rest, end, phoneIsLarge });

  // The wait after Stop, first with the small model that is loaded now, and then with the widened one.
  for (const slow of [true, false]) {
    if (!slow) {
      await setRoom(page, 'on');
      await end();
      expect(await startReading(page, wav)).toBe('read');
    }
    await entry.click();
    await timeOrders(page, false, slow);
    await timeOrders(page, true, slow);
    await page.getByRole('button', { name: 'Exit voice' }).click();
  }
  await setRoom(page, null);

  // Android takes the engine's memory back: the till stays as it is, and the next order works.
  await end();
  await expect(byId('pos-cart-lines')).toContainText(product);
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

  await rest();
  console.log('In the background: the engine stopped, the cart stayed');
  // The order that was spoken is sold like any other.
  await byId('exact-cash-btn').click();
  await expect(byId('pos-status-banner')).toContainText(/Sale .+ completed/, { timeout: 60_000 });
  console.log('The spoken order was sold');
  // Android's own "isn't responding" windows are hidden here, so ask for the app's.
  const stuck = (await shell('logcat -b events -d -s am_anr')).split('\n');
  expect(stuck.filter((line) => line.includes(pkg))).toEqual([]);
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Call = { command: string; args: Record<string, unknown> | undefined };
type Shell = (command: string, args?: Record<string, unknown>) => unknown;

/** A phone whose shell answers with `shell`. The page keeps its own network under `network`. */
async function phone(shell: Shell) {
  const calls: Call[] = [];
  const network = vi.fn(() => Promise.resolve(new Response('from the internet')));
  const store = new Map<string, string>();
  const win = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    fetch: network as unknown as typeof fetch,
    __TAURI_INTERNALS__: {
      invoke: (command: string, args?: Record<string, unknown>) => {
        calls.push({ command, args });
        return Promise.resolve().then(() => shell(command, args));
      },
    },
  };
  vi.stubGlobal('window', win);
  vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => win.fetch(...args));
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  const voice = await import('./phone-voice.js');
  return { ...voice, calls, network };
}

const answers =
  (more: Record<string, unknown> = {}): Shell =>
  (command, args) => {
    if (command in more) return more[command];
    if (command !== 'phone_voice') return {};
    return args?.['path'] === '/ready'
      ? { status: 200, search: true, body: 'dawa-native-1' }
      : { status: 200, search: false, body: '{"text":" Panadol, 1 strip.","take":1}' };
  };

beforeEach(() => vi.resetModules());
afterEach(() => vi.unstubAllGlobals());

describe('the engine in the phone app', () => {
  it('looks at the phone for how large the speech model may be, unless support says so', async () => {
    const { connectPhoneVoice, calls } = await phone(answers());
    connectPhoneVoice(() => undefined);
    const say = async (value: string | null, path: string, headers: HeadersInit = {}) => {
      if (value === null) localStorage.removeItem('dawa.voice.wide');
      else localStorage.setItem('dawa.voice.wide', value);
      await fetch('http://127.0.0.1:18796' + path, { method: 'POST', headers });
      return calls.at(-1)?.args?.['hint'];
    };
    // Both of these can load the model.
    for (const path of ['/ready', '/orders']) {
      expect(await say(null, path)).toBe('');
      expect(await say('off', path)).toBe('narrow');
      expect(await say('on', path)).toBe('wide');
      expect(await say('constructor', path)).toBe('');
    }
    // The words for a second reading stay what the shared code sends.
    expect(await say('on', '/orders/hint', { 'X-Dawa-Hint': 'Panadol' })).toBe('Panadol');
  });

  it('answers the shared voice code, which keeps asking its usual address', async () => {
    const { connectPhoneVoice, calls, network } = await phone(answers());
    connectPhoneVoice(() => undefined);
    const { nativeReady } = await import('./voice-engine.js');
    expect(await nativeReady()).toBe(true);
    // Room and microphone first, so nobody talks to a phone that cannot listen.
    expect(calls.map((c) => c.command)).toEqual([
      'phone_voice_problem',
      'phone_voice_microphone',
      'phone_voice',
    ]);

    const order = await fetch('http://127.0.0.1:18796/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Dawa-Hint': 'Panadol' },
      body: new Int16Array([1, -2, 300]),
    });
    expect(await order.json()).toEqual({ text: ' Panadol, 1 strip.', take: 1 });
    expect(calls.at(-1)?.args).toEqual({ path: '/orders', hint: 'Panadol', data: 'AQD+/ywB' });
    expect(network).not.toHaveBeenCalled();
  });

  it('drops a reading while it is still going on, if the engine in the app can', async () => {
    let end: (answer: unknown) => void = () => undefined;
    const { connectPhoneVoice, calls } = await phone((command, args) => {
      if (command !== 'phone_voice') return {};
      if (args?.['path'] === '/orders') return new Promise((done) => (end = done));
      if (args?.['path'] !== '/orders/stop')
        return { status: 200, search: true, stop: true, body: 'dawa-native-1' };
      end({ status: 409, body: '' });
      return { status: 204, search: false, stop: false, body: '' };
    });
    connectPhoneVoice(() => undefined);
    const ready = await fetch('http://127.0.0.1:18796/ready');
    expect(ready.headers.get('X-Dawa-Stop')).toBe('1');
    const reading = fetch('http://127.0.0.1:18796/orders', { method: 'POST' });
    await vi.waitFor(() => expect(calls.at(-1)?.args?.['path']).toBe('/orders'));
    const stop = await fetch('http://127.0.0.1:18796/orders/stop', { method: 'POST' });
    expect(stop.status).toBe(204);
    expect((await reading).status).toBe(409);
  });

  it('says "stop" again when it overtook its recording on the way to the engine', async () => {
    let end: ((answer: unknown) => void) | undefined;
    let stops = 0;
    const { connectPhoneVoice } = await phone((command, args) => {
      if (command !== 'phone_voice') return {};
      if (args?.['path'] === '/orders') return new Promise((done) => (end = done));
      stops++;
      // The first one finds no reading. The recording arrives after it.
      if (stops > 1) end?.({ status: 409, body: '' });
      return { status: 204, search: false, stop: false, body: '' };
    });
    connectPhoneVoice(() => undefined);
    const reading = fetch('http://127.0.0.1:18796/orders', { method: 'POST' });
    const stop = await fetch('http://127.0.0.1:18796/orders/stop', { method: 'POST' });
    expect(stop.status).toBe(204);
    expect((await reading).status).toBe(409);
    expect(stops).toBe(2);
    // Nothing is being read now: once is enough.
    await fetch('http://127.0.0.1:18796/orders/stop', { method: 'POST' });
    expect(stops).toBe(3);
  });

  it('gives up on a reading that does not stop when the shared code does', async () => {
    const { connectPhoneVoice } = await phone((_, args) =>
      args?.['path'] === '/orders' ? new Promise(() => undefined) : { status: 204, body: '' },
    );
    connectPhoneVoice(() => undefined);
    void fetch('http://127.0.0.1:18796/orders', { method: 'POST' });
    const signal = AbortSignal.timeout(300);
    await fetch('http://127.0.0.1:18796/orders/stop', { method: 'POST', signal }).catch(() => 0);
    expect(signal.aborted).toBe(true);
  });

  it('an app with an older engine reads after Stop, as before', async () => {
    const { connectPhoneVoice } = await phone(answers());
    connectPhoneVoice(() => undefined);
    const ready = await fetch('http://127.0.0.1:18796/ready');
    expect(ready.headers.get('X-Dawa-Search')).toBe('1');
    expect(ready.headers.get('X-Dawa-Stop')).toBeNull();
  });

  it('leaves every other address to the network', async () => {
    const { connectPhoneVoice, calls } = await phone(answers());
    connectPhoneVoice(() => undefined);
    for (const url of ['https://reader.dawatill.app/v1', 'http://127.0.0.1:187960/ready'])
      expect(await (await fetch(url)).text()).toBe('from the internet');
    expect(calls).toHaveLength(0);
  });

  it('passes on "busy" and "replaced", which the shared code handles', async () => {
    for (const status of [429, 409]) {
      vi.resetModules();
      const { connectPhoneVoice } = await phone(answers({ phone_voice: { status, body: '' } }));
      connectPhoneVoice(() => undefined);
      expect((await fetch('http://127.0.0.1:18796/orders', { method: 'POST' })).status).toBe(
        status,
      );
    }
  });

  it.each([
    ['phone_voice_problem', 'busyPhone', 'Close other apps'],
    ['phone_voice_microphone', 'microphone', 'Allow the microphone'],
    ['phone_voice', 'stopped', 'Voice sale stopped'],
  ])('says why it cannot listen (%s: %s)', async (command, reason, words) => {
    const { connectPhoneVoice } = await phone(answers({ [command]: { reason } }));
    const problem = vi.fn();
    const disconnect = connectPhoneVoice(problem);
    const { nativeReady } = await import('./voice-engine.js');
    expect(await nativeReady()).toBe(false);
    expect(problem).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(words));
    // The Sell screen is closed: nobody is told any more.
    disconnect();
    await nativeReady();
    expect(problem).toHaveBeenCalledTimes(1);
  });

  it('an engine that never answers does not hold the page', async () => {
    const { connectPhoneVoice } = await phone(
      answers({ phone_voice: new Promise(() => undefined) }),
    );
    connectPhoneVoice(() => undefined);
    await expect(
      fetch('http://127.0.0.1:18796/orders', { method: 'POST', signal: AbortSignal.timeout(10) }),
    ).rejects.toThrow('This phone took too long to read that.');
  });

  it('an engine that is not ready is a problem of the phone, not a missing model file', async () => {
    const { connectPhoneVoice } = await phone(answers({ phone_voice: { status: 503, body: '' } }));
    const problem = vi.fn();
    connectPhoneVoice(problem);
    const { nativeReady } = await import('./voice-engine.js');
    expect(await nativeReady()).toBe(false);
    expect(problem).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Voice sale stopped'));
  });

  it('an engine that stops while it reads gives a sentence, not a code', async () => {
    const { connectPhoneVoice } = await phone(answers({ phone_voice: { reason: 'stopped' } }));
    connectPhoneVoice(() => undefined);
    await expect(fetch('http://127.0.0.1:18796/orders', { method: 'POST' })).rejects.toThrow(
      'Close other apps, then try again.',
    );
  });
});

describe('the switch for this phone', () => {
  it('is off until someone turns it on, and can be turned off again', async () => {
    const { phoneVoiceOn, setPhoneVoice } = await phone(answers());
    expect(phoneVoiceOn()).toBe(false);
    setPhoneVoice(true);
    expect(phoneVoiceOn()).toBe(true);
    setPhoneVoice(false);
    expect(phoneVoiceOn()).toBe(false);
  });

  const clock = (seconds: number) => {
    let at = 0;
    return () => (at += seconds * 1000);
  };

  it('tries the engine first, without the microphone, and says how long an order takes', async () => {
    const { checkPhoneVoice, calls } = await phone(answers());
    expect(await checkPhoneVoice(undefined, clock(6))).toEqual({ seconds: 6 });
    expect(calls.map((c) => c.command)).toEqual([
      'phone_voice_problem',
      'phone_voice',
      'phone_voice',
    ]);
    // 8.72 seconds of silence, the length every short order is filled up to.
    expect(atob(calls[1]?.args?.['data'] as string)).toHaveLength(139520 * 2);
  });

  it('refuses a phone that is too small, too slow or has no engine', async () => {
    const small = await phone(answers({ phone_voice_problem: { reason: 'smallPhone' } }));
    await expect(small.checkPhoneVoice()).rejects.toThrow('at least 3 GB of memory');
    vi.resetModules();
    const slow = await phone(answers());
    await expect(slow.checkPhoneVoice(undefined, clock(45))).rejects.toThrow('about 45 seconds');
    vi.resetModules();
    const broken = await phone(answers({ phone_voice: { status: 503, body: '' } }));
    await expect(broken.checkPhoneVoice()).rejects.toThrow('Voice sale stopped');
  });

  it('stops waiting for a phone that is far too slow, and when nobody waits any more', async () => {
    const stuck = await phone(answers({ phone_voice: new Promise(() => undefined) }));
    await expect(stuck.checkPhoneVoice(undefined, undefined, 10)).rejects.toThrow('too slow');
    vi.resetModules();
    const closed = await phone(answers());
    await expect(closed.checkPhoneVoice(() => false)).rejects.toThrow('Closed');
    expect(closed.calls.filter((c) => c.command === 'phone_voice')).toHaveLength(1);
    vi.resetModules();
    const busy = await phone(answers({ phone_voice: { status: 429, body: '' } }));
    await expect(busy.checkPhoneVoice()).rejects.toThrow('still finishing');
  });
});

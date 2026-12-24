import { afterEach, describe, expect, it } from 'vitest';
import { speechWindow, audioFrames } from './voice-engine.js';
it('trims quiet edges and retains both orders and the pause between them', () => {
  const pcm = new Float32Array(160000);
  pcm.fill(0.02, 32000, 40000);
  pcm.fill(0.04, 112000, 128000);
  const speech = speechWindow(pcm);
  expect(speech.length).toBe(107200);
  expect(speech[5600]).toBeCloseTo(0.02);
  expect(speech[speech.length - 5601]).toBeCloseTo(0.04);
  expect(audioFrames(27000)).toBe(160);
  expect(audioFrames(16000 * 60)).toBe(1500);
});

import { vi } from 'vitest';
import { nativeReady, readAhead, recognize } from './voice-engine.js';
it('checks the native helper and keeps audio on the loopback endpoint', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(new Response('dawa-native-1'))
    .mockResolvedValueOnce(Response.json({ text: 'Two tablets of Panadol' }));
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      decodeAudioData() {
        return Promise.resolve({ getChannelData: () => new Float32Array(16000).fill(0.1) });
      }
    },
  );
  try {
    expect(await nativeReady()).toBe(true);
    expect(await recognize(new Blob(), true)).toBe('Two tablets of Panadol');
    expect(fetcher).toHaveBeenLastCalledWith(
      'http://127.0.0.1:18796/orders',
      expect.objectContaining({
        method: 'POST',
        body: expect.any(Int16Array),
        redirect: 'error',
        credentials: 'omit',
      }),
    );
    fetcher.mockResolvedValueOnce(new Response('other'));
    expect(await nativeReady()).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('when the engine still reads an earlier recording', () => {
  const setUp = (answers: () => Response) => {
    const post = vi.fn(async (_url: string, _init: RequestInit) => answers());
    vi.useFakeTimers();
    vi.stubGlobal('fetch', post);
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData = async () => ({ getChannelData: () => new Float32Array(16000).fill(0.1) });
      },
    );
    return post;
  };
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it('waits and then reads the new one', async () => {
    let busy = 3;
    const post = setUp(() =>
      busy-- > 0 ? new Response('', { status: 429 }) : Response.json({ text: 'Panadol' }),
    );
    const read = recognize(new Blob(), true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await read).toBe('Panadol');
    expect(post).toHaveBeenCalledTimes(4);
  });
  it('says so when it takes more than a minute', async () => {
    const post = setUp(() => new Response('', { status: 429 }));
    const read = recognize(new Blob(), true).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(59000);
    const asked = post.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await read).toBe('Voice engine is busy. Try again.');
    expect(asked).toBeGreaterThan(100);
    const after = post.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(post).toHaveBeenCalledTimes(after);
  });
  it('stops waiting when the recording is no longer wanted', async () => {
    const post = setUp(() => new Response('', { status: 429 }));
    let active = true;
    const read = recoverNative(new Blob(), new Map(), () => active).catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(700);
    active = false;
    await vi.advanceTimersByTimeAsync(700);
    const asked = post.mock.calls.length;
    expect(asked).toBeGreaterThan(0);
    await read;
    await vi.advanceTimersByTimeAsync(5000);
    expect(post).toHaveBeenCalledTimes(asked);
  });
});

it('reuses native samples only for a retry of the same recording', async () => {
  const decode = vi.fn(async () => ({ getChannelData: () => new Float32Array(16000).fill(0.1) }));
  const post = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ text: 'Panadol' }),
  );
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      decodeAudioData = decode;
    },
  );
  vi.stubGlobal('fetch', post);
  try {
    const clip = new Blob(['first']);
    await recognize(clip, true);
    await recognize(clip, true, true);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[1]?.[1].body).toBe(post.mock.calls[0]?.[1].body);
    await recognize(new Blob(['second']), true, true);
    expect(decode).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[2]?.[1].body).not.toBe(post.mock.calls[0]?.[1].body);
  } finally {
    vi.unstubAllGlobals();
  }
});

import { recoverNative } from './voice-engine.js';
it('preserves uncertain first readings without repeating the original request when retries fail', async () => {
  const post = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ text: 'Two tablets of unknown 500 mg' }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', post);
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      async decodeAudioData() {
        return { getChannelData: () => new Float32Array(16000).fill(0.1) };
      }
    },
  );
  try {
    const result = await recoverNative(new Blob(['test']), new Map(), () => true);
    expect(result.recheckFailed).toBe(true);
    expect(result.retry).toBe(true);
    expect(result.lines[0]).toMatchObject({
      qty: 2,
      unit: 'tablet',
      strength: '500 mg',
      choices: [],
    });
    expect(post).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

import { rereadSwitch, withRoom } from './voice-engine.js';
import type { PosProductRecord } from './RetailPos.js';
describe('rechecks on the helper', () => {
  const stock = new Map<string, PosProductRecord>(
    ['Sildenafil', 'Losartan'].map((name) => [
      name,
      {
        id: name,
        brandName: name,
        genericId: null,
        genericName: '',
        synonyms: [],
        strengthValue: '50',
        strengthUnit: 'mg',
        dosageForm: 'Tablet',
        regClass: 'OTC',
        units: [
          { name: 'tablet', level: 'tablet', baseQty: 1, splittable: true, sellPriceUgx: 50 },
        ],
        barcodes: [],
        batches: [],
        totalSellableBase: 20,
      },
    ]),
  );
  const heard = 'sedan awful 50 mg, six tablets.';
  type Call = { path: string; body: unknown };
  // Answers like the helper. The best path names the first product the page asked about.
  function helper(search: string | null, status = 200, saved?: string, text = heard) {
    const calls: Call[] = [];
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => (key === rereadSwitch ? (saved ?? null) : null),
    });
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData() {
          return Promise.resolve({ getChannelData: () => new Float32Array(16000).fill(0.1) });
        }
      },
    );
    vi.stubGlobal('fetch', (url: string, init: RequestInit = {}) => {
      const path = url.replace('http://127.0.0.1:18796', '');
      const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
      calls.push({ path, body });
      if (path === '/ready')
        return Promise.resolve(
          new Response('dawa-native-1', { headers: search ? { 'X-Dawa-Search': search } : {} }),
        );
      if (path !== '/orders/search') return Promise.resolve(Response.json({ text, take: 7 }));
      if (status !== 200) return Promise.resolve(new Response('', { status }));
      const { programs } = body as { programs: { t: string[] }[][] };
      return Promise.resolve(
        Response.json({
          paths: [
            { a: -6, t: -6, p: programs.length - 1, k: [0, 0] },
            { a: -5, t: -5, p: 0, k: programs[0]?.map(() => 0) },
          ],
        }),
      );
    });
    return calls;
  }
  const paths = (calls: Call[]) => calls.map((c) => c.path);
  afterEach(() => vi.unstubAllGlobals());

  it('scores a doubtful order against the same recording without sending it again', async () => {
    const calls = helper('1');
    expect(await nativeReady()).toBe(true);
    const result = await recoverNative(new Blob(), stock, () => true);
    expect(paths(calls)).toEqual(['/ready', '/orders', '/orders/search']);
    expect(calls[2]?.body).toMatchObject({ take: 7, before: '', end: true });
    expect(result).toMatchObject({ recheckFailed: false, retry: false, transcript: heard });
    expect(result.lines[0]).toMatchObject({ qty: 6, unit: 'tablet', ambiguous: true });
    expect(result.lines[0]?.choices[0]?.id).toBe('Sildenafil');
  });
  it('keeps the previous path for a helper without rechecks', async () => {
    const calls = helper(null);
    expect(await nativeReady()).toBe(true);
    await recoverNative(new Blob(), stock, () => true);
    expect(paths(calls)).not.toContain('/orders/search');
    expect(paths(calls)).toContain('/orders');
  });
  it('keeps the previous path when rechecks are switched off', async () => {
    const calls = helper('1', 200, 'off');
    expect(await nativeReady()).toBe(true);
    await recoverNative(new Blob(), stock, () => true);
    expect(paths(calls)).not.toContain('/orders/search');
  });
  it('keeps the first reading and asks for a check when the recording was replaced', async () => {
    helper('1', 409);
    await nativeReady();
    const result = await recoverNative(new Blob(), stock, () => true);
    expect(result).toMatchObject({ recheckFailed: true, retry: true });
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatchObject({ qty: 6, unit: 'tablet', strength: '50 mg' });
  });
  it('gives a short recording room so that one order is not written several times', async () => {
    const calls = helper('1');
    await nativeReady();
    await recoverNative(new Blob(), stock, () => true);
    const sent = calls[1]?.body as Int16Array;
    expect(sent.length).toBe(139520);
    expect(sent[15999]).not.toBe(0);
    expect(sent.subarray(16000).every((v) => v === 0)).toBe(true);
    const long = new Int16Array(16000 * 12);
    expect(withRoom(long)).toBe(long);
    expect(withRoom(long, true).length).toBe(16000 * 17);
  });
  it('says so when there was talk but no order', async () => {
    helper('1', 200, undefined, 'Good morning, how are you today?');
    await nativeReady();
    await expect(recoverNative(new Blob(), stock, () => true)).rejects.toThrow('No orders heard');
  });
  it('stops without a result once the take is cancelled', async () => {
    helper('1');
    await nativeReady();
    await expect(recoverNative(new Blob(), stock, () => false)).rejects.toThrow('cancelled');
  });
});

describe('reading a long recording ahead', () => {
  const second = 16000;
  const names = ['Losartan', 'Metformin', 'Amlodipine', 'Furosemide'];
  const products = new Map(
    names.map((name) => [
      name,
      {
        id: name,
        brandName: name + ' 50mg',
        genericId: null,
        genericName: '',
        synonyms: [],
        strengthValue: '50',
        strengthUnit: 'mg',
        dosageForm: 'Tablet',
        regClass: 'OTC' as const,
        units: [
          { name: 'Tablet', level: 'Tablet', baseQty: 1, splittable: true, sellPriceUgx: 50 },
        ],
        barcodes: [],
        batches: [],
        totalSellableBase: 20,
      },
    ]),
  );
  // Four orders of ten seconds. The blob's size stands for the seconds recorded.
  const setUp = async (fail = false) => {
    const calls: string[] = [];
    let part = 0;
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal(
      'OfflineAudioContext',
      class {
        decodeAudioData(data: ArrayBuffer) {
          const pcm = new Float32Array(data.byteLength * second);
          for (let i = 0; i < pcm.length; i++)
            if (i % (second * 10) < second * 9.3) pcm[i] = i % 2 ? 0.1 : -0.1;
          return Promise.resolve({ getChannelData: () => pcm });
        }
      },
    );
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      const path = url.split('18796')[1] ?? '';
      if (path === '/ready')
        return Promise.resolve(
          new Response('dawa-native-1', { headers: { 'X-Dawa-Search': '1' } }),
        );
      calls.push(path);
      if (path === '/orders/time') {
        const { before } = JSON.parse(String(init?.body)) as { before: string };
        return Promise.resolve(
          Response.json({ at: (before.match(/mg/g)?.length ?? 0) * 10 - 0.5 }),
        );
      }
      if (fail && calls.length === 1) return Promise.resolve(new Response('', { status: 500 }));
      const heard = part++ % 2 ? names.slice(2) : names.slice(0, 3);
      return Promise.resolve(
        Response.json({
          take: part,
          text: heard.map((n) => `Two tablets of ${n} 50 mg.`).join(' '),
        }),
      );
    });
    expect(await nativeReady()).toBe(true);
    return calls;
  };
  const recorded = (seconds: number) => new Blob([new Uint8Array(seconds)]);
  const settled = () => new Promise((done) => setTimeout(done, 50));
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('leaves only the end to be read after Stop', async () => {
    const calls = await setUp();
    const ahead = readAhead(products, () => true);
    ahead.heard(recorded(10), 10);
    await settled();
    expect(calls).toEqual([]);
    ahead.heard(recorded(31), 31);
    await settled();
    expect(calls).toEqual(['/orders', '/orders/time']);
    const { lines } = await ahead.finish(recorded(40));
    expect(calls).toEqual(['/orders', '/orders/time', '/orders']);
    expect(lines.map((l) => l.choices[0]?.id)).toEqual(names);
  });
  it('reads a short recording after Stop, as before', async () => {
    const calls = await setUp();
    const ahead = readAhead(products, () => true);
    ahead.heard(recorded(20), 20);
    const { lines } = await ahead.finish(recorded(20));
    expect(calls).toEqual(['/orders']);
    expect(lines).toHaveLength(3);
  });
  it('reads everything after Stop when reading ahead failed', async () => {
    const calls = await setUp(true);
    const ahead = readAhead(products, () => true);
    ahead.heard(recorded(31), 31);
    await settled();
    expect(calls).toEqual(['/orders']);
    const { lines } = await ahead.finish(recorded(40));
    expect(calls.slice(1)).toEqual(['/orders', '/orders/time', '/orders']);
    expect(lines.map((l) => l.choices[0]?.id)).toEqual(names);
  });
  describe('in a pause', () => {
    // As above, but the text has one order for every ten seconds that were sent.
    const setUpPauses = async (stoppable = true) => {
      await setUp();
      const calls: string[] = [];
      const held: (() => void)[] = [];
      let hold = false;
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        const path = url.split('18796')[1] ?? '';
        if (path === '/ready')
          return new Response('dawa-native-1', {
            headers: { 'X-Dawa-Search': '1', ...(stoppable ? { 'X-Dawa-Stop': '1' } : {}) },
          });
        calls.push(path);
        if (path === '/orders/stop') {
          held.splice(0).forEach((go) => go());
          return new Response(null, { status: 204 });
        }
        if (hold) {
          hold = false;
          await new Promise<void>((go) => held.push(go));
          return new Response('', { status: 409 });
        }
        const orders = Math.round((init?.body as Int16Array).length / second / 10);
        return Response.json({
          take: calls.length,
          text: names
            .slice(0, orders)
            .map((n) => `Two tablets of ${n} 50 mg.`)
            .join(' '),
        });
      });
      expect(await nativeReady()).toBe(true);
      return { calls, holdNext: () => (hold = true) };
    };
    it('has the list ready at Stop when nothing more was said', async () => {
      const { calls } = await setUpPauses();
      const ahead = readAhead(products, () => true);
      ahead.heard(recorded(20), 20, true);
      await settled();
      expect(calls).toEqual(['/orders']);
      const { lines } = await ahead.finish(recorded(20));
      expect(calls).toEqual(['/orders']);
      expect(lines.map((l) => l.choices[0]?.id)).toEqual(names.slice(0, 2));
    });
    it('reads everything again when more was said, with each order once', async () => {
      const { calls } = await setUpPauses();
      const ahead = readAhead(products, () => true);
      ahead.heard(recorded(10), 10, true);
      await settled();
      ahead.heard(recorded(20), 20, true);
      await settled();
      const { lines } = await ahead.finish(recorded(28));
      expect(calls).toEqual(['/orders', '/orders', '/orders']);
      expect(lines.map((l) => l.choices[0]?.id)).toEqual(names.slice(0, 3));
    });
    it('does not wait for a reading that is no longer needed', async () => {
      const { calls, holdNext } = await setUpPauses();
      const ahead = readAhead(products, () => true);
      holdNext();
      ahead.heard(recorded(10), 10, true);
      await settled();
      const { lines, recheckFailed } = await ahead.finish(recorded(20));
      expect(calls).toEqual(['/orders', '/orders/stop', '/orders']);
      expect(lines.map((l) => l.choices[0]?.id)).toEqual(names.slice(0, 2));
      expect(recheckFailed).toBe(false);
    });
    it('waits for Stop with a helper that cannot drop a reading', async () => {
      const { calls } = await setUpPauses(false);
      const ahead = readAhead(products, () => true);
      ahead.heard(recorded(10), 10, true);
      await settled();
      expect(calls).toEqual([]);
      const { lines } = await ahead.finish(recorded(10));
      expect(calls).toEqual(['/orders']);
      expect(lines).toHaveLength(1);
    });
  });
  it('sends nothing more once the take was cancelled', async () => {
    const calls = await setUp();
    let active = true;
    const ahead = readAhead(products, () => active);
    active = false;
    ahead.heard(recorded(31), 31);
    await settled();
    expect(calls).toEqual([]);
    await expect(ahead.finish(recorded(40))).rejects.toThrow('Recording cancelled');
  });
});

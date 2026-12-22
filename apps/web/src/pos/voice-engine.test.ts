import { it, expect } from 'vitest';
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
import { nativeReady, recognize } from './voice-engine.js';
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

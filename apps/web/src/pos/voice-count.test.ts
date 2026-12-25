import { afterEach, expect, it, vi } from 'vitest';
import { readCount } from './voice-count.js';

const tone = Float32Array.from({ length: 16000 }, (_, i) => Math.sin(i / 5) / 2);
const signal = () => new AbortController().signal;
const engine = (answer: () => Response) =>
  vi.fn((url: string, _init?: RequestInit) =>
    Promise.resolve(url.endsWith('/ready') ? new Response('dawa-native-1') : answer()),
  );
afterEach(() => vi.unstubAllGlobals());

it('reads a count in the engine mode that leaves orders alone', async () => {
  const fetch = engine(() => Response.json({ text: ' Paracetamol 500 mg ' }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCount(tone, signal())).toEqual({
    heard: 'Paracetamol 500 mg',
    words: 'paracetamol five hundred mg',
  });
  const [url, init] = fetch.mock.calls[1] ?? [];
  expect(url).toBe('http://127.0.0.1:18796/orders/hint');
  const hint = new Headers(init?.headers).get('X-Dawa-Hint') ?? '';
  expect(hint).toMatch(/^[A-Za-z .,-]{1,200}$/);
});
it('leaves the take to the small model when the engine is missing or fails', async () => {
  vi.stubGlobal('fetch', () => Promise.reject(new TypeError('refused')));
  expect(await readCount(tone, signal())).toBeNull();
  vi.stubGlobal(
    'fetch',
    engine(() => new Response('', { status: 500 })),
  );
  expect(await readCount(tone, signal())).toBeNull();
});
it('does not read silence', async () => {
  vi.stubGlobal(
    'fetch',
    engine(() => Response.json({ text: 'Stock count.' })),
  );
  await expect(readCount(new Float32Array(16000), signal())).rejects.toThrow('No clear speech');
});
it('stops when the dialog was closed', async () => {
  const closed = new AbortController();
  vi.stubGlobal(
    'fetch',
    engine(() => {
      closed.abort();
      return Response.json({ text: 'Late' });
    }),
  );
  await expect(readCount(tone, closed.signal)).rejects.toThrow();
});

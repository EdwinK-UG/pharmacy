import { afterEach, expect, it, vi } from 'vitest';

type Chunk = { pcm: Float32Array; used: number };

afterEach(() => vi.unstubAllGlobals());

it('downmixes and resamples WebView frames, and stops after 30 seconds of PCM', async () => {
  const chunks: Chunk[] = [];
  const done = vi.fn();
  type Processor = { process(inputs: Float32Array[][]): boolean };
  let processor!: new () => Processor;
  vi.stubGlobal('sampleRate', 48_000);
  vi.stubGlobal(
    'AudioWorkletProcessor',
    class {
      port = {
        onmessage: null,
        postMessage(message: Chunk | { done: true }) {
          if ('done' in message) done();
          else chunks.push(message);
        },
      };
    },
  );
  vi.stubGlobal('registerProcessor', (_name: string, ctor: new () => Processor) => {
    processor = ctor;
  });
  await import('./pcm-worklet.js');
  const worklet = new processor();
  const left = new Float32Array(48_000).fill(0.5);
  const right = new Float32Array(48_000).fill(0.25);
  for (let second = 0; second < 29; second += 1) {
    expect(worklet.process([[left, right]])).toBe(true);
  }
  expect(worklet.process([[left, right]])).toBe(false);
  expect(done).toHaveBeenCalledOnce();
  expect(chunks.reduce((total, chunk) => total + chunk.used, 0)).toBe(480_000);
  expect(chunks[0]?.pcm[0]).toBeCloseTo(0.375);
});

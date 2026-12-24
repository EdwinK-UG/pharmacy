import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { onPauses } from './voice-pause.js';
import { saidMore } from './voice-reread.js';

let loud = 0;
const closed = vi.fn(() => Promise.resolve());
beforeEach(() => {
  loud = 0;
  closed.mockClear();
  vi.useFakeTimers();
  vi.stubGlobal(
    'AudioContext',
    class {
      close = closed;
      createAnalyser() {
        return {
          fftSize: 0,
          getFloatTimeDomainData: (wave: Float32Array) => wave.fill(loud),
        };
      }
      createMediaStreamSource() {
        return { connect: () => undefined };
      }
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const sound = (level: number, ms: number) => {
  loud = level;
  vi.advanceTimersByTime(ms);
};
const stream = {} as MediaStream;

it('calls once in each pause, and not between words', () => {
  const paused = vi.fn(),
    stop = onPauses(stream, paused);
  sound(0, 1000);
  expect(paused).not.toHaveBeenCalled();
  sound(0.1, 1000);
  sound(0, 250);
  sound(0.1, 1000);
  expect(paused).not.toHaveBeenCalled();
  sound(0, 3000);
  expect(paused).toHaveBeenCalledTimes(1);
  sound(0.1, 1000);
  sound(0, 500);
  expect(paused).toHaveBeenCalledTimes(2);
  stop();
  expect(closed).toHaveBeenCalledTimes(1);
  sound(0.1, 1000);
  sound(0, 1000);
  expect(paused).toHaveBeenCalledTimes(2);
});
it('hears a pause over a fan', () => {
  const paused = vi.fn();
  onPauses(stream, paused);
  sound(0.01, 600);
  sound(0.2, 1500);
  sound(0.01, 600);
  expect(paused).toHaveBeenCalledTimes(1);
});
it('does not take a click for an order', () => {
  const paused = vi.fn();
  onPauses(stream, paused);
  sound(0.1, 1000);
  sound(0, 1000);
  sound(0.1, 100);
  sound(0, 1000);
  expect(paused).toHaveBeenCalledTimes(1);
});
it('leaves the reading to Stop where sound cannot be measured', () => {
  vi.stubGlobal('AudioContext', undefined);
  const paused = vi.fn(),
    stop = onPauses(stream, paused);
  sound(0.1, 1000);
  sound(0, 1000);
  expect(paused).not.toHaveBeenCalled();
  expect(stop).not.toThrow();
});

it('knows a word after a pause from the click of the space bar', () => {
  const rate = 16000;
  // Two seconds of speech and one of silence, then something of the given length, then silence.
  const take = (ms: number) => {
    const pcm = new Int16Array(rate * 4);
    pcm.fill(3000, 0, rate * 2);
    pcm.fill(3000, rate * 3, rate * 3 + (rate / 1000) * ms);
    return pcm;
  };
  expect(saidMore(take(0), rate * 2.5)).toBe(false);
  expect(saidMore(take(100), rate * 2.5)).toBe(false);
  expect(saidMore(take(250), rate * 2.5)).toBe(true);
});
it('never takes another order for silence', () => {
  const rate = 16000;
  // Someone who hardly pauses, a noisy room, and an order that is said more quietly at the end.
  for (const [speech, room, more] of [
    [3000, 0, 3000],
    [3000, 900, 3000],
    [3000, 100, 800],
    [12000, 30, 700],
  ] as const) {
    const pcm = new Int16Array(rate * 13).map((_, i) => {
      const at = i / rate;
      const level = at < 10 ? speech : at < 10.5 ? room : at < 12.5 ? more : room;
      return i % 2 ? level : -level;
    });
    expect(saidMore(pcm, rate * 10.4)).toBe(true);
    expect(saidMore(pcm.slice(0, rate * 10.5), rate * 10.4)).toBe(false);
  }
});

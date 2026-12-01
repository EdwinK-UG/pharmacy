import { beforeEach, describe, expect, it, vi } from 'vitest';
import { afterFirstScreen, markAuthSettled, resetStartupForTests } from './startup.js';

/** An idle scheduler the test drives by hand. */
function manualIdle() {
  const queue: Array<() => void> = [];
  const cancelled: number[] = [];
  return {
    schedule: (run: () => void) => {
      const i = queue.push(run) - 1;
      return () => void cancelled.push(i);
    },
    flush: () => {
      for (const run of queue.splice(0)) run();
    },
    cancelled,
    size: () => queue.length,
  };
}

describe('afterFirstScreen', () => {
  beforeEach(() => resetStartupForTests());

  it('does nothing until the first screen has settled, then waits for idle', () => {
    const idle = manualIdle();
    const work = vi.fn();
    afterFirstScreen(work, 1_000, idle.schedule);
    expect(idle.size()).toBe(0);
    markAuthSettled();
    expect(work).not.toHaveBeenCalled();
    expect(idle.size()).toBe(1);
    idle.flush();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('schedules at once when the first screen settled before the call', () => {
    const idle = manualIdle();
    const work = vi.fn();
    markAuthSettled();
    afterFirstScreen(work, 1_000, idle.schedule);
    idle.flush();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('runs once however often auth settles', () => {
    const idle = manualIdle();
    const work = vi.fn();
    afterFirstScreen(work, 1_000, idle.schedule);
    markAuthSettled();
    markAuthSettled();
    idle.flush();
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('cancelled before the screen settles, it never runs', () => {
    const idle = manualIdle();
    const work = vi.fn();
    const cancel = afterFirstScreen(work, 1_000, idle.schedule);
    cancel();
    markAuthSettled();
    idle.flush();
    expect(work).not.toHaveBeenCalled();
  });

  it('cancelled while waiting for idle, it never runs', () => {
    const idle = manualIdle();
    const work = vi.fn();
    const cancel = afterFirstScreen(work, 1_000, idle.schedule);
    markAuthSettled();
    cancel();
    expect(idle.cancelled).toEqual([0]);
  });
});

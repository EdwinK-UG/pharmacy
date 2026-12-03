/**
 * Start-up ordering for background work that must not delay the first screen.
 *
 * The sign-in screen needs a handful of small queries on the one SQLite worker. Work that reads
 * the whole catalogue (the POS catalogue and search index) queues six large reads on that same
 * worker and decodes their rows on the main thread, so started at once it pushed the sign-in
 * screen from ~0.3 s to ~2 s on the 20,000-product pharmacy (perf cold start, PLAN §4.1). It
 * therefore waits for `markAuthSettled()` (the auth provider has decided which screen to show and
 * has queued that screen's own reads) and then for an idle moment: the load still overlaps the
 * PIN entry, but behind the screen rather than in front of it.
 */

import { perfMark } from '../perf-marks.js';

let settled = false;
const waiting = new Set<() => void>();

/** The auth provider knows which screen to show (sign-in, first run, restore or error). */
export function markAuthSettled(): void {
  if (settled) return;
  settled = true;
  perfMark('auth-settled');
  for (const run of [...waiting]) run();
  waiting.clear();
}

/** Test hook: forget that auth settled. */
export function resetStartupForTests(): void {
  settled = false;
  waiting.clear();
}

type IdleScheduler = (run: () => void, timeoutMs: number) => () => void;

const browserIdle: IdleScheduler = (run, timeoutMs) => {
  const w = window as unknown as {
    requestIdleCallback?: (cb: () => void, o: { timeout: number }) => number;
    cancelIdleCallback?: (h: number) => void;
  };
  if (typeof w.requestIdleCallback === 'function') {
    const h = w.requestIdleCallback(run, { timeout: timeoutMs });
    return () => w.cancelIdleCallback?.(h);
  }
  const t = window.setTimeout(run, 50);
  return () => window.clearTimeout(t);
};

/**
 * Runs `work` once auth has settled and the main thread is idle (at the latest `timeoutMs` after
 * that). Returns a cancel function. Safe to call before or after `markAuthSettled`.
 */
export function afterFirstScreen(
  work: () => void,
  timeoutMs = 1_000,
  idle: IdleScheduler = browserIdle,
): () => void {
  let cancelIdle: (() => void) | null = null;
  let cancelled = false;
  const go = () => {
    waiting.delete(go);
    if (cancelled) return;
    cancelIdle = idle(work, timeoutMs);
  };
  if (settled) go();
  else waiting.add(go);
  return () => {
    cancelled = true;
    waiting.delete(go);
    cancelIdle?.();
  };
}

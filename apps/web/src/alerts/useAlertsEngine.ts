import { useCallback, useEffect, useRef, useState } from 'react';
import { runAlertsCycle, type AlertsCycleMode, type AlertsCycleResult } from './engine.js';

const INTERVAL_MS = 10 * 60_000;

export interface AlertsEngineState {
  unread: number;
  lastRun: AlertsCycleResult | null;
  error: string | null;
  running: boolean;
  /** Bumps after every pass so open views reload. */
  version: number;
  runNow: () => Promise<void>;
}

/**
 * Keeps alerts current without anyone pressing a button: at start-up, whenever the catalogue or
 * stock changes (`trigger`), every ten minutes (expiry is time-based), and when the device comes
 * back online (queued e-mail is delivered then).
 *
 * A `trigger` change (a sale, mostly) looks only at what changed since the last pass; the timer,
 * reconnecting and `runNow` look at everything. A pass that found nothing to do changes no state,
 * so nothing re-renders after an ordinary sale.
 */
export function useAlertsEngine(
  trigger: number,
  enabled: boolean,
  /** Who is signed in (null while locked): unread counts are per person, so re-count on change. */
  signedInUserId: string | null = null,
): AlertsEngineState {
  const [state, setState] = useState<Omit<AlertsEngineState, 'runNow'>>({
    unread: 0,
    lastRun: null,
    error: null,
    running: false,
    version: 0,
  });
  const mounted = useRef(true);
  /** Full passes started and not yet finished: "running" shows until the last one is done. */
  const fullPending = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const run = useCallback(
    async (mode: AlertsCycleMode) => {
      if (!enabled) return;
      if (mode === 'full') {
        fullPending.current += 1;
        setState((s) => ({ ...s, running: true }));
      }
      // A quiet pass that ends while a full one waits behind it must not clear "running".
      const stillRunning = () => {
        if (mode === 'full') fullPending.current -= 1;
        return fullPending.current > 0;
      };
      try {
        const lastRun = await runAlertsCycle(mode);
        const running = stillRunning();
        if (!mounted.current) return;
        if (!lastRun.changed) {
          setState((s) => (s.running !== running || s.error ? { ...s, running, error: null } : s));
          return;
        }
        setState((s) => ({
          unread: lastRun.unread,
          lastRun,
          error: null,
          running,
          version: s.version + 1,
        }));
      } catch (err) {
        const running = stillRunning();
        if (mounted.current) {
          setState((s) => ({
            ...s,
            running,
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      }
    },
    [enabled],
  );
  const runNow = useCallback(() => run('full'), [run]);

  // The first pass after start-up has no last pass to start from, so it is a full one.
  useEffect(() => {
    const t = window.setTimeout(() => void run('since-last'), 300);
    return () => window.clearTimeout(t);
  }, [run, trigger, signedInUserId]);

  useEffect(() => {
    const id = window.setInterval(() => void runNow(), INTERVAL_MS);
    const online = () => void runNow();
    window.addEventListener('online', online);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('online', online);
    };
  }, [runNow]);

  return { ...state, runNow };
}

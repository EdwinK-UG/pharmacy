import { useCallback, useEffect, useRef, useState } from 'react';
import { runAlertsCycle, type AlertsCycleResult } from './engine.js';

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
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const runNow = useCallback(async () => {
    if (!enabled) return;
    setState((s) => ({ ...s, running: true }));
    try {
      const lastRun = await runAlertsCycle();
      if (mounted.current) {
        setState((s) => ({
          unread: lastRun.unread,
          lastRun,
          error: null,
          running: false,
          version: s.version + 1,
        }));
      }
    } catch (err) {
      if (mounted.current) {
        setState((s) => ({
          ...s,
          running: false,
          error: err instanceof Error ? err.message : String(err),
        }));
      }
    }
  }, [enabled]);

  useEffect(() => {
    const t = window.setTimeout(() => void runNow(), 300);
    return () => window.clearTimeout(t);
  }, [runNow, trigger, signedInUserId]);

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

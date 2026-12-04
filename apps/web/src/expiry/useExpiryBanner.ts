import { bannerToday, loadExpiryBanner, type ExpiryBannerState } from '@dawa/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { getAppLedger } from '../db/client.js';

/** The first read waits a moment so it never competes with the sign-in and the first search. */
const FIRST_LOAD_DELAY_MS = 1_500;
/** After a stock change, wait for the burst to settle (a sale, a GRN) before reading again. */
const SETTLE_MS = 400;
/** Cheap check (no database): has the Kampala date changed since the banner was computed? */
const DAY_CHECK_MS = 60_000;

export interface ExpiryBannerHandle {
  state: ExpiryBannerState | null;
  error: string | null;
  refresh: () => Promise<void>;
}

/**
 * The expiry banner's data (EX1). It is NOT recomputed on render: it is read from the projections
 * (one indexed query, see `loadExpiryBanner`) when the app starts, when stock or the catalogue
 * changes (`trigger`), after someone answers it, and when the date changes in Africa/Kampala
 * (a batch moves to a more urgent tier overnight).
 */
export function useExpiryBanner(trigger: number, enabled: boolean): ExpiryBannerHandle {
  const [state, setState] = useState<ExpiryBannerState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const stateRef = useRef<ExpiryBannerState | null>(null);
  const loading = useRef<Promise<void> | null>(null);
  const again = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!enabled) return;
    // One read at a time; a request that arrives during a read asks for one more after it.
    if (loading.current) {
      again.current = true;
      return loading.current;
    }
    const run = (async () => {
      do {
        again.current = false;
        try {
          const { db } = await getAppLedger();
          const next = await loadExpiryBanner(db, { asOfDateIso: bannerToday() });
          stateRef.current = next;
          if (alive.current) {
            setState(next);
            setError(null);
          }
        } catch (err) {
          if (alive.current) setError(err instanceof Error ? err.message : String(err));
        }
      } while (again.current);
    })();
    loading.current = run;
    try {
      await run;
    } finally {
      loading.current = null;
    }
  }, [enabled]);

  const first = useRef(true);
  useEffect(() => {
    if (!enabled) return;
    const delay = first.current ? FIRST_LOAD_DELAY_MS : SETTLE_MS;
    first.current = false;
    const t = window.setTimeout(() => void refresh(), delay);
    return () => window.clearTimeout(t);
  }, [enabled, refresh, trigger]);

  useEffect(() => {
    if (!enabled) return;
    const check = () => {
      const seen = stateRef.current?.asOfDateIso;
      if (seen && seen !== bannerToday()) void refresh();
    };
    const id = window.setInterval(check, DAY_CHECK_MS);
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', check);
    };
  }, [enabled, refresh]);

  return { state, error, refresh };
}

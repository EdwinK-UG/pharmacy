import { AttemptLimiter, DbAttemptStore } from '@dawa/core';
import { getAppLedger } from '../db/client.js';

const OLD_PREFIX = 'dawa.auth.attempts.';

let limiter: AttemptLimiter | null = null;

/**
 * The one limiter for wrong sign-in tries on this device. The tries are kept in the database (a
 * device-only table), and one shared limiter means every sign-in screen counts the same lock down.
 */
export function signInLimiter(): AttemptLimiter {
  if (!limiter) {
    forgetOldCounts();
    limiter = new AttemptLimiter(new DbAttemptStore(async () => (await getAppLedger()).db));
  }
  return limiter;
}

/** Older versions kept the counts in this browser's storage: they are no longer read. */
function forgetOldCounts(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k?.startsWith(OLD_PREFIX)) keys.push(k);
    }
    for (const k of keys) window.localStorage.removeItem(k);
  } catch {
    // blocked storage: nothing to clear
  }
}

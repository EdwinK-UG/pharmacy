import type { AttemptState, AttemptStore, HashCosts } from '@dawa/core';

const PREFIX = 'dawa.auth.attempts.';

/**
 * Failed-PIN counters live in this browser's storage, per device, never in the ledger (they hold
 * no business data and must not sync). If storage is blocked the counters fall back to memory for
 * the page's life, so the limit still works until reload.
 */
export class LocalStorageAttemptStore implements AttemptStore {
  private readonly memory = new Map<string, AttemptState>();

  get(key: string): AttemptState | null {
    const mem = this.memory.get(key);
    if (mem) return mem;
    try {
      const raw = window.localStorage.getItem(PREFIX + key);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<AttemptState>;
      if (typeof parsed.failures === 'number' && typeof parsed.lockedUntilMs === 'number') {
        return {
          failures: parsed.failures,
          lockedUntilMs: parsed.lockedUntilMs,
          ...(typeof parsed.lastFailureMs === 'number'
            ? { lastFailureMs: parsed.lastFailureMs }
            : {}),
        };
      }
    } catch {
      // unreadable: treated as no record
    }
    return null;
  }

  set(key: string, state: AttemptState | null): void {
    if (state === null) this.memory.delete(key);
    else this.memory.set(key, state);
    try {
      if (state === null) window.localStorage.removeItem(PREFIX + key);
      else window.localStorage.setItem(PREFIX + key, JSON.stringify(state));
    } catch {
      // blocked storage: the in-memory copy still applies
    }
  }
}

/**
 * Production hashing cost comes from the core defaults. E2E builds (VITE_ENABLE_SPIKES) may set
 * `window.__DAWA_TEST_HASH_COSTS__` to a cheap cost so browser tests do not spend seconds in
 * scrypt. The stored hash records its own cost, so verification needs no such switch.
 */
export function hashCosts(): HashCosts | undefined {
  if (!__DAWA_ENABLE_SPIKES__) return undefined;
  return (window as unknown as { __DAWA_TEST_HASH_COSTS__?: HashCosts }).__DAWA_TEST_HASH_COSTS__;
}

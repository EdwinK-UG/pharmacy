import type { KvLike } from './env.js';

/**
 * Usage counters in KV. KV is eventually consistent and has no atomic increment, so a burst of
 * parallel requests can overshoot a limit by a few reads. That is acceptable for a free-trial
 * allowance and a rate limit (ADR-022): the daily ceilings bound the cost, and a read that was
 * counted but failed at the provider is handed back.
 */
export interface UsageStore {
  get(key: string): Promise<number>;
  /** Adds `by` (default 1) and returns the new value. The key expires after `ttlSeconds`. */
  incr(key: string, ttlSeconds: number, by?: number): Promise<number>;
  /** Hands back `by` counts (never below zero). */
  decr(key: string, ttlSeconds: number, by?: number): Promise<void>;
  /**
   * Raises a stored high-water mark to `value` (never lowers it); returns what it was before (0
   * when unset). The mark does not expire: a perpetual licence must not lose it.
   */
  raiseMax(key: string, value: number): Promise<number>;
}

export function kvUsageStore(kv: KvLike): UsageStore {
  const read = async (key: string): Promise<number> => {
    const v = await kv.get(key);
    const n = v === null ? 0 : Number.parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return {
    get: read,
    async incr(key, ttlSeconds, by = 1) {
      const next = (await read(key)) + by;
      await kv.put(key, String(next), { expirationTtl: Math.max(60, ttlSeconds) });
      return next;
    },
    async decr(key, ttlSeconds, by = 1) {
      const cur = await read(key);
      if (cur > 0) {
        await kv.put(key, String(Math.max(0, cur - by)), {
          expirationTtl: Math.max(60, ttlSeconds),
        });
      }
    },
    async raiseMax(key, value) {
      const prev = await read(key);
      // Only ever written higher than it was read, so the Worker never lowers a mark it has read;
      // two racing requests can still leave the lower one (KV has no compare-and-set).
      if (value > prev) await kv.put(key, String(value));
      return prev;
    },
  };
}

/** A store for tests and for a Worker deployed before its KV namespace is bound (never counts). */
export function memoryUsageStore(): UsageStore & { dump(): Record<string, number> } {
  const m = new Map<string, number>();
  return {
    get: (k) => Promise.resolve(m.get(k) ?? 0),
    incr(k, _ttl, by = 1) {
      const n = (m.get(k) ?? 0) + by;
      m.set(k, n);
      return Promise.resolve(n);
    },
    decr(k, _ttl, by = 1) {
      const n = m.get(k) ?? 0;
      if (n > 0) m.set(k, Math.max(0, n - by));
      return Promise.resolve();
    },
    raiseMax(k, value) {
      const prev = m.get(k) ?? 0;
      if (value > prev) m.set(k, value);
      return Promise.resolve(prev);
    },
    dump: () => Object.fromEntries(m),
  };
}

/** Used when the USAGE namespace is not bound: refusing is safer than serving without a count. */
export function unboundUsageStore(): UsageStore {
  const refuse = (): never => {
    throw new Error('USAGE KV namespace is not bound');
  };
  return { get: refuse, incr: refuse, decr: refuse, raiseMax: refuse };
}

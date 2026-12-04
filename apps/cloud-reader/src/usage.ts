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
  /** Hands back a count (never below zero). */
  decr(key: string, ttlSeconds: number): Promise<void>;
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
    async decr(key, ttlSeconds) {
      const cur = await read(key);
      if (cur > 0) await kv.put(key, String(cur - 1), { expirationTtl: Math.max(60, ttlSeconds) });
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
    decr(k) {
      const n = m.get(k) ?? 0;
      if (n > 0) m.set(k, n - 1);
      return Promise.resolve();
    },
    dump: () => Object.fromEntries(m),
  };
}

/** Used when the USAGE namespace is not bound: refusing is safer than serving without a count. */
export function unboundUsageStore(): UsageStore {
  const refuse = (): never => {
    throw new Error('USAGE KV namespace is not bound');
  };
  return { get: refuse, incr: refuse, decr: refuse };
}

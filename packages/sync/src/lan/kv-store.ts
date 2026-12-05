/**
 * The hub's file as the desktop shell keeps it (ADR-027 §1): a key-value SQLite file (the Rust
 * `Store`, values as JSON text), and a `LanHubStore` over it that commits each transaction's writes
 * in one go, so a power cut keeps all of it or none.
 */
import type { LanHubStore } from './hub.js';

/** What `bufferedHubStore` needs from a key-value file (the shell's SQLite, values as JSON text). */
export interface KvBackend {
  get(key: string): Promise<string | null>;
  list(q: {
    prefix: string;
    start?: string;
    end?: string;
    reverse?: boolean;
    limit?: number;
  }): Promise<Array<[string, string]>>;
  /** All of one transaction's writes, or none. */
  commit(puts: Array<[string, string]>, deletes: string[]): Promise<void>;
}

/**
 * A `LanHubStore` over a key-value file: reads go to the file, a transaction's writes are kept
 * here and committed in one go at its end (`commit`), so a power cut keeps all of it or none.
 * Transactions run one at a time.
 */
export function bufferedHubStore(backend: KvBackend): LanHubStore {
  let queue: Promise<unknown> = Promise.resolve();
  const parse = <T>(text: string | null): T | undefined =>
    text === null ? undefined : (JSON.parse(text) as T);
  const root: LanHubStore = {
    get: async <T>(key: string) => parse<T>(await backend.get(key)),
    put: async <T>(key: string, value: T) => backend.commit([[key, JSON.stringify(value)]], []),
    delete: async (keys) => backend.commit([], Array.isArray(keys) ? keys : [keys]),
    list: async <T>(q: Parameters<LanHubStore['list']>[0]) =>
      new Map((await backend.list(q)).map(([k, v]) => [k, JSON.parse(v) as T])),
    transaction: <T>(fn: (tx: LanHubStore) => Promise<T>): Promise<T> => {
      const run = queue.then(async () => {
        const writes = new Map<string, string>();
        const deleted = new Set<string>();
        const tx: LanHubStore = {
          get: async <V>(key: string) => {
            if (deleted.has(key)) return undefined;
            const w = writes.get(key);
            return w !== undefined ? (JSON.parse(w) as V) : parse<V>(await backend.get(key));
          },
          put: <V>(key: string, value: V) => {
            writes.set(key, JSON.stringify(value));
            deleted.delete(key);
            return Promise.resolve();
          },
          delete: (keys) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              writes.delete(k);
              deleted.add(k);
            }
            return Promise.resolve();
          },
          list: async <V>(q: Parameters<LanHubStore['list']>[0]) => {
            // Reads inside a transaction see its own writes (the hub reads before it writes).
            const merged = new Map(
              (await backend.list({ ...q, limit: undefined })).map(([k, v]) => [k, v]),
            );
            for (const k of deleted) merged.delete(k);
            for (const [k, v] of writes) merged.set(k, v);
            let keys = [...merged.keys()]
              .filter(
                (k) =>
                  k.startsWith(q.prefix) &&
                  (q.start === undefined || k >= q.start) &&
                  (q.end === undefined || k < q.end),
              )
              .sort();
            if (q.reverse) keys.reverse();
            if (q.limit !== undefined) keys = keys.slice(0, q.limit);
            return new Map(keys.map((k) => [k, JSON.parse(merged.get(k) as string) as V]));
          },
          transaction: () => Promise.reject(new Error('Nested transactions are not supported')),
        };
        const result = await fn(tx);
        if (writes.size > 0 || deleted.size > 0) await backend.commit([...writes], [...deleted]);
        return result;
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
  return root;
}

/** An in-memory `KvBackend` (tests). */
export function memoryKvBackend(): KvBackend & {
  readonly data: Map<string, string>;
  commits: number;
} {
  const data = new Map<string, string>();
  const b = {
    data,
    commits: 0,
    get: (key: string) => Promise.resolve(data.get(key) ?? null),
    list: (q: Parameters<KvBackend['list']>[0]) => {
      let keys = [...data.keys()]
        .filter(
          (k) =>
            k.startsWith(q.prefix) &&
            (q.start === undefined || k >= q.start) &&
            (q.end === undefined || k < q.end),
        )
        .sort();
      if (q.reverse) keys.reverse();
      if (q.limit !== undefined) keys = keys.slice(0, q.limit);
      return Promise.resolve(keys.map((k): [string, string] => [k, data.get(k) as string]));
    },
    commit: (puts: Array<[string, string]>, deletes: string[]) => {
      b.commits += 1;
      for (const k of deletes) data.delete(k);
      for (const [k, v] of puts) data.set(k, v);
      return Promise.resolve();
    },
  };
  return b;
}

import {
  BLOB_KEY_RE,
  SYNC_LIMITS,
  parseEnvelope,
  sha256Hex,
  toB64u,
  type HeadsResponse,
  type PullResponse,
  type PulledBatch,
  type PushResponse,
  type SyncErrorCode,
} from '@dawa/sync';
import type { UsageStore } from '../usage.js';

/**
 * One pharmacy's cloud sync store (ADR-026): the core of the `TenantSync` Durable Object, kept
 * free of Cloudflare types so it runs in tests against a Map. It holds sealed op batches in the
 * order they arrived (each gets the next tenant cursor) and sealed blobs. It cannot read either.
 * It checks only what it can see: the cleartext header (tenant, device, seq range, key id), sizes,
 * per-device seq continuity, quotas and rates.
 */

/** What the core needs from a Durable Object's storage (KV API of a SQLite-backed object). */
export interface SyncStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(keys: string | string[]): Promise<void>;
  /** Keys in order. `start` is inclusive. */
  list<T>(options: { prefix: string; start?: string; limit?: number }): Promise<Map<string, T>>;
  setAlarm(atMs: number): Promise<void>;
  getAlarm(): Promise<number | null>;
}

export interface SyncQuotas {
  /** Everything one tenant stores (batches and blobs). */
  tenantMaxBytes: number;
  /** Bytes a tenant may upload per UTC day. */
  dailyUploadBytes: number;
  /** Requests per minute, per device and per tenant. */
  perDeviceMinute: number;
  perTenantMinute: number;
}

/** Large values are split so each stored row stays under the 2 MB row limit. */
export const CHUNK_BYTES = 1024 * 1024;
/** Batch rows a pull looks at per page (own batches are skipped, so this bounds the work). */
const PULL_SCAN = 256;
const TICKET_TTL_MS = 60_000;
/** Housekeeping (expired counters, nonces, tickets) runs at most this often. */
const PURGE_EVERY_MS = 15 * 60_000;

interface Meta {
  /** The newest cursor handed out (0 = none yet). */
  head: number;
  /** Highest seq held per device, and that op's hash (the chain continues from it). */
  heads: Record<string, number>;
  hashes?: Record<string, string>;
  usedBytes: number;
  /** The key id of the first batch: a batch under another key is refused (a mis-paired device). */
  kid: string | null;
  day: string;
  dayBytes: number;
}

interface BatchRow {
  cursor: number;
  d: string;
  f: number;
  to: number;
  size: number;
  chunks: number;
}

interface RangeRow {
  cursor: number;
  to: number;
  /** `hash` of the batch's last op. */
  h: string;
}

interface BlobRow {
  d: string;
  size: number;
  chunks: number;
  at: number;
}

interface CounterRow {
  v: number;
  /** Expiry (ms); null never expires. */
  exp: number | null;
}

interface LicenceRow {
  rev: number;
  json: string;
}

interface TicketRow {
  d: string;
  exp: number;
}

export type Fail = {
  ok: false;
  status: number;
  code: SyncErrorCode;
  message: string;
  high?: number;
};
const fail = (status: number, code: Fail['code'], message: string, high?: number): Fail => ({
  ok: false,
  status,
  code,
  message,
  ...(high !== undefined ? { high } : {}),
});

/** The `prevHash` of every device's first op (`@dawa/core` GENESIS_HASH). */
const GENESIS_HASH = '0'.repeat(64);

const pad = (n: number): string => String(n).padStart(16, '0');
const batchKey = (c: number): string => `b:${pad(c)}`;
const chunkKey = (c: number, n: number): string => `c:${pad(c)}:${String(n).padStart(3, '0')}`;
const rangeKey = (d: string, f: number): string => `r:${d}\u0000${pad(f)}`;
const blobKey = (k: string): string => `B:${k}`;
const blobChunkKey = (k: string, n: number): string => `C:${k}\u0000${String(n).padStart(3, '0')}`;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export class TenantSyncCore {
  /** Requests per minute, in memory (reset if the object is evicted; the daily byte quota is not). */
  private readonly rate = new Map<string, number>();
  private rateMinute = -1;

  constructor(
    private readonly store: SyncStorage,
    readonly tenant: string,
    private readonly quotas: SyncQuotas,
  ) {}

  private async meta(now: number): Promise<Meta> {
    const m = await this.store.get<Meta>('m');
    const day = dayOf(now);
    if (!m) return { head: 0, heads: {}, usedBytes: 0, kid: null, day, dayBytes: 0 };
    if (m.day !== day) return { ...m, day, dayBytes: 0 };
    return m;
  }

  /** Counts one authenticated request. False when the device or the tenant is over its rate. */
  hit(device: string, now: number): boolean {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.rateMinute) {
      this.rate.clear();
      this.rateMinute = minute;
    }
    const d = (this.rate.get(`d:${device}`) ?? 0) + 1;
    const t = (this.rate.get('t') ?? 0) + 1;
    this.rate.set(`d:${device}`, d);
    this.rate.set('t', t);
    return d <= this.quotas.perDeviceMinute && t <= this.quotas.perTenantMinute;
  }

  async head(now: number): Promise<number> {
    return (await this.meta(now)).head;
  }

  private async writeChunks(key: (n: number) => string, bytes: Uint8Array): Promise<number> {
    const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    for (let n = 0; n < chunks; n++) {
      await this.store.put(key(n), bytes.slice(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
    }
    return chunks;
  }

  private async readChunks(key: (n: number) => string, size: number, chunks: number) {
    const out = new Uint8Array(size);
    for (let n = 0; n < chunks; n++) {
      const part = await this.store.get<Uint8Array>(key(n));
      if (!part) return null;
      out.set(part, n * CHUNK_BYTES);
    }
    return out;
  }

  /** Stores one sealed op batch from `device` (already authenticated as that device). */
  async push(
    device: string,
    bytes: Uint8Array,
    now: number,
  ): Promise<({ ok: true } & PushResponse) | Fail> {
    if (bytes.length > SYNC_LIMITS.maxBatchBytes)
      return fail(413, 'too_large', 'The batch is too large');
    const env = parseEnvelope(bytes);
    if (!env || env.header.kind !== 'ops') {
      return fail(400, 'invalid_request', 'Not a sealed op batch');
    }
    const h = env.header;
    if (h.t !== this.tenant) return fail(403, 'wrong_tenant', 'The batch is for another pharmacy');
    if (h.d !== device) {
      return fail(403, 'wrong_device', 'A device may only send its own ops');
    }
    const meta = await this.meta(now);
    if (meta.kid !== null && meta.kid !== h.kid) {
      return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    const high = meta.heads[device] ?? 0;
    const highHash = meta.hashes?.[device];
    if (h.to <= high) {
      const prior = await this.store.get<RangeRow>(rangeKey(device, h.f));
      if (prior && prior.to === h.to) {
        // The same range again (a lost reply, sealed afresh): fine only if it is the same chain.
        if (prior.h === h.h)
          return { ok: true, cursor: String(prior.cursor), duplicate: true, high };
        return fail(409, 'fork', 'The server holds different ops for this range', high);
      }
      return fail(409, 'seq_overlap', 'The server already holds some of these ops', high);
    }
    if (h.f > high + 1) return fail(409, 'seq_gap', 'Ops are missing before this batch', high);
    if (h.f <= high) {
      return fail(409, 'seq_overlap', 'The server already holds some of these ops', high);
    }
    // The chain continues by seq AND hash (ADR-025): anything else is a fork of this device.
    // A device's first batch starts from the genesis hash (a forged "first" batch cannot).
    const expected = high === 0 ? GENESIS_HASH : highHash;
    if (expected !== undefined && h.p !== expected) {
      return fail(409, 'fork', "This batch does not continue the device's chain", high);
    }
    if (meta.usedBytes + bytes.length > this.quotas.tenantMaxBytes) {
      return fail(413, 'quota_exceeded', 'The pharmacy has used all its cloud storage');
    }
    if (meta.dayBytes + bytes.length > this.quotas.dailyUploadBytes) {
      return fail(429, 'quota_exceeded', 'Too much was uploaded today. It continues tomorrow.');
    }

    const cursor = meta.head + 1;
    const chunks = await this.writeChunks((n) => chunkKey(cursor, n), bytes);
    await this.store.put<BatchRow>(batchKey(cursor), {
      cursor,
      d: device,
      f: h.f,
      to: h.to,
      size: bytes.length,
      chunks,
    });
    await this.store.put<RangeRow>(rangeKey(device, h.f), { cursor, to: h.to, h: h.h });
    meta.head = cursor;
    meta.heads = { ...meta.heads, [device]: h.to };
    meta.hashes = { ...meta.hashes, [device]: h.h };
    meta.usedBytes += bytes.length;
    meta.dayBytes += bytes.length;
    meta.kid ??= h.kid;
    await this.store.put('m', meta);
    return { ok: true, cursor: String(cursor), duplicate: false, high: h.to };
  }

  /**
   * Batches after `after`, oldest first, skipping the caller's own unless `ownAfter` asks for its
   * batches holding ops past that seq (a restored till catching up on itself). `limit` caps the
   * ops per page (whole batches, at least one).
   */
  async pull(
    device: string,
    after: number,
    now: number,
    options: { limit?: number; ownAfter?: number } = {},
  ): Promise<PullResponse> {
    const meta = await this.meta(now);
    const head = String(meta.head);
    if (after >= meta.head) return { batches: [], next: String(after), more: false, head };
    const rows = await this.store.list<BatchRow>({
      prefix: 'b:',
      start: batchKey(after + 1),
      limit: PULL_SCAN,
    });
    const batches: PulledBatch[] = [];
    let bytes = 0;
    let ops = 0;
    let next = after;
    let full = false;
    const limit = options.limit ?? Infinity;
    for (const row of rows.values()) {
      if (
        batches.length >= SYNC_LIMITS.pullPageBatches ||
        (batches.length > 0 && (bytes + row.size > SYNC_LIMITS.pullPageBytes || ops >= limit))
      ) {
        full = true;
        break;
      }
      next = row.cursor;
      if (row.d === device && (options.ownAfter === undefined || row.to <= options.ownAfter)) {
        continue;
      }
      const data = await this.readChunks((n) => chunkKey(row.cursor, n), row.size, row.chunks);
      if (!data) continue;
      batches.push({ cursor: String(row.cursor), device: row.d, data: toB64u(data) });
      bytes += row.size;
      ops += row.to - row.f + 1;
    }
    return { batches, next: String(next), more: full || next < meta.head, head };
  }

  async heads(now: number): Promise<HeadsResponse> {
    const meta = await this.meta(now);
    return {
      head: String(meta.head),
      devices: { ...meta.heads },
      hashes: { ...meta.hashes },
      usedBytes: meta.usedBytes,
      quotaBytes: this.quotas.tenantMaxBytes,
    };
  }

  async putBlob(
    device: string,
    key: string,
    bytes: Uint8Array,
    now: number,
  ): Promise<{ ok: true; size: number } | Fail> {
    if (!BLOB_KEY_RE.test(key)) return fail(400, 'invalid_request', 'Not a valid file name');
    if (bytes.length > SYNC_LIMITS.maxBlobBytes)
      return fail(413, 'too_large', 'The file is too large');
    const env = parseEnvelope(bytes);
    if (!env || env.header.kind !== 'blob')
      return fail(400, 'invalid_request', 'Not a sealed file');
    const h = env.header;
    if (h.t !== this.tenant) return fail(403, 'wrong_tenant', 'The file is for another pharmacy');
    if (h.d !== device) return fail(403, 'wrong_device', 'The file was sealed by another device');
    if (h.key !== key) return fail(400, 'invalid_request', 'The file was sealed for another name');
    const meta = await this.meta(now);
    if (meta.kid !== null && meta.kid !== h.kid) {
      return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
    }
    const prior = await this.store.get<BlobRow>(blobKey(key));
    if (!prior) {
      const count = (await this.store.list({ prefix: 'B:', limit: SYNC_LIMITS.maxBlobs + 1 })).size;
      if (count >= SYNC_LIMITS.maxBlobs) {
        return fail(413, 'quota_exceeded', 'Too many files are stored for this pharmacy');
      }
    }
    const used = meta.usedBytes - (prior?.size ?? 0) + bytes.length;
    if (used > this.quotas.tenantMaxBytes) {
      return fail(413, 'quota_exceeded', 'The pharmacy has used all its cloud storage');
    }
    if (meta.dayBytes + bytes.length > this.quotas.dailyUploadBytes) {
      return fail(429, 'quota_exceeded', 'Too much was uploaded today. It continues tomorrow.');
    }
    const chunks = await this.writeChunks((n) => blobChunkKey(key, n), bytes);
    if (prior && prior.chunks > chunks) {
      const stale: string[] = [];
      for (let n = chunks; n < prior.chunks; n++) stale.push(blobChunkKey(key, n));
      await this.store.delete(stale);
    }
    await this.store.put<BlobRow>(blobKey(key), { d: device, size: bytes.length, chunks, at: now });
    meta.usedBytes = used;
    meta.dayBytes += bytes.length;
    meta.kid ??= h.kid;
    await this.store.put('m', meta);
    return { ok: true, size: bytes.length };
  }

  async getBlob(key: string): Promise<Uint8Array | null> {
    if (!BLOB_KEY_RE.test(key)) return null;
    const row = await this.store.get<BlobRow>(blobKey(key));
    if (!row) return null;
    return this.readChunks((n) => blobChunkKey(key, n), row.size, row.chunks);
  }

  // ------------------------------------------------------------ newest licence revision

  /**
   * Keeps the newest licence revision this pharmacy has authenticated with (verified by the caller).
   * Written only when the revision rises, so it costs one read per request.
   */
  async rememberLicence(json: string, revision: number): Promise<void> {
    const row = await this.store.get<LicenceRow>('L');
    if (!row || revision > row.rev) await this.store.put<LicenceRow>('L', { rev: revision, json });
  }

  async newestLicence(): Promise<string | null> {
    return (await this.store.get<LicenceRow>('L'))?.json ?? null;
  }

  // ------------------------------------------------------------ tickets (WebSocket sign-in)

  async createTicket(device: string, now: number): Promise<string> {
    const raw = new Uint8Array(24);
    crypto.getRandomValues(raw);
    const ticket = toB64u(raw);
    await this.store.put<TicketRow>(`t:${await sha256Hex(ticket)}`, {
      d: device,
      exp: now + TICKET_TTL_MS,
    });
    await this.schedulePurge(now);
    return ticket;
  }

  /** The device a ticket was issued to, once; null when unknown, used or expired. */
  async useTicket(ticket: string, now: number): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{32}$/.test(ticket)) return null;
    const key = `t:${await sha256Hex(ticket)}`;
    const row = await this.store.get<TicketRow>(key);
    if (!row) return null;
    await this.store.delete(key);
    return row.exp > now ? row.d : null;
  }

  // ------------------------------------------------------------ counters (nonces, rev marks)

  /**
   * The `UsageStore` that `authenticate()` writes nonces and revision marks to. Kept in this
   * object's storage, which is strongly consistent per tenant (KV is not, and KV's free tier
   * allows only a thousand writes a day). `mirror` is the shared KV store: a revision mark is read
   * from it once in a while and written back only when it rises, so reading, the phone link and
   * sync agree on the newest licence revision.
   */
  usageStore(now: () => number, mirror: UsageStore | null, onRaise: () => void): UsageStore {
    const key = (k: string) => `u:${k}`;
    const read = async (k: string): Promise<number> => {
      const row = await this.store.get<CounterRow>(key(k));
      if (!row || (row.exp !== null && row.exp <= now())) return 0;
      return row.v;
    };
    let mirrorRead = 0;
    return {
      get: read,
      incr: async (k, ttlSeconds, by = 1) => {
        const v = (await read(k)) + by;
        await this.store.put<CounterRow>(key(k), { v, exp: now() + ttlSeconds * 1000 });
        await this.schedulePurge(now());
        return v;
      },
      decr: async (k, ttlSeconds, by = 1) => {
        const cur = await read(k);
        if (cur > 0) {
          await this.store.put<CounterRow>(key(k), {
            v: Math.max(0, cur - by),
            exp: now() + ttlSeconds * 1000,
          });
        }
      },
      raiseMax: async (k, value) => {
        let prev = await read(k);
        if (mirror && now() - mirrorRead > 5 * 60_000) {
          mirrorRead = now();
          try {
            prev = Math.max(prev, await mirror.get(k));
          } catch {
            // The shared store is optional here: this object's own mark still applies.
          }
        }
        if (value > prev) {
          await this.store.put<CounterRow>(key(k), { v: value, exp: null });
          if (prev > 0) onRaise();
          if (mirror) {
            try {
              await mirror.raiseMax(k, value);
            } catch {
              // As above.
            }
          }
        } else if ((await read(k)) < prev) {
          await this.store.put<CounterRow>(key(k), { v: prev, exp: null });
        }
        return prev;
      },
    };
  }

  private async schedulePurge(now: number): Promise<void> {
    const cur = await this.store.getAlarm();
    if (cur === null || cur <= now) await this.store.setAlarm(now + PURGE_EVERY_MS);
  }

  /** Alarm: drops expired counters and tickets. Returns when to run again (null: nothing left). */
  async purge(now: number): Promise<number | null> {
    let left = false;
    for (const prefix of ['u:', 't:']) {
      const rows = await this.store.list<CounterRow | TicketRow>({ prefix });
      const dead: string[] = [];
      for (const [k, row] of rows) {
        if (row.exp !== null && row.exp <= now) dead.push(k);
        else if (row.exp !== null) left = true;
      }
      for (let i = 0; i < dead.length; i += 128) await this.store.delete(dead.slice(i, i + 128));
    }
    return left ? now + PURGE_EVERY_MS : null;
  }
}

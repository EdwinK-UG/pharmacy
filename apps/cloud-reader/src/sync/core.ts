import {
  BLOB_KEY_RE,
  SYNC_LIMITS,
  formatCursor,
  parseCursor,
  parseEnvelope,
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
 * It checks only what it can see: the cleartext header (tenant, device, seq range, chain ends, key
 * id), sizes, per-device chain continuity, quotas and rates.
 */

/** What the core needs from a Durable Object's storage (KV API of a SQLite-backed object). */
export interface SyncStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(keys: string | string[]): Promise<void>;
  /** Keys in order (`reverse`: last first). `start` is inclusive, `end` exclusive. */
  list<T>(options: {
    prefix: string;
    start?: string;
    end?: string;
    reverse?: boolean;
    limit?: number;
  }): Promise<Map<string, T>>;
  setAlarm(atMs: number): Promise<void>;
  getAlarm(): Promise<number | null>;
  /** Runs `fn` with all its writes committed together or not at all. */
  transaction<T>(fn: (tx: SyncStorage) => Promise<T>): Promise<T>;
}

export interface SyncQuotas {
  /** Everything one tenant stores (batches and blobs). */
  tenantMaxBytes: number;
  /** Bytes a tenant may upload per UTC day. */
  dailyUploadBytes: number;
  /** Requests per minute, per device and per tenant (authenticated). */
  perDeviceMinute: number;
  perTenantMinute: number;
}

/** Unauthenticated calls (licence fetch, a vendor's revision) per tenant per minute: own bucket. */
export const UNAUTH_PER_MINUTE = 10;
/** Large values are split so each stored row stays under the 2 MB row limit. */
export const CHUNK_BYTES = 1024 * 1024;
/** Batch rows a pull looks at per page (own batches are skipped, so this bounds the work). */
const PULL_SCAN = 256;
/** A WebSocket ticket is good for this long, once. */
export const TICKET_TTL_MS = 60_000;
/** A pairing token (in the pairing QR) lets a newly added device fetch its licence this long. */
export const PAIRING_TTL_MS = 24 * 3600_000;
const MAX_PAIRINGS = 5;
/** Housekeeping (expired counters, nonces, tickets, pairings) runs at most this often. */
const PURGE_EVERY_MS = 15 * 60_000;
/** The shared KV revision mark is read at most this often per object. */
const MIRROR_EVERY_MS = 5 * 60_000;

interface Meta {
  /** Random, minted when the object first stores anything: cursors from another epoch are stale. */
  epoch: string;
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
  ver: number;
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

interface ExpiringRow {
  exp: number;
}

export type Fail = {
  ok: false;
  status: number;
  code: SyncErrorCode;
  message: string;
  high?: number;
  /** The hash of the device's op at `high` (so a till can check an overlap is its own chain). */
  highHash?: string;
  head?: string;
};
const fail = (
  status: number,
  code: Fail['code'],
  message: string,
  high?: number,
  highHash?: string,
): Fail => ({
  ok: false,
  status,
  code,
  message,
  ...(high !== undefined ? { high } : {}),
  ...(highHash !== undefined ? { highHash } : {}),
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

function newEpoch(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

export class TenantSyncCore {
  /** Requests per minute, in memory (reset if the object is evicted; the daily byte quota is not). */
  private readonly rate = new Map<string, number>();
  private rateMinute = -1;
  /** When the shared KV revision mark was last read (per object, not per request). */
  private mirrorRead = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly store: SyncStorage,
    readonly tenant: string,
    private readonly quotas: SyncQuotas,
  ) {}

  /** The object's meta, created (and stored, so the epoch is stable) on first use. */
  private async meta(now: number, store: SyncStorage = this.store): Promise<Meta> {
    const day = dayOf(now);
    const m = await store.get<Meta>('m');
    if (!m) {
      const fresh: Meta = {
        epoch: newEpoch(),
        head: 0,
        heads: {},
        usedBytes: 0,
        kid: null,
        day,
        dayBytes: 0,
      };
      await store.put('m', fresh);
      return fresh;
    }
    if (m.day !== day) return { ...m, day, dayBytes: 0 };
    return m;
  }

  private tick(now: number): void {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.rateMinute) {
      this.rate.clear();
      this.rateMinute = minute;
    }
  }

  /** Counts one authenticated request. False when the device or the tenant is over its rate. */
  hit(device: string, now: number): boolean {
    this.tick(now);
    const d = (this.rate.get(`d:${device}`) ?? 0) + 1;
    const t = (this.rate.get('t') ?? 0) + 1;
    this.rate.set(`d:${device}`, d);
    this.rate.set('t', t);
    return d <= this.quotas.perDeviceMinute && t <= this.quotas.perTenantMinute;
  }

  /**
   * Counts one unauthenticated call, in its own bucket: a stranger can never use up what the
   * pharmacy's own tills may do. Counted before any storage is read.
   */
  hitUnauthenticated(kind: 'licence' | 'revision', now: number): boolean {
    this.tick(now);
    // One bucket per kind: a flood of one never blocks the other (a phone's licence fetch).
    const key = `u:${kind}`;
    const u = (this.rate.get(key) ?? 0) + 1;
    this.rate.set(key, u);
    return u <= UNAUTH_PER_MINUTE;
  }

  /** The head as a cursor string. */
  async head(now: number): Promise<string> {
    const m = await this.meta(now);
    return formatCursor(m.epoch, m.head);
  }

  private async writeChunks(
    tx: SyncStorage,
    key: (n: number) => string,
    bytes: Uint8Array,
  ): Promise<number> {
    const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK_BYTES));
    for (let n = 0; n < chunks; n++) {
      await tx.put(key(n), bytes.slice(n * CHUNK_BYTES, (n + 1) * CHUNK_BYTES));
    }
    return chunks;
  }

  /** The stored bytes; a missing part is an error (never silently skipped). */
  private async readChunks(
    key: (n: number) => string,
    size: number,
    chunks: number,
  ): Promise<Uint8Array> {
    const out = new Uint8Array(size);
    for (let n = 0; n < chunks; n++) {
      const part = await this.store.get<Uint8Array>(key(n));
      if (!part) throw new Error('A stored part is missing');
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
    // Everything below reads and writes in one transaction: a batch, its index rows and the meta
    // are stored together or not at all.
    return this.store.transaction(async (tx) => {
      const meta = await this.meta(now, tx);
      if (meta.kid !== null && meta.kid !== h.kid) {
        return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
      }
      const high = meta.heads[device] ?? 0;
      const highHash = meta.hashes?.[device];
      if (h.to <= high) {
        const prior = await tx.get<RangeRow>(rangeKey(device, h.f));
        if (prior && prior.to === h.to) {
          // The same range again (a lost reply, sealed afresh): fine only if it is the same chain.
          if (prior.h === h.h) {
            return {
              ok: true as const,
              cursor: formatCursor(meta.epoch, prior.cursor),
              duplicate: true,
              high,
            };
          }
          return fail(409, 'fork', 'The server holds different ops for this range', high, highHash);
        }
        return fail(
          409,
          'seq_overlap',
          'The server already holds some of these ops',
          high,
          highHash,
        );
      }
      if (h.f > high + 1) {
        return fail(409, 'seq_gap', 'Ops are missing before this batch', high, highHash);
      }
      if (h.f <= high) {
        return fail(
          409,
          'seq_overlap',
          'The server already holds some of these ops',
          high,
          highHash,
        );
      }
      // The chain continues by seq AND hash (ADR-025): anything else is a fork of this device.
      // A device's first batch starts from the genesis hash (a forged "first" batch cannot).
      const expected = high === 0 ? GENESIS_HASH : highHash;
      if (expected !== undefined && h.p !== expected) {
        return fail(409, 'fork', "This batch does not continue the device's chain", high, highHash);
      }
      if (meta.usedBytes + bytes.length > this.quotas.tenantMaxBytes) {
        return fail(413, 'quota_exceeded', 'The pharmacy has used all its cloud storage');
      }
      if (meta.dayBytes + bytes.length > this.quotas.dailyUploadBytes) {
        return fail(429, 'quota_exceeded', 'Too much was uploaded today. It continues tomorrow.');
      }

      const cursor = meta.head + 1;
      const chunks = await this.writeChunks(tx, (n) => chunkKey(cursor, n), bytes);
      await tx.put<BatchRow>(batchKey(cursor), {
        cursor,
        d: device,
        f: h.f,
        to: h.to,
        size: bytes.length,
        chunks,
      });
      await tx.put<RangeRow>(rangeKey(device, h.f), { cursor, to: h.to, h: h.h });
      meta.head = cursor;
      meta.heads = { ...meta.heads, [device]: h.to };
      meta.hashes = { ...meta.hashes, [device]: h.h };
      meta.usedBytes += bytes.length;
      meta.dayBytes += bytes.length;
      meta.kid ??= h.kid;
      await tx.put('m', meta);
      return {
        ok: true as const,
        cursor: formatCursor(meta.epoch, cursor),
        duplicate: false,
        high: h.to,
      };
    });
  }

  /**
   * Batches after `after`, oldest first, skipping the caller's own unless `ownAfter` asks for its
   * batches holding ops past that seq (a restored till catching up on itself, or a relay checking
   * what it holds); `onlyOwn` skips everyone else's. `limit` caps the ops per page (whole batches,
   * at least one). A cursor from another epoch, or past the head, is refused as `cursor_ahead`:
   * this relay is not the one that cursor came from (re-created, or another environment).
   */
  async pull(
    device: string,
    afterText: string,
    now: number,
    options: { limit?: number; ownAfter?: number; onlyOwn?: boolean } = {},
  ): Promise<PullResponse | Fail> {
    const meta = await this.meta(now);
    const head = formatCursor(meta.epoch, meta.head);
    const after = parseCursor(afterText);
    if (after === null) return fail(400, 'invalid_request', 'Bad cursor');
    if ((after.epoch !== null && after.epoch !== meta.epoch) || after.n > meta.head) {
      return { ...fail(409, 'cursor_ahead', 'This cursor is not from this relay'), head };
    }
    if (after.n === meta.head) {
      return { batches: [], next: formatCursor(meta.epoch, after.n), more: false, head };
    }
    const rows = await this.store.list<BatchRow>({
      prefix: 'b:',
      start: batchKey(after.n + 1),
      limit: PULL_SCAN,
    });
    const batches: PulledBatch[] = [];
    let bytes = 0;
    let ops = 0;
    let next = after.n;
    let full = false;
    const limit = options.limit ?? Infinity;
    for (const row of rows.values()) {
      // Only what the meta says is committed: never a row past the head.
      if (row.cursor > meta.head) break;
      if (
        batches.length >= SYNC_LIMITS.pullPageBatches ||
        (batches.length > 0 && (bytes + row.size > SYNC_LIMITS.pullPageBytes || ops >= limit))
      ) {
        full = true;
        break;
      }
      next = row.cursor;
      const own = row.d === device;
      if (own && (options.ownAfter === undefined || row.to <= options.ownAfter)) continue;
      if (!own && options.onlyOwn) continue;
      const data = await this.readChunks((n) => chunkKey(row.cursor, n), row.size, row.chunks);
      batches.push({
        cursor: formatCursor(meta.epoch, row.cursor),
        device: row.d,
        data: toB64u(data),
      });
      bytes += row.size;
      ops += row.to - row.f + 1;
    }
    return {
      batches,
      next: formatCursor(meta.epoch, next),
      more: full || next < meta.head,
      head,
    };
  }

  /**
   * The caller's own batch that holds `seq` (one reverse lookup in the device's range index), so
   * a till can check an overlap against what the relay holds without scanning the history.
   */
  async heldBatch(device: string, seq: number): Promise<PulledBatch | null> {
    const meta = await this.store.get<Meta>('m');
    if (!meta) return null;
    const rows = await this.store.list<RangeRow>({
      prefix: `r:${device}\u0000`,
      end: rangeKey(device, seq + 1),
      reverse: true,
      limit: 1,
    });
    const range = [...rows.values()][0];
    if (!range || range.to < seq || range.cursor > meta.head) return null;
    const row = await this.store.get<BatchRow>(batchKey(range.cursor));
    if (!row) return null;
    const data = await this.readChunks((n) => chunkKey(row.cursor, n), row.size, row.chunks);
    return { cursor: formatCursor(meta.epoch, row.cursor), device: row.d, data: toB64u(data) };
  }

  async heads(now: number): Promise<HeadsResponse> {
    const meta = await this.meta(now);
    return {
      head: formatCursor(meta.epoch, meta.head),
      epoch: meta.epoch,
      devices: { ...meta.heads },
      hashes: { ...meta.hashes },
      usedBytes: meta.usedBytes,
      quotaBytes: this.quotas.tenantMaxBytes,
    };
  }

  /**
   * Stores a sealed blob. A blob belongs to the device that first wrote it (`snapshot/<device>`
   * only to that device), and its version never goes down.
   */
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
    if (key.startsWith('snapshot/') && key !== `snapshot/${device}`) {
      return fail(403, 'wrong_device', 'A device writes only its own snapshot');
    }
    return this.store.transaction(async (tx) => {
      const meta = await this.meta(now, tx);
      if (meta.kid !== null && meta.kid !== h.kid) {
        return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
      }
      const prior = await tx.get<BlobRow>(blobKey(key));
      if (prior && prior.d !== device) {
        return fail(403, 'wrong_device', 'This file belongs to another device');
      }
      if (prior && h.ver < prior.ver) {
        return fail(409, 'invalid_request', 'A newer version of this file is already stored');
      }
      if (!prior) {
        const count = (await tx.list({ prefix: 'B:', limit: SYNC_LIMITS.maxBlobs + 1 })).size;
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
      const chunks = await this.writeChunks(tx, (n) => blobChunkKey(key, n), bytes);
      if (prior && prior.chunks > chunks) {
        const stale: string[] = [];
        for (let n = chunks; n < prior.chunks; n++) stale.push(blobChunkKey(key, n));
        await tx.delete(stale);
      }
      await tx.put<BlobRow>(blobKey(key), {
        d: device,
        size: bytes.length,
        chunks,
        at: now,
        ver: h.ver,
      });
      meta.usedBytes = used;
      meta.dayBytes += bytes.length;
      meta.kid ??= h.kid;
      await tx.put('m', meta);
      return { ok: true as const, size: bytes.length };
    });
  }

  async getBlob(key: string): Promise<Uint8Array | null> {
    if (!BLOB_KEY_RE.test(key)) return null;
    const row = await this.store.get<BlobRow>(blobKey(key));
    if (!row) return null;
    return this.readChunks((n) => blobChunkKey(key, n), row.size, row.chunks);
  }

  // ------------------------------------------------------------ newest licence revision

  /**
   * Keeps the newest licence revision this pharmacy has used (verified by the caller). Written
   * only when the revision rises, so it costs one read per request. True when it rose.
   */
  async rememberLicence(json: string, revision: number): Promise<boolean> {
    const row = await this.store.get<LicenceRow>('L');
    if (row && revision <= row.rev) return false;
    await this.store.put<LicenceRow>('L', { rev: revision, json });
    return true;
  }

  async newestLicence(): Promise<string | null> {
    return (await this.store.get<LicenceRow>('L'))?.json ?? null;
  }

  // ------------------------------------------------------------ pairing tokens

  /** Registers the SHA-256 of a pairing token (from an authenticated till). Keeps the newest five. */
  async addPairing(hash: string, now: number): Promise<number> {
    const rows = await this.store.list<ExpiringRow>({ prefix: 'P:' });
    const live = [...rows].filter(([, r]) => r.exp > now).sort(([, a], [, b]) => a.exp - b.exp);
    const drop = [...rows].filter(([, r]) => r.exp <= now).map(([k]) => k);
    while (live.length >= MAX_PAIRINGS) drop.push((live.shift() as [string, ExpiringRow])[0]);
    if (drop.length > 0) await this.store.delete(drop);
    const exp = now + PAIRING_TTL_MS;
    await this.store.put<ExpiringRow>(`P:${hash}`, { exp });
    await this.schedulePurge(now);
    return exp;
  }

  async hasPairing(hash: string, now: number): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return false;
    const row = await this.store.get<ExpiringRow>(`P:${hash}`);
    return row !== undefined && row.exp > now;
  }

  // ------------------------------------------------------------ WebSocket tickets (single use)

  /** Marks a ticket nonce used. False if it was already used. */
  async useTicketNonce(nonce: string, exp: number, now: number): Promise<boolean> {
    const key = `t:${nonce}`;
    if (await this.store.get(key)) return false;
    await this.store.put<ExpiringRow>(key, { exp: Math.max(exp, now) + 1000 });
    await this.schedulePurge(now);
    return true;
  }

  // ------------------------------------------------------------ counters (nonces, rev marks)

  /**
   * The `UsageStore` that `authenticate()` writes nonces and revision marks to. Kept in this
   * object's storage, which is strongly consistent per tenant (KV is not, and KV's free tier
   * allows only a thousand writes a day). `mirror` is the shared KV store: a revision mark is read
   * from it at most every five minutes per object, and written back only when it rises, so
   * reading, the phone link and sync agree on the newest licence revision.
   */
  usageStore(now: () => number, mirror: UsageStore | null, onRaise: () => void): UsageStore {
    const key = (k: string) => `u:${k}`;
    const read = async (k: string): Promise<number> => {
      const row = await this.store.get<CounterRow>(key(k));
      if (!row || (row.exp !== null && row.exp <= now())) return 0;
      return row.v;
    };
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
        const own = await read(k);
        let prev = own;
        if (mirror && now() - this.mirrorRead > MIRROR_EVERY_MS) {
          this.mirrorRead = now();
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
        } else if (own < prev) {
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

  /** Alarm: drops expired counters, tickets and pairings. Returns when to run again (or null). */
  async purge(now: number): Promise<number | null> {
    let left = false;
    for (const prefix of ['u:', 't:', 'P:']) {
      const rows = await this.store.list<CounterRow | ExpiringRow>({ prefix });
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

import {
  BLOB_KEY_RE,
  SYNC_LIMITS,
  KID_RE,
  beaconKeyFor,
  formatCursor,
  parseCursor,
  pairingJoinProof,
  pairingMac,
  parseEnvelope,
  scrubbedOffsetsOf,
  toB64u,
  type HeadsResponse,
  type PullResponse,
  type RawPulledBatch,
  type PulledBatch,
  type PushResponse,
  type SyncErrorCode,
} from '@dawa/sync';
import {
  REMOVAL_QUEUE_MS,
  REMOVAL_NOTICE_SKEW_MS,
  PHARMACY_RESET_MAX_AGE_MS,
  verifyRemovalNotice,
  type PharmacyReset,
  REMOVAL_REQUEST_TTL_MS,
  REMOVAL_UNSEEN_FALLBACK_MS,
  REMOVAL_WAIT_MS,
  removalSuperseded,
  type Licence,
} from '@dawa/licensing';
import { MAX_REKEY_CHAIN } from '@dawa/sync';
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
/**
 * Batches a pull may skip in one page, on top of a full page (R2-P8): the rows it lists are then a
 * full page, one more to know it is full, and this many skipped. A page that ran out of rows says
 * `more`, so a long run of skipped batches just takes more pages. Normally the skipped batches are
 * the caller's own; on an `only=own` pull (nothing in the app sends one today) they are the other
 * devices' batches, so such a scan reads fewer rows per page and takes more pages (review #159).
 */
export const PULL_OWN_SKIP = 64;
/** Row with the envelope version each device last said it reads (R2-P2). */
const READERS_KEY = 'rv';
/** A WebSocket ticket is good for this long, once. */
export const TICKET_TTL_MS = 60_000;
/** A pairing token (in the pairing QR) lets a newly added device fetch its licence this long. */
export const PAIRING_TTL_MS = 10 * 60_000;
/**
 * Once a device has claimed a pairing token (it presented a valid proof for it), the token works
 * for that device only, for as long as the vendor may take to add it to the licence; it is used up
 * when the device gets its licence (#88).
 */
export const PAIRING_CLAIMED_TTL_MS = 7 * 24 * 3600_000;
const MAX_PAIRINGS = 5;
/** An unfinished compaction is abandoned after this long. */
export const STAGING_TTL_MS = 60 * 60_000;
/**
 * A rekey holds old-key writes back (retryable `rekey_in_progress`) while it shows signs of life:
 * this long after its begin or its last part. Another till's compaction counts as under way
 * (`compaction_busy`) for as long.
 */
export const REKEY_LEASE_MS = 5 * 60_000;
/**
 * However often it is renewed, a staging holds writes back (rekey) or other tills off
 * (`compaction_busy`) for at most this long after its begin. Sized for the reference pharmacy's
 * base (about 66 MB down and up again) on a 2 Mbit/s line, about 9 minutes, with room.
 */
export const STAGING_LEASE_MAX_MS = 20 * 60_000;
/** Rekeys a pharmacy may begin per UTC day (counted apart from compactions): one and two retries. */
export const REKEYS_PER_DAY = 3;
/**
 * Compaction budget (ADR-026, "Relay lifecycle"). Sized from the reference pharmacy (20,000
 * products, 2 years of sales: 98,163 ops, about 66 MB as sealed batches): a base is at most what
 * the pharmacy stores now plus a quarter plus `COMPACT_SLACK_BYTES`; a day allows three full
 * bases (a compaction and two retries) and `COMPACT_BEGINS_PER_DAY` begins.
 */
export const COMPACT_BEGINS_PER_DAY = 8;
export const COMPACT_SLACK_BYTES = 16 * 1024 * 1024;
/**
 * The record of erased ops is kept per device in blocks of this many seqs (one storage row per
 * block holding its erased seqs): unbounded in total, and a batch (at most 500 ops) reads at most
 * two rows.
 */
export const ERASED_BLOCK = 4096;
/** Erased ranges one commit may report, and the largest commit body (about 30 bytes a range). */
export const MAX_ERASED_RANGES = 20_000;
export const COMMIT_BODY_BYTES = 1024 * 1024;
/** Deleting an abandoned epoch: rows per alarm run, and the pause between runs. */
const GC_BATCH = 512;
export const RESET_RESULT_TTL_MS = 30 * 24 * 60 * 60_000;
/** Keys per storage delete call (the KV API's limit). */
const DELETE_BATCH = 128;
const GC_STEP_MS = 1_000;
/**
 * How long a device being removed as broken or replaced may still send what it holds (the owner's
 * "sync first, then remove", ADR-026) before the remover blocks it at its current head.
 */
export const REMOVAL_GRACE_MS = 10 * 60_000;

/** A device being removed is frozen this long while the vendor's tool settles its bound. */
export const REMOVAL_FREEZE_MS = 60 * 60 * 1000;

/** Housekeeping (expired counters, nonces, tickets, pairings) runs at most this often. */
const PURGE_EVERY_MS = 15 * 60_000;

/** How long a requested wipe of the cloud copy waits, so any till can still cancel it. */
export const WIPE_WAIT_MS = 24 * 60 * 60 * 1000;

/** A wipe asked for and not yet run (row `V`). */
export interface PendingWipe {
  /** When it was asked for, and when it runs (ms). */
  at: number;
  due: number;
  /** The device that asked. */
  by: string;
  forgetKey: boolean;
}

interface PendingWipeRow extends PendingWipe {
  /** The sync key id when it was asked for: it does not run once that key has changed. */
  kid: string | null;
}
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
  /** Epochs whose rows are being deleted (after a compaction, a rekey or a wipe). */
  garbage?: string[];
  /** Compactions (and, among them, rekeys) begun and base bytes uploaded on `day` (UTC). */
  cday?: { day: string; begins: number; bytes: number; rekeys?: number };
  /** True once a compaction recorded an erased op (kept across compactions and wipes). */
  erased?: boolean;
  /** Separates a new ledger from erasure ranges keyed by device and sequence in the old one. */
  erasureGeneration?: string;
  /** The last committed compaction: a retried commit (a lost reply) gets the same answer. */
  lastCommit?: { id: string; cursor: string; epoch: string };
  /** Ids of the last compactions dropped for running out of time (`compaction_expired`). */
  expired?: string[];
}

/** The first, bounded form of the erased record (a single row); read and folded into blocks. */
interface LegacyErasedRow {
  list: [string, number][];
}

/**
 * Erased seqs of one device in one block, as sorted, disjoint ranges. Rows `E:<device>\0<block>`.
 * (The form before was a plain list of seqs; it is still read.)
 */
type ErasedBlock = { r: [number, number][] } | number[];

function rangesOf(row: ErasedBlock | undefined): [number, number][] {
  if (!row) return [];
  if (Array.isArray(row)) return mergeRanges(row.map((q) => [q, q] as [number, number]));
  return row.r;
}

/** Sorted, merged (overlapping or adjacent ranges joined). */
function mergeRanges(list: readonly (readonly [number, number])[]): [number, number][] {
  const sorted = [...list].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [x, y] of sorted) {
    const last = out[out.length - 1];
    if (last && x <= last[1] + 1) last[1] = Math.max(last[1], y);
    else out.push([x, y]);
  }
  return out;
}

const erasedKey = (d: string, block: number, generation?: string): string =>
  `${generation === undefined ? 'E' : `E/${generation}`}:${d}\u0000${String(block).padStart(10, '0')}`;

/** A compaction (or rekey) being uploaded: its base goes straight into `epoch`, unseen. */
interface StagingRow {
  id: string;
  epoch: string;
  /** The old epoch's batches up to here are replaced by the base. */
  upTo: number;
  kid: string;
  /** Next number in the new epoch. */
  next: number;
  /** Per device, where the base reached (seq and hash of its last op). */
  devices: Record<string, { to: number; h: string }>;
  bytes: number;
  /** At most this many bytes of base (what the pharmacy stored at begin, plus room). */
  cap: number;
  startedAt: number;
  /** The last sign of life (begin or a part): the rekey lease and `compaction_busy` run from it. */
  touchedAt: number;
  /** The till compacting. */
  device: string;
}

interface BatchRow {
  cursor: number;
  d: string;
  f: number;
  to: number;
  /** Chain ends (prevHash of op f, hash of op to). */
  p?: string;
  h?: string;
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

interface PairingRow {
  exp: number;
  /** The device that claimed it (its first request signed by `pubKey`), once one has. */
  device?: string;
  /** That device's public key: only a licence listing the device with this key is handed out. */
  pubKey?: string;
  /** The device got its licence: kept a day so its till can see what became of the code. */
  used?: boolean;
  /** Other devices that tried the code after it was claimed (a photo of the screen). */
  refused?: number;
}

/** What a pairing token became, as its till sees it (`pairingStatus`). */
export interface PairingState {
  state: 'waiting' | 'claimed' | 'used' | 'expired';
  device?: string;
  /** The claimant's public key (not secret; only the till that showed the code reads this). */
  pubKey?: string;
  refused: number;
}

/** A used pairing is kept this long so its till can still read what became of it. */
export const PAIRING_USED_KEEP_MS = 24 * 60 * 60 * 1000;

/** Equal hex strings, compared without an early exit. */
function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i += 1) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

interface ExpiringRow {
  exp: number;
}

/** `X:<deviceId>`: the owner removed this device's key in the app (a signed notice, ADR-026). */
interface RemovalRow {
  pubKey: string;
  /** The notice as the signing device sent it (tills verify it themselves). */
  json: string;
  /** When this relay took it (ms): the vendor's queue keeps it `REMOVAL_QUEUE_MS` from then. */
  at?: number;
}

/** `K:<oldKid>`: the signed handoff of the key that replaced `oldKid` (ADR-026, part c). */
interface HandoffRow {
  json: string;
  oldKid: string;
  newKid: string;
  at: number;
}

/** `Y:<deviceId>`: the owner asked this device to send everything before it is removed. */
interface RemovalAskRow {
  pubKey: string;
  by: string;
  exp: number;
  /** The signed ask (`signRemovalAsk`). */
  json: string;
  /** An ask after a 24-hour request: its stamp (served only while that request stands). */
  waitFrom?: string;
}

/**
 * `W:<deviceId>`: a newer device asked to remove this (older) one; it may, from `from` plus 24
 * hours, unless cancelled (the row is then deleted). `from` is this relay's clock.
 */
interface RemovalRequestRow {
  pubKey: string;
  by: string;
  reason: 'lost' | 'broken' | 'replaced';
  from: number;
  /**
   * The requesting device's signed request (JSON, removal-notice hardening): the finishing notice
   * and the ask carry this very request.
   */
  request?: string;
  /** When a pull first carried the request to the target (its key). */
  shown?: number;
  /**
   * When the target next called after that (so it got the reply and could see the banner): the
   * 24 hours count from here.
   */
  seen?: number;
}

/**
 * May a request be finished now (ADR-026)? 24 hours over, and either the target pulled since
 * (it could see the banner and cancel) or a week has passed (it stayed offline); not lapsed.
 */
function pendingOf(r: PendingWipeRow): PendingWipe {
  return { at: r.at, due: r.due, by: r.by, forgetKey: r.forgetKey };
}

function requestMatured(r: RemovalRequestRow, now: number): boolean {
  return now >= maturesAt(r) && now < r.from + REMOVAL_REQUEST_TTL_MS;
}

/**
 * When a request may be finished: a full 24 hours after the target could see it (and not before
 * 24 hours after it was made), or a week after it was made while the target never did. One pull
 * at the last moment does not mature it at once: the target always gets a day with the banner.
 */
function maturesAt(r: RemovalRequestRow): number {
  return r.seen !== undefined
    ? Math.max(r.from + REMOVAL_WAIT_MS, r.seen + REMOVAL_WAIT_MS)
    : r.from + REMOVAL_UNSEEN_FALLBACK_MS;
}

export interface RemovalRequest {
  deviceId: string;
  pubKey: string;
  by: string;
  reason: 'lost' | 'broken' | 'replaced';
  /** When the wait started (ISO), to be copied into the notice as `waitFrom`. */
  waitFrom: string;
  /** When the removal may be made (ms): 24 hours, or a week while the target has not pulled. */
  until: number;
  /** The target pulled since the request (it could see the banner). */
  seen: boolean;
  /** When the request lapses unless finished (ms). */
  expires: number;
  /** The requesting device's signed request, to be carried by the notice (and an ask). */
  request?: unknown;
}

export type RemovalState =
  | { state: 'removed'; notice: string }
  | { state: 'waiting'; until: number }
  | { state: 'none' };

const sameRequest = (
  r: RemovalRequestRow,
  n: { by: string; pubKey: string; waitFrom?: string; request?: unknown },
): boolean =>
  r.by === n.by &&
  r.pubKey === n.pubKey &&
  new Date(r.from).toISOString() === n.waitFrom &&
  // The very request this relay took (removal-notice hardening).
  r.request !== undefined &&
  (JSON.parse(r.request) as { sig?: unknown }).sig ===
    (n.request as { sig?: unknown } | undefined)?.sig;

const requestOf = (deviceId: string, r: RemovalRequestRow): RemovalRequest => ({
  deviceId,
  pubKey: r.pubKey,
  by: r.by,
  reason: r.reason,
  waitFrom: new Date(r.from).toISOString(),
  until: maturesAt(r),
  seen: r.seen !== undefined,
  expires: r.from + REMOVAL_REQUEST_TTL_MS,
  ...(r.request !== undefined ? { request: JSON.parse(r.request) as unknown } : {}),
});

/** 423 with the signed notice: the till locks only once it has verified it (never on the code). */
const removedFail = (notice: string): Fail => ({
  ...fail(
    423,
    'device_removed',
    'This device was removed from the pharmacy. It can no longer sync.',
  ),
  notice: JSON.parse(notice) as unknown,
});

export type Fail = {
  ok: false;
  status: number;
  code: SyncErrorCode;
  message: string;
  high?: number;
  /** The hash of the device's op at `high` (so a till can check an overlap is its own chain). */
  highHash?: string;
  head?: string;
  /** With `device_removed`: the signed notice that removed this key. */
  notice?: unknown;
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

class ResetRefused extends Error {
  constructor(readonly failure: Fail) {
    super(failure.message);
  }
}

/** The last few expired compaction ids, with `id` added. */
const expiredWith = (meta: Meta, id: string): string[] => [...(meta.expired ?? []), id].slice(-8);

const rekeyBusy = (): Fail =>
  fail(409, 'rekey_in_progress', "The pharmacy's sync key is being changed. Try again shortly.");

/** The `prevHash` of every device's first op (`@dawa/core` GENESIS_HASH). */
const GENESIS_HASH = '0'.repeat(64);

const pad = (n: number): string => String(n).padStart(16, '0');
/**
 * Batch, chunk and range rows are scoped by epoch: a compaction writes its base under a new epoch
 * that nobody sees until the meta flips to it, and the old epoch's rows are deleted afterwards.
 */
const batchKey = (e: string, c: number): string => `b:${e}:${pad(c)}`;
const chunkKey = (e: string, c: number, n: number): string =>
  `c:${e}:${pad(c)}:${String(n).padStart(3, '0')}`;
const rangeKey = (e: string, d: string, f: number): string => `r:${e}:${d}\u0000${pad(f)}`;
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
    this.rate.set(`d:${device}`, d);
    // Only requests the device may make count toward the pharmacy's total, and only accepted ones:
    // one busy device cannot use up what the others may do.
    if (d > this.quotas.perDeviceMinute) return false;
    const t = this.rate.get('t') ?? 0;
    if (t >= this.quotas.perTenantMinute) return false;
    this.rate.set('t', t + 1);
    return true;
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

  /**
   * True while a rekey is under way (its staging is under another key than the pharmacy's and
   * showed signs of life within `REKEY_LEASE_MS`): old-key writes wait, so the base cannot go
   * stale under a till that keeps pushing. The lease lapses by itself if the rekeying till goes.
   */
  private async rekeyFrozen(tx: SyncStorage, meta: Meta, now: number): Promise<boolean> {
    if (meta.kid === null) return false;
    const st = await tx.get<StagingRow>('S');
    return (
      st !== undefined &&
      st.kid !== meta.kid &&
      now - st.touchedAt <= REKEY_LEASE_MS &&
      now - st.startedAt <= STAGING_LEASE_MAX_MS
    );
  }

  /**
   * Whether `cursor` is in the current epoch and at or after the last compaction's commit (the
   * base, which holds the erase ops, has been ingested).
   */
  private ingestedLastCommit(meta: Meta, cursor: string | null): boolean {
    const c = cursor === null ? null : parseCursor(cursor);
    if (!c || c.epoch !== meta.epoch || c.n > meta.head) return false;
    const last = meta.lastCommit?.epoch === meta.epoch ? parseCursor(meta.lastCommit.cursor) : null;
    return c.n >= (last?.n ?? 0);
  }

  /** Whether any op was ever recorded as erased (the flag, or the first form of the record). */
  private async anyErased(tx: SyncStorage, meta: Meta): Promise<boolean> {
    return (
      meta.erased === true ||
      (meta.erasureGeneration === undefined &&
        ((await tx.get<LegacyErasedRow>('E'))?.list.length ?? 0) > 0)
    );
  }

  /** The recorded erased ranges of `device`, clipped to `f..to`. */
  private async erasedBetween(
    tx: SyncStorage,
    device: string,
    f: number,
    to: number,
  ): Promise<[number, number][]> {
    const out: [number, number][] = [];
    const generation = (await tx.get<Meta>('m'))?.erasureGeneration;
    for (let b = Math.floor(f / ERASED_BLOCK); b <= Math.floor(to / ERASED_BLOCK); b++) {
      for (const [x, y] of rangesOf(await tx.get<ErasedBlock>(erasedKey(device, b, generation)))) {
        if (y >= f && x <= to) out.push([Math.max(x, f), Math.min(y, to)]);
      }
    }
    const legacy = generation === undefined ? await tx.get<LegacyErasedRow>('E') : undefined;
    for (const [d, seq] of legacy?.list ?? []) {
      if (d === device && seq >= f && seq <= to) out.push([seq, seq]);
    }
    return out;
  }

  /**
   * Adds erased ranges `[device, from, to]` to the record (never drops any). Ranges are merged
   * first and stored as ranges per block, so the work is per range and block, never per seq.
   */
  private async recordErased(
    tx: SyncStorage,
    ranges: readonly (readonly [string, number, number])[],
  ): Promise<void> {
    const perDevice = new Map<string, [number, number][]>();
    const add = (d: string, x: number, y: number) => {
      let list = perDevice.get(d);
      if (!list) perDevice.set(d, (list = []));
      list.push([x, y]);
    };
    for (const [d, f, t] of ranges) add(d, f, t);
    // The first, single-row form is folded in once.
    const generation = (await tx.get<Meta>('m'))?.erasureGeneration;
    const legacy = generation === undefined ? await tx.get<LegacyErasedRow>('E') : undefined;
    if (legacy) {
      for (const [d, q] of legacy.list) add(d, q, q);
      await tx.delete('E');
    }
    const blocks = new Map<string, [number, number][]>();
    for (const [d, list] of perDevice) {
      for (const [x, y] of mergeRanges(list)) {
        for (let b = Math.floor(x / ERASED_BLOCK); b <= Math.floor(y / ERASED_BLOCK); b++) {
          const k = erasedKey(d, b, generation);
          const lo = Math.max(x, b * ERASED_BLOCK);
          const hi = Math.min(y, (b + 1) * ERASED_BLOCK - 1);
          blocks.set(k, [...(blocks.get(k) ?? []), [lo, hi]]);
        }
      }
    }
    for (const [k, list] of blocks) {
      const merged = mergeRanges([...rangesOf(await tx.get<ErasedBlock>(k)), ...list]);
      await tx.put<ErasedBlock>(k, { r: merged });
    }
  }

  /**
   * A refusal if seqs `f..to` of `device` hold an op a compaction recorded as erased that the
   * batch header does not list as scrubbed (`sc`): the sender has not ingested the erasure, and
   * would upload the original again (after a wipe, or into a new base).
   */
  private async unlistedErased(
    tx: SyncStorage,
    device: string,
    f: number,
    to: number,
    sc: readonly number[] | undefined,
  ): Promise<Fail | null> {
    const listed = new Set((sc ?? []).map((i) => f + i));
    // Clipped to the batch: at most its (500) ops are looked at.
    const missing = (await this.erasedBetween(tx, device, f, to)).some(([x, y]) => {
      for (let q = x; q <= y; q++) if (!listed.has(q)) return true;
      return false;
    });
    if (missing) {
      return fail(
        409,
        'erased_op',
        'This batch holds data that was erased. Sync the erasure into this till first.',
      );
    }
    return null;
  }

  /** The sync key id this pharmacy writes under (null until the first write). */
  async kid(now: number): Promise<string | null> {
    return (await this.meta(now)).kid;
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
    /** The pushing key: refused once the owner removed it (checked again in the transaction). */
    pubKey?: string,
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
      if (await this.rekeyFrozen(tx, meta, now)) return rekeyBusy();
      // The owner removed this key while the request was on its way: its bound must not move.
      const gone = await tx.get<RemovalRow>(`X:${device}`);
      if (gone && (pubKey === undefined || gone.pubKey === pubKey)) return removedFail(gone.json);
      const high = meta.heads[device] ?? 0;
      const highHash = meta.hashes?.[device];
      if (h.to <= high) {
        const prior = await tx.get<RangeRow>(rangeKey(meta.epoch, device, h.f));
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
      const unlisted = await this.unlistedErased(tx, device, h.f, h.to, scrubbedOffsetsOf(h));
      if (unlisted !== null) return unlisted;
      if (meta.usedBytes + bytes.length > this.quotas.tenantMaxBytes) {
        return fail(413, 'quota_exceeded', 'The pharmacy has used all its cloud storage');
      }
      if (meta.dayBytes + bytes.length > this.quotas.dailyUploadBytes) {
        return fail(429, 'quota_exceeded', 'Too much was uploaded today. It continues tomorrow.');
      }

      const cursor = meta.head + 1;
      const e = meta.epoch;
      const chunks = await this.writeChunks(tx, (n) => chunkKey(e, cursor, n), bytes);
      await tx.put<BatchRow>(batchKey(e, cursor), {
        cursor,
        d: device,
        f: h.f,
        to: h.to,
        p: h.p,
        h: h.h,
        size: bytes.length,
        chunks,
      });
      await tx.put<RangeRow>(rangeKey(e, device, h.f), { cursor, to: h.to, h: h.h });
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
  ): Promise<(Omit<PullResponse, 'batches'> & { batches: RawPulledBatch[] }) | Fail> {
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
      prefix: `b:${meta.epoch}:`,
      start: batchKey(meta.epoch, after.n + 1),
      limit: SYNC_LIMITS.pullPageBatches + 1 + PULL_OWN_SKIP,
    });
    const batches: RawPulledBatch[] = [];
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
      const data = await this.readChunks(
        (n) => chunkKey(meta.epoch, row.cursor, n),
        row.size,
        row.chunks,
      );
      // Raw: the route sends a binary page, or base64 in JSON for a client that did not ask.
      batches.push({ cursor: formatCursor(meta.epoch, row.cursor), device: row.d, bytes: data });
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
   * The indexed batch that holds `seq`, for an own overlap check or a bounded history proof.
   */
  async heldBatch(device: string, seq: number, excludeErased = false): Promise<PulledBatch | null> {
    const meta = await this.store.get<Meta>('m');
    if (!meta) return null;
    const rows = await this.store.list<RangeRow>({
      prefix: `r:${meta.epoch}:${device}\u0000`,
      end: rangeKey(meta.epoch, device, seq + 1),
      reverse: true,
      limit: 1,
    });
    const range = [...rows.values()][0];
    if (!range || range.to < seq || range.cursor > meta.head) return null;
    const row = await this.store.get<BatchRow>(batchKey(meta.epoch, range.cursor));
    if (!row) return null;
    const data = await this.readChunks(
      (n) => chunkKey(meta.epoch, row.cursor, n),
      row.size,
      row.chunks,
    );
    if (excludeErased && (await this.anyErased(this.store, meta))) {
      const header = parseEnvelope(data)?.header;
      if (
        !header ||
        header.kind !== 'ops' ||
        (await this.unlistedErased(this.store, device, row.f, row.to, scrubbedOffsetsOf(header)))
      )
        return null;
    }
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
      readers: { ...((await this.store.get<Record<string, number>>(READERS_KEY)) ?? {}) },
    };
  }

  /**
   * The envelope version `device` says it reads, from its `heads` request (R2-P2): `rv`, or 1
   * when it does not say (an older app, perhaps reinstalled). Written only when it changes. A
   * device that went back to an older app makes the others write NEW batches as version 1 again
   * (after up to `COMPRESSION_CHECK_MS`), but it cannot read the version 2 batches already here:
   * going back to an older app is not supported for cloud sync once any till writes version 2
   * (ADR-026).
   */
  async noteReader(device: string, version: number): Promise<void> {
    const readers = (await this.store.get<Record<string, number>>(READERS_KEY)) ?? {};
    if (readers[device] === version) return;
    readers[device] = version;
    await this.store.put(READERS_KEY, readers);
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
    /** For a snapshot: the cursor its ledger has ingested through (null: unknown). */
    ingestedCursor: string | null = null,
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
    if (key.startsWith('beacon/') && key !== (await beaconKeyFor(device))) {
      return fail(403, 'wrong_device', 'A device writes only its own beacon');
    }
    return this.store.transaction(async (tx) => {
      const meta = await this.meta(now, tx);
      if (meta.kid !== null && meta.kid !== h.kid) {
        return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
      }
      if (await this.rekeyFrozen(tx, meta, now)) return rekeyBusy();
      if (
        key.startsWith('snapshot/') &&
        !this.ingestedLastCommit(meta, ingestedCursor) &&
        (await this.anyErased(tx, meta))
      ) {
        // Data was erased: a snapshot from a till that has not ingested the last compaction's
        // base (and so, perhaps, the erasure) may still hold it.
        return fail(
          409,
          'erased_op',
          "Catch up with the pharmacy's other tills before sending a snapshot",
        );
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

  /** Names, writers, versions and sizes of the stored blobs under `prefix` (no content). */
  async listBlobs(
    prefix: string,
  ): Promise<{ key: string; device: string; ver: number; size: number }[]> {
    const rows = await this.store.list<BlobRow>({
      prefix: `B:${prefix}`,
      limit: SYNC_LIMITS.maxBlobs + 1,
    });
    return [...rows].map(([k, r]) => ({ key: k.slice(2), device: r.d, ver: r.ver, size: r.size }));
  }

  async getBlob(key: string): Promise<Uint8Array | null> {
    if (!BLOB_KEY_RE.test(key)) return null;
    const row = await this.store.get<BlobRow>(blobKey(key));
    if (!row) return null;
    return this.readChunks((n) => blobChunkKey(key, n), row.size, row.chunks);
  }

  // ------------------------------------------------------------ compaction, rekey, wipe

  /** The pharmacy's compaction counters for today. */
  private compactDay(meta: Meta): NonNullable<Meta['cday']> {
    return meta.cday?.day === meta.day ? meta.cday : { day: meta.day, begins: 0, bytes: 0 };
  }

  /** The most one base may hold: what the pharmacy stores now, a quarter more, and some room. */
  private baseCap(meta: Meta): number {
    return Math.min(
      this.quotas.tenantMaxBytes,
      Math.ceil(meta.usedBytes * 1.25) + COMPACT_SLACK_BYTES,
    );
  }

  /** Base bytes a pharmacy may upload in a day: three full bases (a compaction, two retries). */
  private compactDayAllowance(meta: Meta): number {
    return 3 * this.baseCap(meta);
  }

  /**
   * Starts a compaction (or a rekey) by `device`: a till will upload a base that replaces this
   * epoch's batches up to the current head (returned as `upTo`), sealed under key `kid` (another
   * kid is a rekey: old-key writes wait from now on). The base is written straight into a new
   * epoch nobody sees until `commitCompaction`. Another till's compaction still under way is
   * left alone (`compaction_busy`, retryable); an abandoned one is dropped. At most
   * `COMPACT_BEGINS_PER_DAY` a day.
   */
  async beginCompaction(
    device: string,
    kid: string,
    now: number,
    /** Only check that it may begin (the day's counts, another till's compaction): nothing starts. */
    check = false,
  ): Promise<{ ok: true; id: string; upTo: string } | Fail> {
    if (!KID_RE.test(kid)) return fail(400, 'invalid_request', 'Bad key id');
    const r = await this.store.transaction(async (tx) => {
      const meta = await this.meta(now, tx);
      const cday = this.compactDay(meta);
      if (cday.begins >= COMPACT_BEGINS_PER_DAY) {
        return fail(429, 'daily_limit', 'Too many compactions today. It continues tomorrow.');
      }
      const rekey = meta.kid !== null && kid !== meta.kid;
      if (rekey && (cday.rekeys ?? 0) >= REKEYS_PER_DAY) {
        return fail(429, 'daily_limit', 'Too many key changes today. It continues tomorrow.');
      }
      const prior = await tx.get<StagingRow>('S');
      if (
        prior &&
        prior.device !== device &&
        now - prior.touchedAt <= REKEY_LEASE_MS &&
        now - prior.startedAt <= STAGING_LEASE_MAX_MS
      ) {
        return fail(409, 'compaction_busy', 'Another till is compacting. Try again shortly.');
      }
      // A till checks first, before it reads the whole history (#131 review M2).
      if (check) return { ok: true as const, id: '', upTo: '' };
      // An abandoned staging that wrote nothing leaves nothing to delete.
      if (prior && prior.next > 1) meta.garbage = [...(meta.garbage ?? []), prior.epoch];
      if (prior && now - prior.startedAt > STAGING_TTL_MS)
        meta.expired = expiredWith(meta, prior.id);
      const row: StagingRow = {
        id: newEpoch() + newEpoch(),
        epoch: newEpoch(),
        upTo: meta.head,
        kid,
        next: 1,
        devices: {},
        bytes: 0,
        cap: this.baseCap(meta),
        startedAt: now,
        touchedAt: now,
        device,
      };
      meta.cday = {
        ...cday,
        begins: cday.begins + 1,
        ...(rekey ? { rekeys: (cday.rekeys ?? 0) + 1 } : {}),
      };
      await tx.put('S', row);
      await tx.put('m', meta);
      return { ok: true as const, id: row.id, upTo: formatCursor(meta.epoch, meta.head) };
    });
    await this.scheduleGc(now);
    return r;
  }

  /**
   * The compaction `id`, or why it is gone: `compaction_expired` when it ran out of time (the
   * relay drops a compaction an hour after its begin: the line was too slow; retrying on it would
   * fail again), else `compaction_stale` (another till's compaction replaced it, or a wipe).
   */
  private async staging(tx: SyncStorage, id: string, now: number): Promise<StagingRow | Fail> {
    const row = await tx.get<StagingRow>('S');
    if (row && row.id === id) {
      if (now - row.startedAt <= STAGING_TTL_MS) return row;
      return fail(409, 'compaction_expired', 'The compaction ran out of time on this connection.');
    }
    const meta = await tx.get<Meta>('m');
    if (meta?.expired?.includes(id)) {
      return fail(409, 'compaction_expired', 'The compaction ran out of time on this connection.');
    }
    return fail(409, 'compaction_stale', 'No compaction in progress. Start again.');
  }

  /**
   * One part of the base: a sealed segment of one device's ops (any device: the compacting till
   * re-seals everyone's, carrying the original device signatures inside). Per device the parts
   * must continue the chain from genesis by seq and hash, exactly like batches. Counted against
   * the base's cap and the day's compaction allowance.
   */
  async compactionPart(
    id: string,
    bytes: Uint8Array,
    now: number,
  ): Promise<{ ok: true; n: number } | Fail> {
    if (bytes.length > SYNC_LIMITS.maxBatchBytes)
      return fail(413, 'too_large', 'The part is too large');
    const env = parseEnvelope(bytes);
    if (!env || env.header.kind !== 'ops') return fail(400, 'invalid_request', 'Not a sealed part');
    const h = env.header;
    if (h.t !== this.tenant) return fail(403, 'wrong_tenant', 'The part is for another pharmacy');
    return this.store.transaction(async (tx) => {
      const st = await this.staging(tx, id, now);
      if (!('id' in st)) return st;
      if (h.kid !== st.kid) return fail(409, 'wrong_key', 'The part is sealed under another key');
      const meta = await this.meta(now, tx);
      // A base holds only what the relay holds: devices it knows, up to their heads. (So a till
      // cannot keep a staging, and a rekey's hold on writes, alive with made-up parts.)
      const known = meta.heads[h.d];
      if (known === undefined || h.to > known) {
        return fail(409, 'wrong_device', 'The base holds ops the relay does not hold');
      }
      const prev = st.devices[h.d] ?? { to: 0, h: GENESIS_HASH };
      if (h.f !== prev.to + 1 || h.p !== prev.h) {
        return fail(409, 'fork', "The base does not continue this device's chain", prev.to);
      }
      const unlisted = await this.unlistedErased(tx, h.d, h.f, h.to, scrubbedOffsetsOf(h));
      if (unlisted !== null) return unlisted;
      if (st.bytes + bytes.length > st.cap) {
        return fail(413, 'quota_exceeded', 'The base is larger than what the pharmacy stores');
      }
      const cday = this.compactDay(meta);
      if (cday.bytes + bytes.length > this.compactDayAllowance(meta)) {
        return fail(429, 'quota_exceeded', 'Too much was compacted today. It continues tomorrow.');
      }
      const n = st.next;
      const chunks = await this.writeChunks(tx, (k) => chunkKey(st.epoch, n, k), bytes);
      await tx.put<BatchRow>(batchKey(st.epoch, n), {
        cursor: n,
        d: h.d,
        f: h.f,
        to: h.to,
        p: h.p,
        h: h.h,
        size: bytes.length,
        chunks,
      });
      await tx.put<RangeRow>(rangeKey(st.epoch, h.d, h.f), { cursor: n, to: h.to, h: h.h });
      st.next = n + 1;
      st.devices = { ...st.devices, [h.d]: { to: h.to, h: h.h } };
      st.bytes += bytes.length;
      st.touchedAt = now;
      await tx.put('S', st);
      meta.cday = { ...cday, bytes: cday.bytes + bytes.length };
      await tx.put('m', meta);
      return { ok: true as const, n };
    });
  }

  /**
   * Swaps the base in, in one transaction: checks that for every device the base ends exactly
   * where the chain continues (into the batches pushed since `upTo`, or at the device's head),
   * copies those later batches after the base, deletes every blob (they may hold erased data, or
   * be under the old key), records the ops the base scrubbed (`erased`, so an unscrubbed copy is
   * refused from now on), and flips to the new epoch. The old epoch's rows are deleted afterwards
   * by the alarm. A rekey needs nothing pushed under the old key since it began (its lease holds
   * such writes back while it is alive). A retried commit of the same id gets the same answer.
   */
  async commitCompaction(
    id: string,
    /** Ranges `[device, from, to]` of ops the base scrubbed. */
    erased: readonly (readonly [string, number, number])[],
    now: number,
    /**
     * A rekey's signed key handoff (ADR-026, part c), already checked by the caller against the
     * requesting device's licence. Required when the base changes the key id.
     */
    handoff?: { json: string; oldKid: string; newKid: string },
  ): Promise<{ ok: true; cursor: string; epoch: string } | Fail> {
    const r = await this.store.transaction(async (tx) => {
      const st = await this.staging(tx, id, now);
      const meta = await this.meta(now, tx);
      if (!('id' in st)) {
        const last = meta.lastCommit;
        if (last?.id === id && last.epoch === meta.epoch) {
          return { ok: true as const, cursor: last.cursor, epoch: last.epoch };
        }
        return st;
      }
      const tailRows = [
        ...(
          await tx.list<BatchRow>({
            prefix: `b:${meta.epoch}:`,
            start: batchKey(meta.epoch, st.upTo + 1),
          })
        ).values(),
      ].filter((row) => row.cursor <= meta.head);
      const stale = (msg: string) => fail(409, 'compaction_stale', msg);
      const rekeying = st.kid !== meta.kid && meta.kid !== null;
      if (
        rekeying
          ? handoff === undefined || handoff.oldKid !== meta.kid || handoff.newKid !== st.kid
          : handoff !== undefined
      ) {
        // The tills never see a new key id without its handoff, nor a handoff the relay ignores.
        return fail(400, 'invalid_request', 'A key change needs its signed handoff, for this key');
      }
      if (st.kid !== meta.kid && meta.kid !== null && tailRows.length > 0) {
        // Past its longest hold, old-key writes got in: the upload was too slow for the hold.
        if (now - st.startedAt > STAGING_LEASE_MAX_MS) {
          return fail(
            409,
            'compaction_expired',
            'The key change took longer than other tills can be held; they wrote meanwhile.',
          );
        }
        return stale('New batches arrived under the old key. Start the rekey again.');
      }
      const firstTail = new Map<string, BatchRow>();
      for (const row of tailRows) if (!firstTail.has(row.d)) firstTail.set(row.d, row);
      const devices = new Set([...Object.keys(meta.heads), ...Object.keys(st.devices)]);
      for (const d of devices) {
        const base = st.devices[d] ?? { to: 0, h: GENESIS_HASH };
        const t = firstTail.get(d);
        if (t) {
          if (t.f !== base.to + 1 || t.p !== base.h) {
            return stale('The base does not meet the batches pushed since. Start again.');
          }
        } else if (
          base.to !== (meta.heads[d] ?? 0) ||
          base.h !== (base.to === 0 ? GENESIS_HASH : meta.hashes?.[d])
        ) {
          return stale("The base does not end at a device's head. Start again.");
        }
      }
      for (const [d, f, t] of erased) {
        if (f < 1 || t < f || (st.devices[d]?.to ?? 0) < t) {
          return fail(400, 'invalid_request', 'An erased op is not in the base');
        }
      }
      let n = st.next;
      let bytes = st.bytes;
      for (const row of tailRows) {
        const data = await this.readChunksFrom(
          tx,
          (k) => chunkKey(meta.epoch, row.cursor, k),
          row.size,
          row.chunks,
        );
        const chunks = await this.writeChunks(tx, (k) => chunkKey(st.epoch, n, k), data);
        await tx.put<BatchRow>(batchKey(st.epoch, n), { ...row, cursor: n, chunks });
        if (row.h !== undefined) {
          await tx.put<RangeRow>(rangeKey(st.epoch, row.d, row.f), {
            cursor: n,
            to: row.to,
            h: row.h,
          });
        }
        bytes += row.size;
        n++;
      }
      await this.deleteAllBlobs(tx);
      // Never trimmed: dropping a record would let the original be uploaded again.
      if (erased.length > 0) await this.recordErased(tx, erased);
      const cursor = formatCursor(st.epoch, n - 1);
      const next: Meta = {
        ...meta,
        epoch: st.epoch,
        head: n - 1,
        usedBytes: bytes,
        kid: st.kid,
        garbage: [...(meta.garbage ?? []), meta.epoch],
        lastCommit: { id, cursor, epoch: st.epoch },
        ...(erased.length > 0 || meta.erased ? { erased: true } : {}),
      };
      await tx.put('m', next);
      await tx.delete('S');
      if (rekeying && handoff) await this.keepHandoff(tx, handoff, now);
      return { ok: true as const, cursor, epoch: st.epoch };
    });
    await this.scheduleGc(now);
    return r;
  }

  /**
   * Keeps a key handoff as `K:<oldKid>` (through wipes and compactions), the newest
   * `MAX_REKEY_CHAIN` only: a till away longer is paired again by QR.
   */
  private async keepHandoff(
    tx: SyncStorage,
    handoff: { json: string; oldKid: string; newKid: string },
    now: number,
  ): Promise<void> {
    await tx.put<HandoffRow>(`K:${handoff.oldKid}`, { ...handoff, at: now });
    const rows = [...(await tx.list<HandoffRow>({ prefix: 'K:' })).entries()].sort(
      ([, a], [, b]) => b.at - a.at,
    );
    const drop = rows.slice(MAX_REKEY_CHAIN).map(([k]) => k);
    if (drop.length > 0) await tx.delete(drop);
  }

  /** The key handoffs from `kid` on, oldest first, as signed (each till checks them). */
  async handoffsFrom(kid: string): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    let at = kid;
    while (out.length < MAX_REKEY_CHAIN && !seen.has(at)) {
      seen.add(at);
      const row = await this.store.get<HandoffRow>(`K:${at}`);
      if (!row) break;
      out.push(row.json);
      at = row.newKid;
    }
    return out;
  }

  /**
   * Wipes the pharmacy's cloud copy: every batch, blob, pairing and compaction in progress; the
   * storage is freed (by the alarm) and counted back at once. Kept: the licence revision mark and
   * the newest licence (so a removed device stays out), single-use nonces, the record of erased
   * ops (an unscrubbed copy is still refused) and the sync key id, unless `forgetKey` (the owner
   * is pairing the tills with a new key). A new epoch starts: tills start over, and pushing again
   * from their ledgers rebuilds the copy.
   */
  async wipe(now: number, forgetKey = false): Promise<{ epoch: string }> {
    const result = await this.store.transaction(async (tx) =>
      this.wipeInTransaction(tx, await this.meta(now, tx), forgetKey),
    );
    await this.scheduleGc(now);
    return result;
  }

  /**
   * Asks for a wipe: it runs `WIPE_WAIT_MS` later (from the alarm), unless a till cancels it
   * first. Every till sees it on its pulls meanwhile. Asking again while one waits changes nothing
   * and answers the one that waits.
   */
  async requestWipe(device: string, now: number, forgetKey = false): Promise<PendingWipe> {
    const row = await this.store.transaction(async (tx) => {
      const held = await tx.get<PendingWipeRow>('V');
      if (held) return held;
      const fresh: PendingWipeRow = {
        at: now,
        due: now + WIPE_WAIT_MS,
        by: device,
        forgetKey,
        kid: (await this.meta(now, tx)).kid,
      };
      await tx.put('V', fresh);
      return fresh;
    });
    const cur = await this.store.getAlarm();
    if (cur === null || cur > row.due) await this.store.setAlarm(row.due);
    return pendingOf(row);
  }

  /** The wipe that waits, if any (shown on every till's pulls). */
  async pendingWipe(): Promise<PendingWipe | null> {
    const row = await this.store.get<PendingWipeRow>('V');
    return row ? pendingOf(row) : null;
  }

  /** Cancels the wipe that waits. Says whether there was one. */
  async cancelWipe(): Promise<'cancelled' | 'none'> {
    return this.store.transaction(async (tx) => {
      if (!(await tx.get<PendingWipeRow>('V'))) return 'none';
      await tx.delete('V');
      return 'cancelled';
    });
  }

  /**
   * From the alarm: runs the wipe that waits once it is due. One asked for under a sync key that
   * has since changed is dropped (its till was on a key the pharmacy no longer uses).
   */
  async runDueWipe(now: number): Promise<{ epoch: string } | null> {
    const row = await this.store.get<PendingWipeRow>('V');
    if (!row || now < row.due) return null;
    const result = await this.store.transaction(async (tx) => {
      const held = await tx.get<PendingWipeRow>('V');
      if (!held || now < held.due) return null;
      const meta = await this.meta(now, tx);
      if (held.kid !== null && held.kid !== meta.kid) {
        await tx.delete('V');
        return null;
      }
      return this.wipeInTransaction(tx, meta, held.forgetKey);
    });
    if (result) await this.scheduleGc(now);
    return result;
  }

  /** When the wipe that waits is due (for the alarm), or null. */
  async wipeDue(): Promise<number | null> {
    return (await this.store.get<PendingWipeRow>('V'))?.due ?? null;
  }

  private async wipeInTransaction(
    tx: SyncStorage,
    meta: Meta,
    forgetKey: boolean,
    reset?: PharmacyReset,
  ): Promise<{ epoch: string }> {
    // Whatever wipes the copy settles a wipe that was waiting.
    await tx.delete('V');
    const garbage = [...(meta.garbage ?? []), meta.epoch];
    const st = await tx.get<StagingRow>('S');
    if (st && st.next > 1) garbage.push(st.epoch);
    await tx.delete('S');
    await this.deleteAllBlobs(tx);
    if (forgetKey || reset) {
      // Every till is paired again with a new key: no handoff leads anywhere any more.
      const handoffs = [...(await tx.list({ prefix: 'K:' })).keys()];
      if (handoffs.length > 0) await tx.delete(handoffs);
    }
    const pairings = [...(await tx.list({ prefix: 'P:' })).keys()];
    for (let i = 0; i < pairings.length; i += DELETE_BATCH) {
      await tx.delete(pairings.slice(i, i + DELETE_BATCH));
    }
    const fresh: Meta = {
      epoch: newEpoch(),
      head: 0,
      heads: {},
      usedBytes: 0,
      kid: reset?.newKid ?? (forgetKey ? null : meta.kid),
      day: meta.day,
      dayBytes: meta.dayBytes,
      garbage,
      ...(meta.cday ? { cday: meta.cday } : {}),
      ...(!reset && meta.erased ? { erased: true } : {}),
      ...(reset || meta.erasureGeneration
        ? { erasureGeneration: reset?.id ?? meta.erasureGeneration }
        : {}),
    };
    await tx.put('m', fresh);
    return { epoch: fresh.epoch };
  }

  /** A completed request can be read using its old key, but can never wipe a second time. */
  async resetPharmacy(
    reset: PharmacyReset,
    licence: Licence,
    pubKey: string,
    now: number,
  ): Promise<{ ok: true; epoch: string; duplicate: boolean } | Fail> {
    try {
      const result = await this.store.transaction(async (tx) => {
        const resultKey = `reset:${reset.id}`;
        const prior = await tx.get<{ sig: string; pubKey: string; epoch: string }>(resultKey);
        if (prior) {
          return prior.sig === reset.sig && prior.pubKey === pubKey
            ? { ok: true as const, epoch: prior.epoch, duplicate: true }
            : fail(409, 'invalid_request', 'This reset ID was already used');
        }

        const age = reset.at === undefined ? Infinity : now - Date.parse(reset.at);
        if (age > PHARMACY_RESET_MAX_AGE_MS) {
          return fail(
            409,
            'reset_expired',
            "Nothing was erased. Start over again when you're online.",
          );
        }
        if (age < -REMOVAL_NOTICE_SKEW_MS) {
          return fail(
            403,
            'removal_refused',
            'Check the date and time on this device before starting over.',
          );
        }

        const meta = await this.meta(now, tx);
        if (meta.kid !== null && meta.kid !== reset.oldKid) {
          return fail(409, 'wrong_key', 'This device uses a different sync key. Pair it again.');
        }
        const removed = await tx.get<RemovalRow>(`X:${reset.by}`);
        if (removed?.pubKey === pubKey) return removedFail(removed.json);

        const targets = new Set<string>();
        for (const notice of reset.notices) {
          const verified = verifyRemovalNotice(notice, licence);
          if (now - Date.parse(notice.at) > REMOVAL_NOTICE_SKEW_MS) {
            throw new ResetRefused(
              fail(
                409,
                'reset_expired',
                "Nothing was erased. Start over again when you're online.",
              ),
            );
          }
          if (
            !verified.ok ||
            notice.by !== reset.by ||
            notice.deviceId === reset.by ||
            notice.reason !== 'pharmacy_started_over' ||
            targets.has(notice.deviceId) ||
            Math.abs(Date.parse(notice.at) - now) > REMOVAL_NOTICE_SKEW_MS
          ) {
            throw new ResetRefused(fail(403, 'removal_refused', 'A reset notice is not valid'));
          }
          targets.add(notice.deviceId);
          const result = await this.recordRemovalInTransaction(
            tx,
            notice,
            JSON.stringify(notice),
            licence.devices,
            now,
          );
          if (!result.ok) throw new ResetRefused(result);
        }
        for (const device of licence.devices) {
          if (
            device.deviceId !== reset.by &&
            !(await this.removedKey(device.deviceId, device.pubKey, tx))
          ) {
            throw new ResetRefused(
              fail(403, 'removal_refused', 'The reset must remove every other device'),
            );
          }
        }

        // Forget the old key and reserve the replacement immediately. An old in-flight owner push
        // must not re-pin the old key or let its old sequence claim a slot in the new ledger.
        const { epoch } = await this.wipeInTransaction(tx, meta, true, reset);
        await tx.put(resultKey, { sig: reset.sig, pubKey, epoch, exp: now + RESET_RESULT_TTL_MS });
        return { ok: true as const, epoch, duplicate: false };
      });
      if (result.ok && !result.duplicate) await this.scheduleGc(now);
      return result;
    } catch (error) {
      if (error instanceof ResetRefused) return error.failure;
      throw error;
    }
  }

  private async deleteAllBlobs(tx: SyncStorage): Promise<void> {
    for (const prefix of ['B:', 'C:']) {
      const keys = [...(await tx.list({ prefix })).keys()];
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        await tx.delete(keys.slice(i, i + DELETE_BATCH));
      }
    }
  }

  private async readChunksFrom(
    tx: SyncStorage,
    key: (n: number) => string,
    size: number,
    chunks: number,
  ): Promise<Uint8Array> {
    const out = new Uint8Array(size);
    for (let n = 0; n < chunks; n++) {
      const part = await tx.get<Uint8Array>(key(n));
      if (!part) throw new Error('A stored part is missing');
      out.set(part, n * CHUNK_BYTES);
    }
    return out;
  }

  private async scheduleGc(now: number): Promise<void> {
    const m = await this.store.get<Meta>('m');
    if (!m?.garbage?.length) return;
    const cur = await this.store.getAlarm();
    if (cur === null || cur > now + GC_STEP_MS) await this.store.setAlarm(now + GC_STEP_MS);
  }

  /**
   * Deletes up to `GC_BATCH` rows of abandoned epochs, oldest first (several small epochs in one
   * run). True while garbage remains. Also abandons a compaction that was started but never
   * finished.
   */
  async gcStep(now: number): Promise<boolean> {
    const st = await this.store.get<StagingRow>('S');
    const meta = await this.store.get<Meta>('m');
    if (!meta) return false;
    const garbage = [...(meta.garbage ?? [])];
    let expired = meta.expired;
    if (st && now - st.startedAt > STAGING_TTL_MS) {
      if (st.next > 1) garbage.push(st.epoch);
      expired = expiredWith(meta, st.id);
      await this.store.delete('S');
    }
    let deleted = 0;
    while (garbage.length > 0 && deleted < GC_BATCH) {
      const e = garbage[0] as string;
      let rest = false;
      for (const prefix of [`b:${e}:`, `c:${e}:`, `r:${e}:`]) {
        const want = GC_BATCH - deleted;
        const keys = [...(await this.store.list({ prefix, limit: want })).keys()];
        for (let i = 0; i < keys.length; i += DELETE_BATCH) {
          await this.store.delete(keys.slice(i, i + DELETE_BATCH));
        }
        deleted += keys.length;
        if (keys.length === want) {
          rest = true;
          break;
        }
      }
      if (rest) break;
      garbage.shift();
    }
    if (garbage.length !== (meta.garbage ?? []).length || deleted > 0 || expired !== meta.expired) {
      const latest = (await this.store.get<Meta>('m')) ?? meta;
      // Only drop what this run finished: a compaction may have added an epoch meanwhile.
      const finished = (meta.garbage ?? []).filter((e) => !garbage.includes(e));
      const kept = (latest.garbage ?? []).filter((e) => !finished.includes(e));
      const added = garbage.filter((e) => !kept.includes(e));
      await this.store.put('m', {
        ...latest,
        garbage: [...kept, ...added],
        ...(expired ? { expired } : {}),
      });
    }
    if (garbage.length > 0) return true;

    // A reset opens a new erasure namespace. Check which is active in the same transaction
    // that deletes the old ones, so a concurrent reset cannot switch the namespace underneath it.
    if (meta.erasureGeneration === undefined) return false;
    return this.store.transaction(async (tx) => {
      const generation = (await tx.get<Meta>('m'))?.erasureGeneration;
      if (generation === undefined) return false;
      const active = `E/${generation}:`;
      const keys = [
        ...((await tx.get('E')) !== undefined ? ['E'] : []),
        ...(await tx.list({ prefix: 'E:', limit: GC_BATCH })).keys(),
        ...(await tx.list({ prefix: 'E/', end: active, limit: GC_BATCH })).keys(),
        ...(await tx.list({ prefix: 'E/', start: `${active}￿`, limit: GC_BATCH })).keys(),
      ];
      const batch = keys.slice(0, GC_BATCH);
      for (let i = 0; i < batch.length; i += DELETE_BATCH) {
        await tx.delete(batch.slice(i, i + DELETE_BATCH));
      }
      return keys.length > GC_BATCH;
    });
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

  /**
   * The first removal bound (a device newly removed in a licence revision) that is not the head
   * this relay holds of that device, with that head; null when every new bound matches. A bound
   * the newest remembered revision already carries is not checked again (a wipe or compaction may
   * have moved the relay's copy since; the tills hold the ops).
   */
  async removalBoundMismatch(
    removed: ReadonlyArray<{ deviceId: string; pubKey: string; lastSeq: number; lastHash: string }>,
    now: number,
  ): Promise<{ device: string; seq: number; hash: string } | null> {
    if (removed.length === 0) return null;
    // Only a bound IDENTICAL to one the remembered revision carries is taken as already checked:
    // a device removed, added back and removed again gets a new bound, checked like any other.
    const known = new Set<string>();
    const prev = await this.newestLicence();
    if (prev) {
      try {
        const p = JSON.parse(prev) as {
          removed?: Array<{ deviceId: string; pubKey: string; lastSeq: number; lastHash: string }>;
        };
        for (const r of p.removed ?? []) {
          known.add(`${r.deviceId}|${r.pubKey}|${String(r.lastSeq)}|${r.lastHash}`);
        }
      } catch {
        // An unreadable stored licence: check every bound.
      }
    }
    const meta = await this.meta(now);
    for (const r of removed) {
      if (known.has(`${r.deviceId}|${r.pubKey}|${String(r.lastSeq)}|${r.lastHash}`)) continue;
      const seq = meta.heads[r.deviceId] ?? 0;
      const hash = seq > 0 ? (meta.hashes?.[r.deviceId] ?? '') : '';
      if (r.lastSeq !== seq || r.lastHash !== hash) return { device: r.deviceId, seq, hash };
    }
    return null;
  }

  /**
   * Refuses a device's requests for a while (`FREEZE_MS`): the vendor is removing it and settling
   * its bound (ADR-026). Only that device: the other tills keep syncing.
   */
  async freezeDevice(device: string, now: number): Promise<void> {
    await this.store.put<ExpiringRow>(`Z:${device}`, { exp: now + REMOVAL_FREEZE_MS });
  }

  async isFrozen(device: string, now: number): Promise<boolean> {
    const row = await this.store.get<ExpiringRow>(`Z:${device}`);
    return row !== undefined && row.exp > now;
  }

  /** The revision number of the newest licence this relay remembers, or null. */
  async newestRevision(): Promise<number | null> {
    return (await this.store.get<LicenceRow>('L'))?.rev ?? null;
  }

  async newestLicence(): Promise<string | null> {
    return (await this.store.get<LicenceRow>('L'))?.json ?? null;
  }

  // ------------------------------------------------------------ owner removals (ADR-026)

  /**
   * Is this device's key removed by the owner? With no key given, any removal of the device id
   * counts (the safe answer).
   */
  async removedKey(
    device: string,
    pubKey?: string,
    tx: SyncStorage = this.store,
  ): Promise<boolean> {
    const row = await tx.get<RemovalRow>(`X:${device}`);
    return row !== undefined && (pubKey === undefined || row.pubKey === pubKey);
  }

  /** Every owner removal notice held, as sent (tills verify them against their licence). */
  async removalNotices(): Promise<string[]> {
    const rows = await this.store.list<RemovalRow>({ prefix: 'X:' });
    return [...rows.values()].map((r) => r.json);
  }

  /**
   * Records an owner's removal of a device (the caller verified the signed notice and the rule
   * of who may remove whom against the signer's licence). In one transaction: the stated bound
   * must be the head this relay holds of that device (else 409 `removal_bound` with the head, so
   * the app signs again), and at least one listed device must stay. From then on the device is
   * refused (`device_removed`), so the bound cannot move. The first notice for a key stands; the
   * same key removed again is answered with it.
   */
  async recordRemoval(
    notice: {
      deviceId: string;
      pubKey: string;
      lastSeq: number;
      lastHash: string;
      by: string;
      waitFrom?: string;
      request?: unknown;
    },
    json: string,
    listed: ReadonlyArray<{ deviceId: string; pubKey: string }>,
    now: number,
  ): Promise<{ ok: true; notice: string; duplicate: boolean } | Fail> {
    return this.store.transaction((tx) =>
      this.recordRemovalInTransaction(tx, notice, json, listed, now),
    );
  }

  private async recordRemovalInTransaction(
    tx: SyncStorage,
    notice: {
      deviceId: string;
      pubKey: string;
      lastSeq: number;
      lastHash: string;
      by: string;
      waitFrom?: string;
      request?: unknown;
    },
    json: string,
    listed: ReadonlyArray<{ deviceId: string; pubKey: string }>,
    now: number,
  ): Promise<{ ok: true; notice: string; duplicate: boolean } | Fail> {
    const held = await tx.get<RemovalRow>(`X:${notice.deviceId}`);
    if (held && held.pubKey === notice.pubKey) {
      return { ok: true as const, notice: held.json, duplicate: true };
    }
    if (notice.waitFrom !== undefined) {
      // A newer device removing an older one: the request this relay stamped, by that device,
      // for that key, not cancelled, and the 24 hours over by this relay's clock.
      const req = await tx.get<RemovalRequestRow>(`W:${notice.deviceId}`);
      if (!req || !sameRequest(req, notice) || !requestMatured(req, now)) {
        return fail(
          409,
          'removal_refused',
          'The 24-hour wait is not over, or the request was cancelled',
        );
      }
    }
    let staying = 0;
    for (const d of listed) {
      if (d.deviceId === notice.deviceId) continue;
      const gone = await tx.get<RemovalRow>(`X:${d.deviceId}`);
      if (!gone || gone.pubKey !== d.pubKey) staying += 1;
    }
    if (staying === 0) {
      return fail(
        409,
        'removal_refused',
        'This is the only device left on the pharmacy, so it cannot be removed',
      );
    }
    const meta = await this.meta(now, tx);
    const seq = meta.heads[notice.deviceId] ?? 0;
    const hash = seq > 0 ? (meta.hashes?.[notice.deviceId] ?? '') : '';
    if (notice.lastSeq !== seq || notice.lastHash !== hash) {
      return fail(
        409,
        'removal_bound',
        'The device sent more changes meanwhile: sign the removal again with its last one',
        seq,
        hash,
      );
    }
    await tx.put<RemovalRow>(`X:${notice.deviceId}`, { pubKey: notice.pubKey, json, at: now });
    // Requests this device made lapse with it (a removed thief's request leaves no banner).
    const made = [...(await tx.list<RemovalRequestRow>({ prefix: 'W:' }))]
      .filter(([, r]) => r.by === notice.deviceId)
      .map(([k]) => k);
    await tx.delete([`Y:${notice.deviceId}`, `W:${notice.deviceId}`, ...made]);
    return { ok: true as const, notice: json, duplicate: false };
  }

  /**
   * The owner asks a device to send everything it holds, then remove itself (broken or replaced,
   * ADR-026): kept for `REMOVAL_GRACE_MS`. The device sees it on its next pull (or its socket) and
   * retires itself after pushing; the remover blocks it at its head if it does not in time.
   */
  async askRemoval(
    target: { deviceId: string; pubKey: string },
    by: string,
    /** The ask as the asking device signed it (the target verifies it before it acts). */
    json: string,
    until: number,
    now: number,
  ): Promise<RemovalState> {
    const held = await this.removalState(target.deviceId, now);
    if (held.state !== 'none') return held;
    const exp = Math.min(until, now + REMOVAL_GRACE_MS + 5 * 60_000);
    const waitFrom = (JSON.parse(json) as { waitFrom?: string }).waitFrom;
    await this.store.put<RemovalAskRow>(`Y:${target.deviceId}`, {
      pubKey: target.pubKey,
      by,
      exp,
      json,
      ...(waitFrom !== undefined ? { waitFrom } : {}),
    });
    return { state: 'waiting', until: exp };
  }

  /**
   * A newer device asks to remove an older one (ADR-026): the 24-hour wait starts now, by this
   * relay's clock. Asked again, the same request stands; a removed device says so.
   */
  async requestRemoval(
    target: { deviceId: string; pubKey: string },
    by: string,
    reason: RemovalRequestRow['reason'],
    now: number,
    /** The requesting device's signed request (JSON), verified by the caller. */
    request: string,
  ): Promise<{ state: 'removed'; notice: string } | ({ state: 'requested' } & RemovalRequest)> {
    const x = await this.store.get<RemovalRow>(`X:${target.deviceId}`);
    if (x && x.pubKey === target.pubKey) return { state: 'removed', notice: x.json };
    let row = await this.store.get<RemovalRequestRow>(`W:${target.deviceId}`);
    if (
      !row ||
      row.pubKey !== target.pubKey ||
      row.by !== by ||
      row.request === undefined ||
      now >= row.from + REMOVAL_REQUEST_TTL_MS
    ) {
      row = { pubKey: target.pubKey, by, reason, from: now, request };
      await this.store.put<RemovalRequestRow>(`W:${target.deviceId}`, row);
    }
    return { state: 'requested', ...requestOf(target.deviceId, row) };
  }

  /**
   * Is there a matured request by `by` for this key with exactly this stamp? Lets a newer device
   * ask the older one to send everything first (the owner's "sync first", ADR-026).
   */
  async maturedRequest(
    target: { deviceId: string; pubKey: string; by: string; waitFrom: string; request?: unknown },
    now: number,
  ): Promise<boolean> {
    const req = await this.store.get<RemovalRequestRow>(`W:${target.deviceId}`);
    return req !== undefined && sameRequest(req, target) && requestMatured(req, now);
  }

  /** The target pulled: a request to remove its key could be seen (recorded once). */
  async markRequestShown(device: string, pubKey: string | undefined, now: number): Promise<void> {
    const req = await this.store.get<RemovalRequestRow>(`W:${device}`);
    if (!req || req.shown !== undefined || req.pubKey !== pubKey) return;
    await this.store.put<RemovalRequestRow>(`W:${device}`, { ...req, shown: now });
  }

  /**
   * The target made another authenticated call after the pull that carried the request: it got
   * that reply, so it could see the banner. From now on the 24 hours count (`maturesAt`).
   */
  async confirmRequestSeen(device: string, pubKey: string | undefined, now: number): Promise<void> {
    const req = await this.store.get<RemovalRequestRow>(`W:${device}`);
    if (!req || req.seen !== undefined || req.shown === undefined || req.pubKey !== pubKey) return;
    if (now < req.shown) return;
    await this.store.put<RemovalRequestRow>(`W:${device}`, { ...req, seen: now });
  }

  /**
   * Cancels a request to remove this device, and any ask it already authorised (that device
   * then never retires on it). Says what was there: cancelled, already removed, or nothing.
   */
  async cancelRemovalRequest(
    deviceId: string,
    /** The key the licence lists for it now: an earlier key's removal is not "already removed". */
    currentKey?: string,
  ): Promise<'cancelled' | 'removed' | 'none'> {
    return this.store.transaction(async (tx) => {
      const row = await tx.get<RemovalRequestRow>(`W:${deviceId}`);
      if (!row) {
        const gone = await tx.get<RemovalRow>(`X:${deviceId}`);
        return gone && (currentKey === undefined || gone.pubKey === currentKey)
          ? 'removed'
          : 'none';
      }
      const ask = await tx.get<RemovalAskRow>(`Y:${deviceId}`);
      const keys = [`W:${deviceId}`];
      if (ask?.waitFrom !== undefined) keys.push(`Y:${deviceId}`);
      await tx.delete(keys);
      return 'cancelled';
    });
  }

  /**
   * Every live request to remove an older device (shown on the tills). Dropped here: lapsed ones
   * (`REMOVAL_REQUEST_TTL_MS`), and ones whose target key or requester the licence no longer lists,
   * or whose requester was removed.
   */
  async removalRequests(
    now: number,
    listed: ReadonlyArray<{ deviceId: string; pubKey: string }>,
  ): Promise<RemovalRequest[]> {
    const rows = await this.store.list<RemovalRequestRow>({ prefix: 'W:' });
    const keep: RemovalRequest[] = [];
    const drop: string[] = [];
    for (const [k, r] of rows) {
      const deviceId = k.slice(2);
      const byKey = listed.find((d) => d.deviceId === r.by)?.pubKey;
      // The requester-removed test below is defence in depth: `recordRemoval` already deletes a
      // removed device's requests in its transaction, and a vendor revision that drops it is caught
      // by `byKey === undefined`. It covers rows stored before that delete existed.
      const stale =
        now >= r.from + REMOVAL_REQUEST_TTL_MS ||
        !listed.some((d) => d.deviceId === deviceId && d.pubKey === r.pubKey) ||
        byKey === undefined ||
        (await this.removedKey(r.by, byKey));
      if (stale) drop.push(k);
      else keep.push(requestOf(deviceId, r));
    }
    if (drop.length > 0) await this.store.delete(drop);
    return keep;
  }

  /** The live, signed ask to this device's key to send everything and retire, as sent; or null. */
  async removalAsked(
    device: string,
    pubKey: string | undefined,
    now: number,
  ): Promise<string | null> {
    const row = await this.store.get<RemovalAskRow>(`Y:${device}`);
    if (!row || row.exp <= now || (pubKey !== undefined && row.pubKey !== pubKey)) return null;
    // An ask after a 24-hour request stands only while that request does (not cancelled, matured).
    if (
      row.waitFrom !== undefined &&
      !(await this.maturedRequest(
        {
          deviceId: device,
          pubKey: row.pubKey,
          by: row.by,
          waitFrom: row.waitFrom,
          request: (JSON.parse(row.json) as { request?: unknown }).request,
        },
        now,
      ))
    ) {
      return null;
    }
    return row.json;
  }

  /** The owner's notice that removed this device's key, as sent; or null. */
  async removalNoticeOf(device: string, pubKey?: string): Promise<string | null> {
    const row = await this.store.get<RemovalRow>(`X:${device}`);
    return row !== undefined && (pubKey === undefined || row.pubKey === pubKey) ? row.json : null;
  }

  /**
   * The vendor's queue for this pharmacy (ADR-026, part b): the owners' removal notices whose
   * device, with that key, the newest licence still lists (its seat is not freed yet), taken less
   * than `REMOVAL_QUEUE_MS` ago, with that licence. A device the vendor's revision dropped (or
   * re-added under a new key) has left the queue. The vendor's CLI checks all of it again.
   */
  async pendingRemovals(now: number): Promise<{
    licence: string | null;
    pending: Array<{ deviceId: string; pubKey: string; notice: string; removedAt: number }>;
  }> {
    const licence = await this.newestLicence();
    const listed = new Set<string>();
    let devices: Licence['devices'] = [];
    try {
      const l = licence ? (JSON.parse(licence) as { devices?: Licence['devices'] }) : null;
      devices = l?.devices ?? [];
      for (const d of devices) listed.add(`${d.deviceId}|${d.pubKey}`);
    } catch {
      // An unreadable licence lists nothing: nothing is pending.
    }
    const rows = await this.store.list<RemovalRow>({ prefix: 'X:' });
    const pending: Array<{ deviceId: string; pubKey: string; notice: string; removedAt: number }> =
      [];
    for (const [key, row] of rows) {
      const deviceId = key.slice(2);
      if (row.at === undefined || now - row.at >= REMOVAL_QUEUE_MS) continue;
      if (!listed.has(`${deviceId}|${row.pubKey}`)) continue;
      // An earlier cycle's notice of a device the vendor added back since.
      try {
        const n = JSON.parse(row.json) as { deviceId: string; pubKey: string; at: string };
        if (removalSuperseded(n, { devices })) continue;
      } catch {
        continue;
      }
      pending.push({ deviceId, pubKey: row.pubKey, notice: row.json, removedAt: row.at });
    }
    return { licence, pending };
  }

  /**
   * Deletes the removals of devices this licence lists again, with the same key, activated after
   * the notice (`removalSuperseded`): the vendor added the device back, so the relay takes it again
   * and its old notice is no longer served or queued (#123 review S2). The tills drop it the same
   * way (`verifyRemovalNotice`).
   */
  async dropSupersededRemovals(licence: Pick<Licence, 'devices'>): Promise<void> {
    const rows = await this.store.list<RemovalRow>({ prefix: 'X:' });
    const drop: string[] = [];
    for (const [key, row] of rows) {
      try {
        const n = JSON.parse(row.json) as { deviceId: string; pubKey: string; at: string };
        if (removalSuperseded(n, licence)) drop.push(key);
      } catch {
        // Unreadable: leave it (it blocks only that key).
      }
    }
    if (drop.length > 0) await this.store.delete(drop);
  }

  /** `Q`: this pharmacy is in the vendor's queue index (so it is taken out only once). */
  async queuedForVendor(): Promise<boolean> {
    return (await this.store.get<boolean>('Q')) === true;
  }

  async setQueuedForVendor(queued: boolean): Promise<void> {
    if (queued) await this.store.put<boolean>('Q', true);
    else await this.store.delete('Q');
  }

  /** Where a removal of this device stands: removed (with the notice), waiting, or none. */
  async removalState(device: string, now: number): Promise<RemovalState> {
    const x = await this.store.get<RemovalRow>(`X:${device}`);
    if (x) return { state: 'removed', notice: x.json };
    const y = await this.store.get<RemovalAskRow>(`Y:${device}`);
    if (!y || y.exp <= now) return { state: 'none' };
    // A stamped ask is waiting only while its request stands (as `removalAsked` serves it).
    if (
      y.waitFrom !== undefined &&
      !(await this.maturedRequest(
        { deviceId: device, pubKey: y.pubKey, by: y.by, waitFrom: y.waitFrom },
        now,
      ))
    ) {
      return { state: 'none' };
    }
    return { state: 'waiting', until: y.exp };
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

  /**
   * The live pairing whose token the proof was made with (`pairingMac`), or null. Each stored
   * hash is tried as the key: there are at most five.
   */
  async findPairing(
    mac: string,
    licenceId: string,
    deviceId: string,
    nonce: string,
    now: number,
  ): Promise<{ key: string; row: PairingRow } | null> {
    if (!/^[0-9a-f]{64}$/.test(mac)) return null;
    const rows = await this.store.list<PairingRow>({ prefix: 'P:' });
    for (const [key, row] of rows) {
      if (row.exp <= now) continue;
      const expect = await pairingMac(key.slice(2), licenceId, deviceId, nonce);
      if (timingSafeEqualHex(expect, mac)) return { key, row };
    }
    return null;
  }

  /**
   * Claims the token for this device and key, or refuses it, in ONE storage transaction on the
   * row as it is now (#88): two devices racing for one code cannot both see it unclaimed, and the
   * loser is counted. The device's request signature was checked before this is called.
   * `claimed`: the token is (now) this device's and key's, and not used yet; the row is returned.
   */
  async claimOrRefusePairing(
    key: string,
    device: string,
    pubKey: string,
    now: number,
  ): Promise<{ claimed: true; row: PairingRow } | { claimed: false; gone: boolean }> {
    const r = await this.store.transaction(async (tx) => {
      const row = await tx.get<PairingRow>(key);
      if (!row || row.exp <= now) return { claimed: false as const, gone: true };
      const mine = row.device === device && row.pubKey === pubKey;
      if (row.device === undefined) {
        const claimedRow: PairingRow = { exp: now + PAIRING_CLAIMED_TTL_MS, device, pubKey };
        await tx.put<PairingRow>(key, claimedRow);
        return { claimed: true as const, row: claimedRow };
      }
      if (mine && !row.used) return { claimed: true as const, row };
      // Claimed by another device (or key), or used: counted, so the till that showed the code
      // can warn, and the vendor's check refuses it.
      if (!mine) await tx.put<PairingRow>(key, { ...row, refused: (row.refused ?? 0) + 1 });
      return { claimed: false as const, gone: false };
    });
    await this.schedulePurge(now);
    return r;
  }

  /** Used up: the device has its licence. Kept a day for `pairingStatus`, then purged. */
  async consumePairing(key: string, row: PairingRow, now: number): Promise<void> {
    await this.store.put<PairingRow>(key, { ...row, used: true, exp: now + PAIRING_USED_KEEP_MS });
    await this.schedulePurge(now);
  }

  /** What became of the pairing token with this hash (its till asks). */
  async pairingStatus(hash: string, now: number): Promise<PairingState> {
    const row = await this.store.get<PairingRow>(`P:${hash}`);
    if (!row || row.exp <= now) return { state: 'expired', refused: 0 };
    const refused = row.refused ?? 0;
    if (row.device === undefined) return { state: 'waiting', refused };
    return {
      state: row.used ? 'used' : 'claimed',
      device: row.device,
      ...(row.pubKey ? { pubKey: row.pubKey } : {}),
      refused,
    };
  }

  /**
   * For the vendor's signing tool: did `deviceId` with `pubKey` claim a live (or just used)
   * pairing whose token the activation request's join proof was made with?
   */
  async checkPairingClaim(
    join: string,
    licenceId: string,
    deviceId: string,
    pubKey: string,
    now: number,
  ): Promise<{ claimed: boolean; used: boolean; refused: number }> {
    if (!/^[0-9a-f]{64}$/.test(join)) return { claimed: false, used: false, refused: 0 };
    const rows = await this.store.list<PairingRow>({ prefix: 'P:' });
    for (const [key, row] of rows) {
      if (row.exp <= now) continue;
      const expect = await pairingJoinProof(key.slice(2), licenceId, deviceId, pubKey);
      if (!timingSafeEqualHex(expect, join)) continue;
      const mine = row.device === deviceId && row.pubKey === pubKey;
      // `refused`: other devices tried this code after the claim. The vendor's tool does not sign
      // a contested code without the owner (MUST-C).
      return { claimed: mine, used: mine && row.used === true, refused: row.refused ?? 0 };
    }
    return { claimed: false, used: false, refused: 0 };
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
    if (cur !== null && cur > now) return;
    // Never past a wipe that waits: the alarm runs it.
    const due = await this.wipeDue();
    await this.store.setAlarm(
      due === null ? now + PURGE_EVERY_MS : Math.min(now + PURGE_EVERY_MS, due),
    );
  }

  /**
   * Alarm: deletes abandoned epochs' rows (a little at a time), and drops expired counters,
   * tickets and pairings. Returns when to run again (or null).
   */
  async purge(now: number): Promise<number | null> {
    if (await this.gcStep(now)) return now + GC_STEP_MS;
    let left = false;
    for (const prefix of ['u:', 't:', 'P:']) {
      const rows = await this.store.list<CounterRow | ExpiringRow>({ prefix });
      const dead: string[] = [];
      for (const [k, row] of rows) {
        if (row.exp !== null && row.exp <= now) dead.push(k);
        else if (row.exp !== null) left = true;
      }
      for (let i = 0; i < dead.length; i += DELETE_BATCH) {
        await this.store.delete(dead.slice(i, i + DELETE_BATCH));
      }
    }
    // Older reset receipts have no expiry. Give them a full retry window from first cleanup.
    const receipts = await this.store.list<{
      sig: string;
      pubKey: string;
      epoch: string;
      exp?: number;
    }>({ prefix: 'reset:' });
    for (const [key, receipt] of receipts) {
      if (receipt.exp !== undefined && receipt.exp <= now) {
        await this.store.delete(key);
      } else {
        if (receipt.exp === undefined) {
          await this.store.put(key, { ...receipt, exp: now + RESET_RESULT_TTL_MS });
        }
        left = true;
      }
    }
    return left ? now + PURGE_EVERY_MS : null;
  }
}

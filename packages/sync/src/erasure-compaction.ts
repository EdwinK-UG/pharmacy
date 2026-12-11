/**
 * Purging erased patient data from the relay (ADR-024, ADR-026 "Compaction: purging erased data";
 * review finding R2-M2). The ledger scrubs an erased patient's earlier upserts in place, but the
 * relay keeps the original ciphertext until a compaction replaces its history, so:
 *
 * - every compaction, and every rekey (a compaction under a new key), passes each pulled op
 *   through `ledgerScrub`: the ledger's stored copy, so an erased upsert goes up as its
 *   placeholder, is recorded by the relay as erased, and is never re-sealed as the original;
 * - after a `patient.erased` is written HERE, a compaction is owed. It runs at an idle moment,
 *   once nothing new has been erased for `ERASE_COMPACT_DEBOUNCE_MS` (several erasures make one
 *   compaction). An erasure that came from another till is that till's to compact: it is covered
 *   once the relay moves to a newer epoch (another till compacted or changed the key), or when it
 *   came in while this device joined or started over on a newer epoch (it was off or offline while
 *   another till compacted). Only if none of these happens within `ERASE_COMPACT_FALLBACK_MS` does
 *   this device compact for it (review #183);
 * - a compaction never crowds out a key change: the sync service skips it while a key change is
 *   owed; a refusal for the day's allowance, or a line too slow to finish, waits for tomorrow
 *   (UTC, as the relay counts); other failures back off (a quarter of an hour, doubling, at most a
 *   day); and each till begins at most `ERASE_COMPACT_ATTEMPTS_PER_DAY` a day, so one till's
 *   erasures leave room in the relay's daily allowance for a key change.
 *
 * Erasures are tracked in the order this ledger received them (the `ops` rowid), not by HLC: an
 * erasure synced in late with an older HLC is still owed (review #183). What is owed is kept in
 * `sync_local` (`ERASE_COMPACTION_KEY`), so it survives a restart. It holds positions, times and
 * the relay epoch only, never patient fields.
 */
import { isScrubPlaceholder } from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import type { CloudSyncTransport } from './cloud/transport.js';
import type { ChainedSyncOp } from './index.js';

export const ERASE_COMPACTION_KEY = 'erase_compaction';
/** Quiet time after the newest erasure written here before its compaction runs. */
export const ERASE_COMPACT_DEBOUNCE_MS = 2 * 60_000;
/** After a failure (offline, busy): try again this much later, doubling, at most a day. */
export const ERASE_COMPACT_RETRY_MS = 15 * 60_000;
/** An erasure from another till that no newer relay epoch covered: compacted here after this. */
export const ERASE_COMPACT_FALLBACK_MS = 24 * 3600_000;
/** Erasure compactions this device begins in a UTC day (the rest of the allowance is kept). */
export const ERASE_COMPACT_ATTEMPTS_PER_DAY = 2;

const DAY_MS = 24 * 3600_000;

interface ErasureCompactionState {
  /** The newest erasure (`ops` rowid) a finished compaction or rekey, or a newer epoch, covered. */
  done: number;
  /** The newest erasure seen owed, when it was first seen, and the relay epoch then. */
  seen: number | null;
  seenAt: number;
  seenEpoch: string | null;
  /** Not before this time (after a failure or a refusal). */
  notBefore?: number;
  /** Failures in a row (the backoff doubles). */
  failures?: number;
  /** Compactions begun on this UTC day (`YYYY-MM-DD`). */
  day?: string;
  begun?: number;
  /**
   * What the previous check saw: the relay epoch this device last followed (a null epoch, while it
   * starts over, does not replace it), and whether it was joining (review #183).
   */
  lastEpoch?: string;
  lastJoining?: boolean;
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const tomorrowUtc = (ms: number) => {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
};

/**
 * The scrub for a compaction or rekey: for a patient upsert the ledger holds scrubbed (an erased
 * patient's placeholder), that stored copy; anything else is given back as it came (the same op, so
 * the transport does not even compare it). Only `patient.upserted` ops are ever scrubbed (ADR-024),
 * and only to the placeholder, so nothing else can be listed as erased.
 */
export function ledgerScrub(
  db: Kysely<LedgerDatabase>,
): (op: ChainedSyncOp) => Promise<ChainedSyncOp> {
  return async (op) => {
    if (op.type !== 'patient.upserted' || isScrubPlaceholder(op.payload)) return op;
    const row = await db
      .selectFrom('ops')
      .select(['type', 'payload'])
      .where('id', '=', op.id)
      .executeTakeFirst();
    if (row?.type !== 'patient.upserted') return op;
    const stored = JSON.parse(row.payload) as unknown;
    return isScrubPlaceholder(stored) ? { ...op, payload: stored } : op;
  };
}

/**
 * The app's key change (ADR-026): a compaction under a new key with every op through the ledger's
 * scrub, so an erased patient's original is never re-sealed and the relay records it as erased.
 * The erasures the ledger held when it began are covered (R2-M2). The app and the tests use this
 * same function (review #183).
 */
export async function rekeyWithLedgerScrub(
  db: Kysely<LedgerDatabase>,
  transport: Pick<CloudSyncTransport, 'rekey'>,
  newKey: Uint8Array,
): Promise<void> {
  const newest = await newestErasure(db);
  await transport.rekey(newKey, ledgerScrub(db));
  await erasureCompacted(db, newest);
}

/** The app's erasure compaction: the relay's history replaced through the ledger's scrub (R2-M2). */
export async function compactWithLedgerScrub(
  db: Kysely<LedgerDatabase>,
  transport: Pick<CloudSyncTransport, 'compact'>,
): Promise<void> {
  await transport.compact({ scrub: ledgerScrub(db) });
}

/**
 * The newest `patient.erased` op in the ledger, by the order this ledger received it (its `ops`
 * rowid; null: none). With `deviceId`, only the erasures written by that device.
 */
export async function newestErasure(
  db: Kysely<LedgerDatabase>,
  deviceId?: string,
): Promise<number | null> {
  const { rows } = await sql<{ n: number | null }>`
    SELECT MAX(rowid) AS n FROM ops
    WHERE type = 'patient.erased' ${deviceId === undefined ? sql`` : sql`AND device_id = ${deviceId}`}
  `.execute(db);
  const n = rows[0]?.n;
  return n === null || n === undefined ? null : Number(n);
}

async function readState(db: Kysely<LedgerDatabase>): Promise<ErasureCompactionState> {
  const row = await db
    .selectFrom('sync_local')
    .select('value')
    .where('key', '=', ERASE_COMPACTION_KEY)
    .executeTakeFirst();
  const none: ErasureCompactionState = { done: 0, seen: null, seenAt: 0, seenEpoch: null };
  try {
    const s = row ? (JSON.parse(row.value) as Partial<ErasureCompactionState>) : {};
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
      done: num(s.done) ?? 0,
      seen: num(s.seen) ?? null,
      seenAt: num(s.seenAt) ?? 0,
      seenEpoch: typeof s.seenEpoch === 'string' ? s.seenEpoch : null,
      ...(num(s.notBefore) !== undefined ? { notBefore: num(s.notBefore) } : {}),
      ...(num(s.failures) !== undefined ? { failures: num(s.failures) } : {}),
      ...(typeof s.day === 'string' ? { day: s.day } : {}),
      ...(num(s.begun) !== undefined ? { begun: num(s.begun) } : {}),
      ...(typeof s.lastEpoch === 'string' ? { lastEpoch: s.lastEpoch } : {}),
      ...(s.lastJoining === true ? { lastJoining: true } : {}),
    };
  } catch {
    return none;
  }
}

async function writeState(
  db: Kysely<LedgerDatabase>,
  state: ErasureCompactionState,
): Promise<void> {
  const value = JSON.stringify(state);
  await db
    .insertInto('sync_local')
    .values({ key: ERASE_COMPACTION_KEY, value })
    .onConflict((oc) => oc.column('key').doUpdateSet({ value }))
    .execute();
}

export interface ErasureCompactionContext {
  /** This device: its own erasures are compacted promptly, other tills' only as a fallback. */
  deviceId: string;
  /** The relay epoch this device follows now (from its pull cursor), or null. */
  epoch: string | null;
  /** This device is joining (downloading the pharmacy): what it ingests is already covered. */
  joining?: boolean;
}

/**
 * Whether a compaction is owed for an erasure and may run now (see the module comment). Returns
 * the newest erasure it would cover (pass it to `erasureCompacted` once done), or null. Notes when
 * a new erasure was first seen, and marks other tills' erasures covered when a newer epoch or a
 * join covers them: one ingested while joining, in a join's last pages, or while this device
 * started over on a newer epoch (it was off or offline while another till compacted).
 */
export async function erasureCompactionDue(
  db: Kysely<LedgerDatabase>,
  now: number,
  ctx: ErasureCompactionContext,
): Promise<number | null> {
  const newest = await newestErasure(db);
  let state = await readState(db);
  // What the previous check saw, then this check's context kept for the next one.
  const prevEpoch = state.lastEpoch ?? null;
  const prevJoining = state.lastJoining === true;
  const joining = ctx.joining === true;
  const lastEpoch = ctx.epoch ?? prevEpoch;
  if (lastEpoch !== prevEpoch || joining !== prevJoining) {
    const { lastEpoch: _e, lastJoining: _j, ...rest } = state;
    state = {
      ...rest,
      ...(lastEpoch !== null ? { lastEpoch } : {}),
      ...(joining ? { lastJoining: true } : {}),
    };
    await writeState(db, state);
  }
  if (newest === null || newest <= state.done) return null;
  if (joining) {
    // Ingested while joining: the relay it came from was compacted by whoever owed it.
    await writeState(db, { ...state, done: newest, seen: null });
    return null;
  }
  const own = await newestErasure(db, ctx.deviceId);
  const ownOwed = own !== null && own > state.done;
  if (state.seen !== newest) {
    // First seen. Another till's erasure that came in with a join's last pages, or while this
    // device started over on a newer epoch, is covered like one ingested while joining: whoever
    // owed it compacted the relay it came from (review #183). This device's own are never.
    const startedOver = ctx.epoch !== null && prevEpoch !== null && ctx.epoch !== prevEpoch;
    if (!ownOwed && (prevJoining || startedOver)) {
      await writeState(db, { ...state, done: newest, seen: null });
      return null;
    }
    // Another till's, with no epoch to judge it by yet (between pages of a start-over): noted
    // once there is one.
    if (!ownOwed && ctx.epoch === null) return null;
    await writeState(db, { ...state, seen: newest, seenAt: now, seenEpoch: ctx.epoch });
    return null;
  }
  if (ownOwed) {
    if (now - state.seenAt < ERASE_COMPACT_DEBOUNCE_MS) return null;
  } else {
    // Only other tills' erasures: theirs to compact. A newer epoch since they were seen covers
    // them; with none after a day, this device compacts as a fallback.
    if (ctx.epoch !== null && state.seenEpoch !== null && ctx.epoch !== state.seenEpoch) {
      await writeState(db, { ...state, done: newest, seen: null });
      return null;
    }
    if (now - state.seenAt < ERASE_COMPACT_FALLBACK_MS) return null;
  }
  if (state.notBefore !== undefined && now < state.notBefore) return null;
  if (state.day === utcDay(now) && (state.begun ?? 0) >= ERASE_COMPACT_ATTEMPTS_PER_DAY) {
    return null;
  }
  return newest;
}

/** A compaction for the owed erasure is beginning (counted against the day's attempts). */
export async function erasureCompactionStarted(
  db: Kysely<LedgerDatabase>,
  now: number,
): Promise<void> {
  const state = await readState(db);
  const day = utcDay(now);
  await writeState(db, {
    ...state,
    day,
    begun: (state.day === day ? (state.begun ?? 0) : 0) + 1,
  });
}

/** A compaction (or a rekey) that began when `newest` was the newest erasure has finished. */
export async function erasureCompacted(
  db: Kysely<LedgerDatabase>,
  newest: number | null,
): Promise<void> {
  if (newest === null) return;
  const state = await readState(db);
  if (newest <= state.done) return;
  const { notBefore: _cleared, failures: _reset, ...rest } = state;
  await writeState(db, { ...rest, done: newest });
}

/**
 * The owed compaction failed. `tomorrow`: the relay's day's allowance is used, or the line is too
 * slow to finish: not before the next UTC day. Otherwise a backoff (a quarter of an hour,
 * doubling, at most a day).
 */
export async function erasureCompactionFailed(
  db: Kysely<LedgerDatabase>,
  now: number,
  tomorrow: boolean,
): Promise<void> {
  const state = await readState(db);
  if (tomorrow) {
    await writeState(db, { ...state, notBefore: tomorrowUtc(now) });
    return;
  }
  const failures = (state.failures ?? 0) + 1;
  await writeState(db, {
    ...state,
    failures,
    notBefore: now + Math.min(DAY_MS, ERASE_COMPACT_RETRY_MS * 2 ** (failures - 1)),
  });
}

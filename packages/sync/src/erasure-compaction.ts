/**
 * Purging erased patient data from the relay (ADR-024, ADR-026 "Compaction: purging erased data";
 * review finding R2-M2). The ledger scrubs an erased patient's earlier upserts in place, but the
 * relay keeps the original ciphertext until a compaction replaces its history, so:
 *
 * - every compaction, and every rekey (a compaction under a new key), passes each pulled op
 *   through `ledgerScrub`: the ledger's stored copy, so an erased upsert goes up as its
 *   placeholder, is recorded by the relay as erased, and is never re-sealed as the original;
 * - after a `patient.erased` is written here or ingested, a compaction is owed. It runs at an idle
 *   moment, once nothing new has been erased for `ERASE_COMPACT_DEBOUNCE_MS` (several erasures
 *   make one compaction), within the relay's daily budget (`daily_limit`: tomorrow).
 *
 * What is owed is kept in `sync_local` (`ERASE_COMPACTION_KEY`), so it survives a restart. It holds
 * erase positions and times only, never patient fields.
 */
import { isScrubPlaceholder } from '@dawa/core';
import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import type { ChainedSyncOp } from './index.js';

export const ERASE_COMPACTION_KEY = 'erase_compaction';
/** Quiet time after the newest erasure before its compaction runs. */
export const ERASE_COMPACT_DEBOUNCE_MS = 2 * 60_000;
/** After a compaction failed for any other reason (offline, busy): try again this much later. */
export const ERASE_COMPACT_RETRY_MS = 15 * 60_000;

interface ErasureCompactionState {
  /** The newest erase (`hlc|id`) a finished compaction or rekey covered. */
  done: string | null;
  /** The newest erase seen here, and when it was first seen (the debounce runs from then). */
  seen: string | null;
  seenAt: number;
  /** Not before this time (after a refusal). */
  notBefore?: number;
}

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

/** The newest `patient.erased` op in the ledger, as `hlc|id` (null: none). */
export async function newestErasure(db: Kysely<LedgerDatabase>): Promise<string | null> {
  const row = await db
    .selectFrom('ops')
    .select(['hlc', 'id'])
    .where('type', '=', 'patient.erased')
    .orderBy('hlc', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? `${row.hlc}|${row.id}` : null;
}

async function readState(db: Kysely<LedgerDatabase>): Promise<ErasureCompactionState> {
  const row = await db
    .selectFrom('sync_local')
    .select('value')
    .where('key', '=', ERASE_COMPACTION_KEY)
    .executeTakeFirst();
  try {
    const s = row ? (JSON.parse(row.value) as Partial<ErasureCompactionState>) : {};
    return {
      done: typeof s.done === 'string' ? s.done : null,
      seen: typeof s.seen === 'string' ? s.seen : null,
      seenAt: typeof s.seenAt === 'number' ? s.seenAt : 0,
      ...(typeof s.notBefore === 'number' ? { notBefore: s.notBefore } : {}),
    };
  } catch {
    return { done: null, seen: null, seenAt: 0 };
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

/**
 * Whether a compaction is owed for an erasure and may run now: the newest erasure in the ledger is
 * past what the last compaction covered, nothing has been erased for the debounce, and no refusal
 * asked to wait. Returns that erasure (pass it to `erasureCompacted` once the compaction is done),
 * or null. Notes when a new erasure was first seen.
 */
export async function erasureCompactionDue(
  db: Kysely<LedgerDatabase>,
  now: number,
): Promise<string | null> {
  const newest = await newestErasure(db);
  const state = await readState(db);
  if (newest === null || (state.done !== null && newest <= state.done)) return null;
  if (state.seen !== newest) {
    await writeState(db, { ...state, seen: newest, seenAt: now });
    return null;
  }
  if (now - state.seenAt < ERASE_COMPACT_DEBOUNCE_MS) return null;
  if (state.notBefore !== undefined && now < state.notBefore) return null;
  return newest;
}

/** A compaction (or a rekey) that began when `newest` was the newest erasure has finished. */
export async function erasureCompacted(
  db: Kysely<LedgerDatabase>,
  newest: string | null,
): Promise<void> {
  if (newest === null) return;
  const state = await readState(db);
  if (state.done !== null && newest <= state.done) return;
  const { notBefore: _cleared, ...rest } = state;
  await writeState(db, { ...rest, done: newest });
}

/** The owed compaction was refused or failed: not before `until`. */
export async function erasureCompactionDeferred(
  db: Kysely<LedgerDatabase>,
  until: number,
): Promise<void> {
  await writeState(db, { ...(await readState(db)), notBefore: until });
}

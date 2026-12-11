/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
/**
 * R2-M2: the ledger's scrub for compactions and rekeys, and when a compaction is owed after an
 * erasure. A real ledger; synthetic patients only.
 */
import { CommandBus, isScrubPlaceholder, rowToOp, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ERASE_COMPACT_ATTEMPTS_PER_DAY,
  ERASE_COMPACT_DEBOUNCE_MS,
  ERASE_COMPACT_FALLBACK_MS,
  ERASE_COMPACT_RETRY_MS,
  erasureCompacted,
  erasureCompactionDue,
  erasureCompactionFailed,
  erasureCompactionStarted,
  ledgerScrub,
  newestErasure,
} from './erasure-compaction.js';
import type { ChainedSyncOp } from './index.js';

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const dbs: Kysely<LedgerDatabase>[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((d) => d.destroy()));
});

async function till(deviceId = 'dev-1', start = T0) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, deviceId, 'unenforced');
  let now = start;
  const ctx = (): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-1',
    deviceId,
    actorUserId: 'usr-1',
    nowMs: (now += 1_000),
  });
  return { db, bus, ctx };
}

/** Syncs every op of `from` into `to` (as the engine would). */
async function ingestAll(
  to: Awaited<ReturnType<typeof till>>,
  from: Awaited<ReturnType<typeof till>>,
): Promise<void> {
  const rows = await from.db.selectFrom('ops').selectAll().orderBy('seq').execute();
  await to.bus.ingestRemoteOps(rows.map(rowToOp), T0 + 10 * 24 * 3600_000);
}

async function addPatient(t: Awaited<ReturnType<typeof till>>, id: string) {
  await t.bus.dispatch(
    {
      type: 'patient.upserted',
      payload: {
        patientId: id,
        createdAt: new Date(T0).toISOString(),
        fields: { name: 'Sim Patient Test', phone: '+256700000009' },
      },
    },
    t.ctx(),
  );
}

async function erase(t: Awaited<ReturnType<typeof till>>, id: string) {
  await t.bus.dispatch(
    {
      type: 'patient.erased',
      payload: {
        patientId: id,
        erasedAt: new Date(T0).toISOString(),
        basis: 'patient_request',
        scrubbedOps: {},
      },
    },
    t.ctx(),
  );
}

/** The ops as the relay would hand them back: stored before the erasure (the originals). */
async function asSent(db: Kysely<LedgerDatabase>): Promise<ChainedSyncOp[]> {
  const rows = await db.selectFrom('ops').selectAll().orderBy('seq').execute();
  return rows.map((r) => ({
    id: r.id,
    tenantId: r.tenant_id,
    branchId: r.branch_id,
    deviceId: r.device_id,
    seq: r.seq,
    hlc: r.hlc,
    actorUserId: r.actor_user_id,
    approverUserId: r.approver_user_id,
    type: r.type,
    payload: JSON.parse(r.payload) as unknown,
    schemaVersion: r.schema_version,
    prevHash: r.prev_hash,
    hash: r.hash,
  }));
}

describe('ledgerScrub (R2-M2)', () => {
  it("gives an erased patient's original upsert back as the ledger's placeholder; anything else unchanged", async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await addPatient(t, 'pat-2');
    const originals = await asSent(t.db);
    await erase(t, 'pat-1');
    const scrub = ledgerScrub(t.db);
    const [erased, kept] = originals;
    const back = await scrub(erased!);
    expect(back).not.toBe(erased);
    expect(isScrubPlaceholder(back.payload)).toBe(true);
    expect(JSON.stringify(back.payload)).not.toContain('Sim Patient Test');
    // Only the payload changes: the transport refuses anything else.
    expect({ ...back, payload: null }).toEqual({ ...erased!, payload: null });
    // Not erased: the very same op (the transport does not even compare it).
    expect(await scrub(kept!)).toBe(kept);
    // Another type, or an op this ledger does not hold: unchanged.
    const erase1 = (await asSent(t.db)).find((o) => o.type === 'patient.erased')!;
    expect(await scrub(erase1)).toBe(erase1);
    const unknown = { ...erased!, id: 'op-not-here' };
    expect(await scrub(unknown)).toBe(unknown);
    // Already a placeholder (a batch that carried it scrubbed): unchanged.
    expect(await scrub(back)).toBe(back);
  });
});

describe('a compaction is owed after an erasure (R2-M2)', () => {
  const own = { deviceId: 'dev-1', epoch: 'e1' };

  it('owed once nothing more is erased for the debounce, done once compacted, owed again for a new erasure', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    expect(await erasureCompactionDue(t.db, T0, own)).toBeNull();
    await erase(t, 'pat-1');
    const newest = await newestErasure(t.db);
    expect(newest).not.toBeNull();
    // First seen now: the debounce starts.
    expect(await erasureCompactionDue(t.db, T0, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + ERASE_COMPACT_DEBOUNCE_MS - 1, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + ERASE_COMPACT_DEBOUNCE_MS, own)).toBe(newest);
    // Compacted: nothing owed.
    await erasureCompacted(t.db, newest);
    expect(await erasureCompactionDue(t.db, T0 + 20 * ERASE_COMPACT_DEBOUNCE_MS, own)).toBeNull();
    // A later erasure: owed again, after its own debounce.
    await addPatient(t, 'pat-2');
    await erase(t, 'pat-2');
    const later = T0 + 30 * ERASE_COMPACT_DEBOUNCE_MS;
    expect(await erasureCompactionDue(t.db, later, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, later + ERASE_COMPACT_DEBOUNCE_MS, own)).toBe(
      await newestErasure(t.db),
    );
    // A compaction that began before the newest erasure does not cover it.
    await erasureCompacted(t.db, newest);
    expect(await erasureCompactionDue(t.db, later + ERASE_COMPACT_DEBOUNCE_MS, own)).not.toBeNull();
  });

  it('a failure backs off (a quarter of an hour, doubling, at most a day); a budget refusal waits for tomorrow (review #183)', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    const now = Date.UTC(2026, 11, 1, 8, 0, 0);
    await erasureCompactionDue(t.db, now, own);
    let at = now + ERASE_COMPACT_DEBOUNCE_MS;
    expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
    // Offline: 15 minutes, then 30.
    await erasureCompactionFailed(t.db, at, false);
    expect(await erasureCompactionDue(t.db, at + ERASE_COMPACT_RETRY_MS - 1, own)).toBeNull();
    at += ERASE_COMPACT_RETRY_MS;
    expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
    await erasureCompactionFailed(t.db, at, false);
    expect(await erasureCompactionDue(t.db, at + 2 * ERASE_COMPACT_RETRY_MS - 1, own)).toBeNull();
    at += 2 * ERASE_COMPACT_RETRY_MS;
    expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
    // The day's allowance used (or a line too slow): not before the next UTC day.
    await erasureCompactionFailed(t.db, at, true);
    expect(await erasureCompactionDue(t.db, Date.UTC(2026, 11, 1, 23, 59), own)).toBeNull();
    expect(await erasureCompactionDue(t.db, Date.UTC(2026, 11, 2, 0, 0), own)).not.toBeNull();
  });

  it('begins at most ERASE_COMPACT_ATTEMPTS_PER_DAY a UTC day, so a key change keeps its room (review #183)', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    const day = Date.UTC(2026, 11, 1, 8, 0, 0);
    await erasureCompactionDue(t.db, day, own);
    let at = day + ERASE_COMPACT_DEBOUNCE_MS;
    for (let i = 0; i < ERASE_COMPACT_ATTEMPTS_PER_DAY; i += 1) {
      expect(await erasureCompactionDue(t.db, at, own)).not.toBeNull();
      await erasureCompactionStarted(t.db, at);
      await erasureCompactionFailed(t.db, at, false);
      at += ERASE_COMPACT_RETRY_MS * 2 ** i;
    }
    at += 8 * 3600_000;
    expect(await erasureCompactionDue(t.db, at, own)).toBeNull();
    expect(await erasureCompactionDue(t.db, Date.UTC(2026, 11, 2, 9, 0), own)).not.toBeNull();
  });

  it("another till's erasure is that till's to compact: covered by a newer epoch, compacted here only after a day (review #183)", async () => {
    const a = await till();
    const b = await till('dev-2');
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    const newest = await newestErasure(a.db);
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull(); // first seen
    // Not this device's erasure: no prompt compaction.
    expect(await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_DEBOUNCE_MS, own)).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_FALLBACK_MS - 1, own)).toBeNull();
    // No newer epoch within a day: this device compacts as a fallback.
    expect(await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_FALLBACK_MS, own)).toBe(newest);
    // With a newer epoch (another till compacted or changed the key), it is covered.
    expect(
      await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_FALLBACK_MS, { ...own, epoch: 'e2' }),
    ).toBeNull();
    expect(
      await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, { ...own, epoch: 'e2' }),
    ).toBeNull();
  });

  it('erasures ingested while joining are covered (review #183)', async () => {
    const a = await till();
    const b = await till('dev-2');
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    expect(await erasureCompactionDue(a.db, T0, { ...own, joining: true })).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, own)).toBeNull();
  });

  it('a till that was off while another till erased and compacted: the erasure, first seen after starting over on the newer epoch, is covered (review #183)', async () => {
    const a = await till();
    const b = await till('dev-2');
    // A follows e1, then is shut for the night.
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull();
    // B erases and compacts: the relay moves to e2.
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    // A comes back, starts over on e2 (no epoch between its pages), and only then sees the erasure.
    expect(await erasureCompactionDue(a.db, T0 + 3600_000, { ...own, epoch: null })).toBeNull();
    await ingestAll(a, b);
    const e2 = { ...own, epoch: 'e2' };
    expect(await erasureCompactionDue(a.db, T0 + 3600_000 + 5_000, e2)).toBeNull();
    // Nothing is owed a day later: no fallback compaction for what the relay already purged.
    expect(await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, e2)).toBeNull();
  });

  it('an erasure kept from a start-over page before the position has an epoch is judged once it has one (review #183)', async () => {
    const a = await till();
    const b = await till('dev-2');
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull();
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    // A page with a refused op is kept without moving the position: no epoch yet.
    await ingestAll(a, b);
    expect(await erasureCompactionDue(a.db, T0 + 5_000, { ...own, epoch: null })).toBeNull();
    const e2 = { ...own, epoch: 'e2' };
    expect(await erasureCompactionDue(a.db, T0 + 10_000, e2)).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, e2)).toBeNull();
  });

  it("another till's erasure first seen on the epoch this device already followed is still owed as a fallback (review #183)", async () => {
    const a = await till();
    const b = await till('dev-2');
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull();
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    const newest = await newestErasure(a.db);
    expect(await erasureCompactionDue(a.db, T0 + 5_000, own)).toBeNull(); // first seen, on e1
    expect(await erasureCompactionDue(a.db, T0 + 5_000 + ERASE_COMPACT_FALLBACK_MS, own)).toBe(
      newest,
    );
  });

  it("erasures that came in with a join's last pages are covered once the join ends (review #183)", async () => {
    const a = await till();
    const b = await till('dev-2');
    // The last check while joining saw nothing new yet.
    expect(await erasureCompactionDue(a.db, T0, { ...own, joining: true })).toBeNull();
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await ingestAll(a, b);
    // The join has ended; the next check is the first to see B's erasure.
    expect(await erasureCompactionDue(a.db, T0 + 5_000, own)).toBeNull();
    expect(await erasureCompactionDue(a.db, T0 + 3 * ERASE_COMPACT_FALLBACK_MS, own)).toBeNull();
  });

  it("this device's own erasure, first seen after the epoch moved on, is still compacted after the debounce (review #183)", async () => {
    const a = await till();
    expect(await erasureCompactionDue(a.db, T0, own)).toBeNull();
    await addPatient(a, 'pat-a');
    await erase(a, 'pat-a');
    const e2 = { ...own, epoch: 'e2' };
    expect(await erasureCompactionDue(a.db, T0 + 5_000, e2)).toBeNull(); // first seen
    expect(await erasureCompactionDue(a.db, T0 + 5_000 + ERASE_COMPACT_DEBOUNCE_MS, e2)).toBe(
      await newestErasure(a.db),
    );
  });

  it('an erasure synced in late with an older HLC is still owed (review #183)', async () => {
    const a = await till();
    // Till B was offline: its erasure is older (by HLC) than the one A compacted for.
    const b = await till('dev-2', T0 - 3600_000);
    await addPatient(b, 'pat-b');
    await erase(b, 'pat-b');
    await addPatient(a, 'pat-a');
    await erase(a, 'pat-a');
    await erasureCompactionDue(a.db, T0, own);
    const first = await erasureCompactionDue(a.db, T0 + ERASE_COMPACT_DEBOUNCE_MS, own);
    expect(first).not.toBeNull();
    await erasureCompacted(a.db, first);
    await ingestAll(a, b);
    const bOp = await a.db
      .selectFrom('ops')
      .select('hlc')
      .where('device_id', '=', 'dev-2')
      .where('type', '=', 'patient.erased')
      .executeTakeFirstOrThrow();
    const aOp = await a.db
      .selectFrom('ops')
      .select('hlc')
      .where('device_id', '=', 'dev-1')
      .where('type', '=', 'patient.erased')
      .executeTakeFirstOrThrow();
    expect(bOp.hlc < aOp.hlc).toBe(true);
    // Owed (here as the fallback, since it is B's): not lost behind A's newer HLC.
    expect(await erasureCompactionDue(a.db, T0 + 2 * ERASE_COMPACT_DEBOUNCE_MS, own)).toBeNull();
    expect(
      await erasureCompactionDue(
        a.db,
        T0 + 2 * ERASE_COMPACT_DEBOUNCE_MS + ERASE_COMPACT_FALLBACK_MS,
        own,
      ),
    ).toBe(await newestErasure(a.db));
  });

  it('keeps no patient field in what it stores', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    await erasureCompactionDue(t.db, T0, own);
    const rows = await t.db.selectFrom('sync_local').select(['key', 'value']).execute();
    expect(JSON.stringify(rows)).not.toMatch(/Sim Patient Test|\+256700000009|pat-1/);
  });
});

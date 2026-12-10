/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
/**
 * R2-M2: the ledger's scrub for compactions and rekeys, and when a compaction is owed after an
 * erasure. A real ledger; synthetic patients only.
 */
import { CommandBus, isScrubPlaceholder, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import type { Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ERASE_COMPACT_DEBOUNCE_MS,
  erasureCompacted,
  erasureCompactionDeferred,
  erasureCompactionDue,
  ledgerScrub,
  newestErasure,
} from './erasure-compaction.js';
import type { ChainedSyncOp } from './index.js';

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);
const dbs: Kysely<LedgerDatabase>[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((d) => d.destroy()));
});

async function till() {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-1', 'unenforced');
  let now = T0;
  const ctx = (): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-1',
    deviceId: 'dev-1',
    actorUserId: 'usr-1',
    nowMs: (now += 1_000),
  });
  return { db, bus, ctx };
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
  it('owed once nothing more is erased for the debounce, done once compacted, owed again for a new erasure', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    expect(await erasureCompactionDue(t.db, T0)).toBeNull();
    await erase(t, 'pat-1');
    const newest = await newestErasure(t.db);
    expect(newest).not.toBeNull();
    // First seen now: the debounce starts.
    expect(await erasureCompactionDue(t.db, T0)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + ERASE_COMPACT_DEBOUNCE_MS - 1)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + ERASE_COMPACT_DEBOUNCE_MS)).toBe(newest);
    // A refusal: not before the time given, then owed again.
    await erasureCompactionDeferred(t.db, T0 + 10 * ERASE_COMPACT_DEBOUNCE_MS);
    expect(await erasureCompactionDue(t.db, T0 + 5 * ERASE_COMPACT_DEBOUNCE_MS)).toBeNull();
    expect(await erasureCompactionDue(t.db, T0 + 10 * ERASE_COMPACT_DEBOUNCE_MS)).toBe(newest);
    // Compacted: nothing owed.
    await erasureCompacted(t.db, newest);
    expect(await erasureCompactionDue(t.db, T0 + 20 * ERASE_COMPACT_DEBOUNCE_MS)).toBeNull();
    // A later erasure: owed again, after its own debounce.
    await addPatient(t, 'pat-2');
    await erase(t, 'pat-2');
    const later = T0 + 30 * ERASE_COMPACT_DEBOUNCE_MS;
    expect(await erasureCompactionDue(t.db, later)).toBeNull();
    expect(await erasureCompactionDue(t.db, later + ERASE_COMPACT_DEBOUNCE_MS)).toBe(
      await newestErasure(t.db),
    );
    // A compaction that began before the newest erasure does not cover it.
    await erasureCompacted(t.db, newest);
    expect(await erasureCompactionDue(t.db, later + ERASE_COMPACT_DEBOUNCE_MS)).not.toBeNull();
  });

  it('keeps no patient field in what it stores', async () => {
    const t = await till();
    await addPatient(t, 'pat-1');
    await erase(t, 'pat-1');
    await erasureCompactionDue(t.db, T0);
    const rows = await t.db.selectFrom('sync_local').select(['key', 'value']).execute();
    expect(JSON.stringify(rows)).not.toMatch(/Sim Patient Test|\+256700000009|pat-1/);
  });
});

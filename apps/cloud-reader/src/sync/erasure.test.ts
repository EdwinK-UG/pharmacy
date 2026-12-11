/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index maps they just filled */
/**
 * R2-M2 through the real Worker and tenant Durable Object, with a real ledger on the erasing till:
 * once a patient is erased, a compaction or a rekey (the app passes the ledger's scrub) leaves no
 * copy of the original on the relay, a till that joins afterwards is never served it, and the
 * relay records the op as erased. Synthetic patients only.
 */
import { CommandBus, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import {
  compactWithLedgerScrub,
  newSyncKey,
  rekeyWithLedgerScrub,
  type ChainedSyncOp,
  type CloudSyncTransport,
  type HeadsResponse,
} from '@dawa/sync';
import { afterEach, describe, expect, it } from 'vitest';
import { TENANT, syncRig, type SyncRig } from './test-sync.js';

const NAME = 'Sim Patient Erasure';
const PHONE = '+256700000042';
const OBJECT = `tenant:${TENANT}`;

// The app does not depend on kysely itself: the type comes from the function that makes it.
type Ledger = ReturnType<typeof createDawaDb<LedgerDatabase>>;
const dbs: Ledger[] = [];
afterEach(async () => {
  await Promise.all(dbs.splice(0).map((d) => d.destroy()));
});

/** The erasing till's own ledger, with a patient, a product, and then the erasure. */
async function erasingTill(rig: SyncRig) {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  dbs.push(db);
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-1', 'unenforced');
  const ctx = (): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-1',
    deviceId: 'dev-1',
    actorUserId: 'usr-1',
    nowMs: (rig.clock.now += 1_000),
  });
  await bus.dispatch(
    {
      type: 'patient.upserted',
      payload: {
        patientId: 'pat-1',
        createdAt: new Date(rig.clock.now).toISOString(),
        fields: { name: NAME, phone: PHONE },
      },
    },
    ctx(),
  );
  await bus.dispatch(
    {
      type: 'product.upserted',
      payload: { productId: 'prd-1', fields: { brandName: 'Sim Tabs' } },
    },
    ctx(),
  );
  const erase = () =>
    bus.dispatch(
      {
        type: 'patient.erased',
        payload: {
          patientId: 'pat-1',
          erasedAt: new Date(rig.clock.now).toISOString(),
          basis: 'patient_request',
          scrubbedOps: {},
        },
      },
      ctx(),
    );
  return { db, erase };
}

/** This till's ops, as stored (an erased patient's upsert is its placeholder). */
async function stored(db: Ledger): Promise<ChainedSyncOp[]> {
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

async function drain(t: CloudSyncTransport) {
  const ops: ChainedSyncOp[] = [];
  for await (const page of t.pull(null)) ops.push(...page.ops);
  return ops;
}

/** Runs the object's alarm until the old epochs are deleted. */
async function collect(rig: SyncRig): Promise<void> {
  const obj = rig.ns.objects.get(OBJECT)!;
  const state = rig.ns.states.get(OBJECT)!;
  for (let i = 0; i < 50 && state.alarm !== null; i++) {
    state.alarm = null;
    await obj.alarm();
  }
}

const storageKeys = (rig: SyncRig) => [...rig.ns.states.get(OBJECT)!.map.keys()];
const erasedRows = (rig: SyncRig) => storageKeys(rig).filter((k) => /^E(\/[^:]*)?:/.test(k));

/**
 * The relay holds the original upsert (pushed before the erasure), then the erase op; a till
 * that pulls then still gets the original. Returns what the compaction needs.
 */
async function eraseAfterSyncing(rig: SyncRig, key: Uint8Array) {
  const till = await erasingTill(rig);
  const pc = await rig.client('dev-1', key);
  await pc.push(await stored(till.db));
  await till.erase();
  await pc.push(await stored(till.db));
  const early = await rig.client('dev-2', key);
  const before = await drain(early);
  // The bug this fixes: until a compaction, the relay serves the original.
  expect(JSON.stringify(before)).toContain(NAME);
  expect(erasedRows(rig)).toEqual([]);
  const oldEpoch = ((await pc.heads()) as HeadsResponse).epoch;
  return { ...till, pc, oldEpoch };
}

describe('erased patient data leaves the relay (R2-M2)', () => {
  it('a rekey with the ledger scrub: a till joining afterwards is never served the original', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const oldKey = newSyncKey();
    const { db, pc, oldEpoch } = await eraseAfterSyncing(rig, oldKey);

    const newKey = newSyncKey();
    // Through the app's own key change (the function cloud-relay.ts calls).
    await rekeyWithLedgerScrub(db, pc, newKey);
    await collect(rig);

    const fresh = await rig.client('dev-2', newKey);
    const served: string[] = [];
    const ops = await drain(fresh);
    served.push(JSON.stringify(ops));
    expect(ops.map((o) => o.id)).toEqual((await stored(db)).map((o) => o.id));
    expect(served.join('\n')).not.toContain(NAME);
    expect(served.join('\n')).not.toContain(PHONE);
    // The old epoch's ciphertext is gone; the relay records the op as erased.
    expect(storageKeys(rig).filter((k) => k.includes(`:${oldEpoch}:`))).toEqual([]);
    expect(erasedRows(rig).length).toBeGreaterThan(0);
  });

  it('a compaction after an erasure (no rekey) purges the original the same way', async () => {
    const rig = syncRig({ SYNC_RATE_PER_DEVICE_MINUTE: '1000' });
    const key = newSyncKey();
    const { db, pc, oldEpoch } = await eraseAfterSyncing(rig, key);

    // Through the app's own erasure compaction (the function cloud-relay.ts calls).
    await compactWithLedgerScrub(db, pc);
    await collect(rig);

    const fresh = await rig.client('dev-2', key);
    const ops = await drain(fresh);
    expect(ops.map((o) => o.id)).toEqual((await stored(db)).map((o) => o.id));
    expect(JSON.stringify(ops)).not.toContain(NAME);
    expect(storageKeys(rig).filter((k) => k.includes(`:${oldEpoch}:`))).toEqual([]);
    expect(erasedRows(rig).length).toBeGreaterThan(0);
  });
});

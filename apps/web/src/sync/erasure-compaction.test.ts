/**
 * R2-M2 in the app: after a patient is erased (written here or synced in), the sync service
 * compacts the relay with the ledger's scrub: once, debounced, only at an idle moment, and past the
 * relay's daily budget not before tomorrow. A real ledger; synthetic patients only.
 */
import { CommandBus, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { ERASE_COMPACT_DEBOUNCE_MS, MemoryRelay } from '@dawa/sync';
import { describe, expect, it } from 'vitest';
import { SyncService, type LiveRelay } from './service.js';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);

async function setUp() {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, 'dev-web-pc000001', 'unenforced');
  let now = T0;
  let idle = true;
  const compactions: number[] = [];
  let refuse: Error | null = null;
  const memory = new MemoryRelay().view('dev-web-pc000001');
  const relay: LiveRelay = {
    ...memory,
    compactErased: () => {
      compactions.push(now);
      return refuse ? Promise.reject(refuse) : Promise.resolve();
    },
  };
  const service = new SyncService({
    db,
    bus,
    deviceId: 'dev-web-pc000001',
    relay,
    manual: true,
    now: () => now,
    isIdle: () => idle,
  });
  const ctx = (): CommandContext => ({
    tenantId: 'ten-local',
    branchId: 'br-main',
    deviceId: 'dev-web-pc000001',
    actorUserId: 'usr-1',
    nowMs: now,
  });
  const erase = async (id: string) => {
    await bus.dispatch(
      {
        type: 'patient.upserted',
        payload: {
          patientId: id,
          createdAt: new Date(now).toISOString(),
          fields: { name: 'Sim Patient App', phone: '+256700000077' },
        },
      },
      ctx(),
    );
    await bus.dispatch(
      {
        type: 'patient.erased',
        payload: {
          patientId: id,
          erasedAt: new Date(now).toISOString(),
          basis: 'patient_request',
          scrubbedOps: {},
        },
      },
      ctx(),
    );
  };
  return {
    db,
    service,
    compactions,
    erase,
    at: (t: number) => (now = t),
    setIdle: (v: boolean) => (idle = v),
    refuseWith: (e: Error | null) => (refuse = e),
  };
}

describe('compaction after an erasure (R2-M2)', () => {
  it('runs once, after the debounce, only at an idle moment', async () => {
    const t = await setUp();
    // Nothing erased: nothing to do.
    expect(await t.service.compactIfDue()).toBe(false);
    await t.erase('pat-1');
    expect(await t.service.compactIfDue()).toBe(false); // just seen
    t.at(T0 + ERASE_COMPACT_DEBOUNCE_MS);
    t.setIdle(false);
    expect(await t.service.compactIfDue()).toBe(false); // someone is at the till
    t.setIdle(true);
    expect(await t.service.compactIfDue()).toBe(true);
    expect(t.compactions).toHaveLength(1);
    // Done: not again for the same erasure.
    t.at(T0 + 10 * ERASE_COMPACT_DEBOUNCE_MS);
    expect(await t.service.compactIfDue()).toBe(false);
    // Two more erasures close together make one more compaction.
    await t.erase('pat-2');
    t.at(T0 + 10 * ERASE_COMPACT_DEBOUNCE_MS + 1_000);
    await t.erase('pat-3');
    expect(await t.service.compactIfDue()).toBe(false);
    t.at(T0 + 12 * ERASE_COMPACT_DEBOUNCE_MS);
    expect(await t.service.compactIfDue()).toBe(true);
    expect(t.compactions).toHaveLength(2);
  });

  it("past the relay's daily budget it waits for tomorrow (UTC); after any other failure, a while", async () => {
    const t = await setUp();
    await t.erase('pat-1');
    await t.service.compactIfDue();
    t.at(T0 + ERASE_COMPACT_DEBOUNCE_MS);
    t.refuseWith(
      Object.assign(new Error('Too many compactions today'), {
        name: 'SyncHttpError',
        status: 429,
        code: 'daily_limit',
      }),
    );
    expect(await t.service.compactIfDue()).toBe(false);
    expect(t.compactions).toHaveLength(1);
    t.refuseWith(null);
    t.at(Date.UTC(2026, 11, 10, 23, 59, 0));
    expect(await t.service.compactIfDue()).toBe(false);
    t.at(Date.UTC(2026, 11, 11, 0, 0, 0));
    expect(await t.service.compactIfDue()).toBe(true);
    expect(t.compactions).toHaveLength(2);

    // A network failure: a quarter of an hour.
    await t.erase('pat-2');
    const later = Date.UTC(2026, 11, 11, 1, 0, 0);
    t.at(later);
    await t.service.compactIfDue();
    t.at(later + ERASE_COMPACT_DEBOUNCE_MS);
    t.refuseWith(new Error('offline'));
    expect(await t.service.compactIfDue()).toBe(false);
    t.refuseWith(null);
    t.at(later + ERASE_COMPACT_DEBOUNCE_MS + 14 * 60_000);
    expect(await t.service.compactIfDue()).toBe(false);
    t.at(later + ERASE_COMPACT_DEBOUNCE_MS + 15 * 60_000);
    expect(await t.service.compactIfDue()).toBe(true);
  });

  it('a relay that cannot compact (the LAN hub) is left alone', async () => {
    const t = await setUp();
    const db = t.db;
    const bus = await CommandBus.open(db, 'dev-web-pc000001', 'unenforced');
    const service = new SyncService({
      db,
      bus,
      deviceId: 'dev-web-pc000001',
      relay: new MemoryRelay().view('dev-web-pc000001'),
      manual: true,
      isIdle: () => true,
    });
    await t.erase('pat-1');
    expect(await service.compactIfDue()).toBe(false);
  });
});

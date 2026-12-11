/**
 * R2-M2 in the app: after a patient is erased (written here or synced in), the sync service
 * compacts the relay with the ledger's scrub: once, debounced, only at an idle moment, and past the
 * relay's daily budget not before tomorrow. A real ledger; synthetic patients only.
 */
import { CommandBus, type CommandContext } from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { ERASE_COMPACT_DEBOUNCE_MS, MemoryRelay, SyncEngine } from '@dawa/sync';
import { describe, expect, it, vi } from 'vitest';
import { readKeyChange, writeKeyChange } from './remove-device.js';
import {
  getSyncStatus,
  KEY_CHANGE_FAILED_MESSAGE,
  SyncService,
  type LiveRelay,
} from './service.js';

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

    // A network failure, another day (at most two are begun a day): a quarter of an hour.
    await t.erase('pat-2');
    const later = Date.UTC(2026, 11, 12, 1, 0, 0);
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

  it.each([
    [
      'the base bytes used up',
      () =>
        Object.assign(new Error('Too much was compacted today'), {
          name: 'SyncHttpError',
          status: 429,
          code: 'quota_exceeded',
        }),
    ],
    [
      'a line too slow to finish',
      () =>
        Object.assign(new Error('could not finish in time'), { name: 'CompactionTooSlowError' }),
    ],
  ])('%s: not before tomorrow, never a quick retry (review #183)', async (_what, error) => {
    const t = await setUp();
    await t.erase('pat-1');
    await t.service.compactIfDue();
    t.at(T0 + ERASE_COMPACT_DEBOUNCE_MS);
    t.refuseWith(error());
    expect(await t.service.compactIfDue()).toBe(false);
    t.refuseWith(null);
    t.at(T0 + ERASE_COMPACT_DEBOUNCE_MS + 60 * 60_000);
    expect(await t.service.compactIfDue()).toBe(false);
    t.at(Date.UTC(2026, 11, 11, 0, 0, 0));
    expect(await t.service.compactIfDue()).toBe(true);
    expect(t.compactions).toHaveLength(2);
  });

  it('waits while a key change is owed: the key change goes first (review #183)', async () => {
    const t = await setUp();
    await writeKeyChange(t.db, {
      due: { next: T0, tries: 0, devices: ['dev-gone|00'] },
      failed: null,
      seenRetired: [],
    });
    await t.erase('pat-1');
    await t.service.compactIfDue();
    t.at(T0 + ERASE_COMPACT_DEBOUNCE_MS);
    expect(await t.service.compactIfDue()).toBe(false);
    expect(t.compactions).toHaveLength(0);
  });

  it('does not try while the device is offline (review #183)', async () => {
    const t = await setUp();
    await t.erase('pat-1');
    await t.service.compactIfDue();
    t.at(T0 + ERASE_COMPACT_DEBOUNCE_MS);
    vi.stubGlobal('navigator', { onLine: false });
    try {
      expect(await t.service.compactIfDue()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(t.compactions).toHaveLength(0);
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

describe('a key change owed after a removal and the relay allowance (review #183)', () => {
  async function owing(rekey: () => Promise<void>) {
    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    await runLedgerMigrations(db);
    const bus = await CommandBus.open(db, 'dev-web-pc000001', 'unenforced');
    let now = T0;
    const memory = new MemoryRelay().view('dev-web-pc000001');
    const service = new SyncService({
      db,
      bus,
      deviceId: 'dev-web-pc000001',
      relay: { ...memory, rekey },
      manual: true,
      now: () => now,
      isIdle: () => true,
    });
    await writeKeyChange(db, {
      due: { next: T0, tries: 0, devices: ['dev-gone|00'] },
      failed: null,
      seenRetired: [],
    });
    return { db, service, at: (t: number) => (now = t) };
  }

  it('the base bytes used up: tried again tomorrow, and never ends the key change', async () => {
    let calls = 0;
    const t = await owing(() => {
      calls += 1;
      return Promise.reject(
        Object.assign(new Error('Too much was compacted today'), {
          name: 'SyncHttpError',
          status: 429,
          code: 'quota_exceeded',
        }),
      );
    });
    // Three days of refusals: more than the 24 hours after which a key change is given up.
    for (const day of [10, 11, 12]) {
      t.at(Date.UTC(2026, 11, day, 9, 0, 0));
      await t.service.run();
    }
    expect(calls).toBe(3);
    const s = await readKeyChange(t.db);
    expect(s.failed).toBeNull();
    expect(s.due).toMatchObject({ tries: 0, next: Date.UTC(2026, 11, 13) });
    expect(s.due?.since).toBeUndefined();
    expect(getSyncStatus().keyChangeWarning).toBeNull();
  });

  it('a line too slow to finish: tried again tomorrow, and counted, so the owner is told', async () => {
    let calls = 0;
    const t = await owing(() => {
      calls += 1;
      return Promise.reject(
        Object.assign(new Error('could not finish in time'), { name: 'CompactionTooSlowError' }),
      );
    });
    const day10 = Date.UTC(2026, 11, 10, 9, 0, 0);
    t.at(day10);
    await t.service.run();
    expect((await readKeyChange(t.db)).due).toMatchObject({
      tries: 1,
      since: day10,
      next: Date.UTC(2026, 11, 11),
    });
    // Not before tomorrow (UTC).
    t.at(Date.UTC(2026, 11, 10, 23, 0, 0));
    await t.service.run();
    expect(calls).toBe(1);
    expect(getSyncStatus().keyChangeWarning).toBeNull();
    // Still too slow 24 hours later: given up, and Devices tells the owner to change the key.
    t.at(Date.UTC(2026, 11, 11, 9, 0, 0));
    await t.service.run();
    expect(calls).toBe(2);
    const s = await readKeyChange(t.db);
    expect(s.due).toBeNull();
    expect(s.failed).not.toBeNull();
    expect(getSyncStatus().keyChangeWarning).toBe(KEY_CHANGE_FAILED_MESSAGE);
  });

  it("this device's own background compaction holding the lock is not counted", async () => {
    const t = await owing(() =>
      Promise.reject(
        Object.assign(new Error('A cloud update is already running'), {
          name: 'CompactionRunningError',
        }),
      ),
    );
    await t.service.run();
    const s = await readKeyChange(t.db);
    expect(s.due).toMatchObject({ tries: 0, drops: 1 });
    expect(s.due?.next).toBe(T0 + 60_000);
  });
});

describe("another till's erasure that comes in while this till starts over (review #183)", () => {
  const DAY = 24 * 3600_000;

  async function ledger(id: string, clock: { now: number }) {
    const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
    await runLedgerMigrations(db);
    const bus = await CommandBus.open(db, id, 'unenforced');
    const ctx = (): CommandContext => ({
      tenantId: 'ten-local',
      branchId: 'br-main',
      deviceId: id,
      actorUserId: 'usr-1',
      nowMs: (clock.now += 1_000),
    });
    return { db, bus, ctx };
  }

  it('is not compacted again here a day later, with the idle check running between the pages', async () => {
    const relay = new MemoryRelay();
    // Till B: another till, syncing with the sync package's engine.
    const bClock = { now: T0 };
    const b = await ledger('dev-web-tillb01', bClock);
    const bEngine = new SyncEngine(b.db, b.bus, 'dev-web-tillb01', relay.view('dev-web-tillb01'), {
      now: () => bClock.now,
    });
    const products = async (from: number, n: number) => {
      for (let i = from; i < from + n; i += 1) {
        await b.bus.dispatch(
          {
            type: 'product.upserted',
            payload: {
              productId: `prd-${String(i)}`,
              fields: { brandName: `Sim Item ${String(i)}` },
            },
          },
          b.ctx(),
        );
      }
    };
    // This till: the sync service, served 3 ops a page; `between` runs before each pull.
    const clock = { now: T0 };
    const a = await ledger('dev-web-pc000001', clock);
    const compactions: number[] = [];
    let between: (() => Promise<void>) | null = null;
    const view = relay.view('dev-web-pc000001');
    const live: LiveRelay = {
      kind: view.kind,
      relayId: view.relayId,
      push: (d, ops) => view.push(d, ops),
      pull: async (cursor, limit, options) => {
        if (between) await between();
        return view.pull(cursor, Math.min(limit, 3), options);
      },
      compactErased: () => {
        compactions.push(clock.now);
        return Promise.resolve();
      },
    };
    const service = new SyncService({
      db: a.db,
      bus: a.bus,
      deviceId: 'dev-web-pc000001',
      relay: live,
      manual: true,
      now: () => clock.now,
      isIdle: () => true,
    });
    await products(0, 6);
    await bEngine.syncOnce();
    await service.run(); // this till joins
    expect(await service.compactIfDue()).toBe(false);
    // This till is shut for the night. B erases a patient and compacts (a newer epoch).
    await b.bus.dispatch(
      {
        type: 'patient.upserted',
        payload: {
          patientId: 'pat-b',
          createdAt: new Date(bClock.now).toISOString(),
          fields: { name: 'Sim Patient Other', phone: '+256700000078' },
        },
      },
      b.ctx(),
    );
    await b.bus.dispatch(
      {
        type: 'patient.erased',
        payload: {
          patientId: 'pat-b',
          erasedAt: new Date(bClock.now).toISOString(),
          basis: 'patient_request',
          scrubbedOps: {},
        },
      },
      b.ctx(),
    );
    await products(6, 4);
    await bEngine.syncOnce();
    relay.rebuild();
    // This till comes back and starts over; the 5-second check runs between its pages.
    clock.now = T0 + 8 * 3600_000;
    let checks = 0;
    between = async () => {
      clock.now += 5_000;
      checks += 1;
      await service.compactIfDue();
    };
    await service.run();
    between = null;
    expect(checks).toBeGreaterThanOrEqual(4);
    // B's erasure came in with the start-over: B compacted for it; nothing is owed here.
    clock.now += 2 * DAY;
    expect(await service.compactIfDue()).toBe(false);
    clock.now += 2 * DAY;
    expect(await service.compactIfDue()).toBe(false);
    expect(compactions).toHaveLength(0);
  });
});

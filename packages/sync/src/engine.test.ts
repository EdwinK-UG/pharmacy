/**
 * SyncEngine over the in-memory relay (ADR-025). Made-up data only.
 */
import {
  canonicalJson,
  CommandBus,
  computeOpHash,
  listAuditEntries,
  listStockReviews,
  patientScrubDigest,
  rebuildProjections,
  scrubbedUpsertPayload,
  verifyLedgerIntegrity,
  type CommandContext,
  type LedgerCommand,
  type LedgerOpType,
} from '@dawa/core';
import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { sql, type Kysely } from 'kysely';
import { afterEach, describe, expect, it } from 'vitest';
import { SyncEngine, summariseRemoteOps, type RemoteOpsSummary } from './engine.js';
import type { ChainedSyncOp } from './index.js';
import { MemoryRelay } from './memory-relay.js';

interface Device {
  id: string;
  db: Kysely<LedgerDatabase>;
  bus: CommandBus;
  engine: SyncEngine;
  clockMs: number;
  shiftId: string;
  n: number;
}

const T0 = Date.UTC(2026, 10, 3, 6, 0, 0);
const open: Device[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.db.destroy()));
});

async function device(id: string, relay: MemoryRelay, clockMs = T0): Promise<Device> {
  const db = createDawaDb<LedgerDatabase>(new NodeSqliteExecutor(':memory:'));
  await runLedgerMigrations(db);
  const bus = await CommandBus.open(db, id, 'unenforced');
  const d: Device = {
    id,
    db,
    bus,
    clockMs,
    shiftId: `shift-${id}`,
    n: 0,
    engine: new SyncEngine(db, bus, id, relay.view(id), {
      pageSize: 7,
      pushBatch: 5,
      now: () => d.clockMs,
    }),
  };
  open.push(d);
  return d;
}

function ctx(d: Device): CommandContext {
  return {
    tenantId: 'ten-sync',
    branchId: 'br-1',
    deviceId: d.id,
    actorUserId: 'usr-1',
    nowMs: d.clockMs,
  };
}

async function run<T extends LedgerOpType>(d: Device, cmd: LedgerCommand<T>) {
  d.clockMs += 1_000;
  return d.bus.dispatch(cmd, ctx(d));
}

async function tryRun<T extends LedgerOpType>(d: Device, cmd: LedgerCommand<T>) {
  try {
    return await run(d, cmd);
  } catch {
    return null;
  }
}

async function seedShop(d: Device): Promise<void> {
  for (const p of ['prod-a', 'prod-b']) {
    await run(d, {
      type: 'product.upserted',
      payload: { productId: p, fields: { brandName: `Sim ${p}`, regClass: 'OTC' } },
    });
    // The unit `sell` uses (the bus checks qty x unit size = qtyBase since R1-S1).
    await run(d, {
      type: 'product_unit.upserted',
      payload: {
        productId: p,
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 500,
        splittable: false,
      },
    });
    await run(d, {
      type: 'batch.received',
      payload: {
        batchId: `b-${p}`,
        productId: p,
        batchNo: `BN-${p}`,
        expiryDate: '2029-01-31',
        costPerBaseUnit: 100,
        receivedAt: new Date(d.clockMs).toISOString(),
        qtyBase: 100,
        movementId: `m-rcv-${p}`,
      },
    });
  }
}

async function openShift(d: Device): Promise<void> {
  await run(d, {
    type: 'shift.opened',
    payload: {
      shiftId: d.shiftId,
      userId: 'usr-1',
      openingFloatUgx: 0,
      openedAt: new Date(d.clockMs).toISOString(),
    },
  });
}

async function sell(d: Device, productId: string, qty: number, batchId: string | null) {
  d.n += 1;
  const id = `${d.id}-${String(d.n)}`;
  return tryRun(d, {
    type: 'sale.completed',
    payload: {
      saleId: `s-${id}`,
      number: `RCP-${id}`,
      channel: 'retail',
      cashierId: 'usr-1',
      shiftId: d.shiftId,
      subtotalUgx: qty * 500,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: qty * 500,
      roundingUgx: 0,
      createdAt: new Date(d.clockMs).toISOString(),
      lines: [
        {
          lineId: `l-${id}`,
          productId,
          batchId,
          movementId: `m-${id}`,
          unitLevel: 'tab',
          qty,
          qtyBase: qty,
          unitPriceUgx: 500,
          discountUgx: 0,
          costBaseUgx: 100,
        },
      ],
      payments: [{ paymentId: `p-${id}`, method: 'cash', amountUgx: qty * 500 }],
    },
  });
}

async function stockOf(d: Device, batchId: string): Promise<number> {
  const r = await d.db
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', batchId)
    .executeTakeFirst();
  return r?.qty_base ?? 0;
}

async function snapshot(db: Kysely<LedgerDatabase>): Promise<Record<string, string[]>> {
  const tables = await sql<{ name: string }>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 7) <> 'sqlite_'
  `.execute(db);
  const out: Record<string, string[]> = {};
  for (const { name } of tables.rows) {
    if (['sync_state', 'sync_local', 'parked_carts'].includes(name)) continue;
    const rows = await sql<Record<string, unknown>>`SELECT * FROM ${sql.table(name)}`.execute(db);
    out[name] = rows.rows.map((r) => JSON.stringify(r)).sort();
  }
  return out;
}

async function expectSame(a: Device, b: Device): Promise<void> {
  expect(await snapshot(b.db)).toEqual(await snapshot(a.db));
}

describe('SyncEngine (ADR-025)', () => {
  it('syncs counted and found stock from one till to another', async () => {
    const relay = new MemoryRelay();
    const pc = await device('adjust-pc', relay);
    const phone = await device('adjust-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    pc.clockMs += 1_000;
    const moves = await pc.bus.adjustStock(
      {
        productId: 'prod-a',
        reason: 'counted',
        batches: [{ batchId: 'b-prod-a', expectedQtyBase: 100, countedQtyBase: 95 }],
        found: [{ batchNo: 'FOUND-01', expiryDate: '2029-08-31', countedQtyBase: 3 }],
      },
      ctx(pc),
    );
    expect(await pc.engine.syncOnce()).toMatchObject({ pushed: 2, blocked: null });
    expect(await phone.engine.syncOnce()).toMatchObject({ inserted: 2, blocked: null });
    expect(await stockOf(phone, 'b-prod-a')).toBe(95);
    expect(await stockOf(phone, moves[1]?.payload.stockCount?.batchId ?? '')).toBe(3);
  });

  it('reconciles two offline found receipts for the same physical batch without rewriting either', async () => {
    const relay = new MemoryRelay();
    const pc = await device('found-pc', relay);
    const phone = await device('found-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    pc.clockMs += 2_000;
    phone.clockMs = pc.clockMs + 1_000;
    const input = {
      productId: 'prod-a',
      reason: 'found' as const,
      batches: [],
      found: [{ batchNo: 'FOUND-07', expiryDate: '2029-10-01', countedQtyBase: 6 }],
    };
    const originals = [
      ...(await pc.bus.adjustStock(input, ctx(pc))),
      ...(await phone.bus.adjustStock(
        {
          ...input,
          found: [
            { batchNo: ' found-07 ', expiryDate: '2029-10-01', countedQtyBase: 6 },
            { batchNo: 'FOUND-07', expiryDate: '2029-11-01', countedQtyBase: 4 },
          ],
        },
        ctx(phone),
      )),
    ];
    expect(originals).toHaveLength(3);
    expect(originals.every((op) => op.type === 'batch.received' && op.schemaVersion === 1)).toBe(
      true,
    );
    const [first, second, differentExpiry] = originals.map(
      (op) => op.payload.stockCount?.batchId ?? '',
    );
    if (!first || !second || !differentExpiry)
      throw new Error('Expected three found receipt records');
    expect(first).not.toBe(second);

    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    await pc.bus.replayIfDue();
    await phone.bus.replayIfDue();

    const [row] = await listStockReviews(pc.db);
    if (!row) throw new Error('Expected one physical batch in Stock Review');
    expect(row).toMatchObject({
      batchIds: [first, second].sort(),
      observedQtyBase: 6,
      ledgerQtyBase: 12,
      activity: [{ opId: originals[0]?.id, countedQtyBase: 6 }],
    });
    expect(await listStockReviews(phone.db)).toEqual([row]);
    expect(await listStockReviews(pc.db, second)).toEqual([row]);
    expect(await listStockReviews(pc.db, { productId: 'prod-a' })).toEqual([row]);
    expect(await pc.engine.syncOnce()).toMatchObject({ inserted: 0, blocked: null });
    expect(await phone.engine.syncOnce()).toMatchObject({ inserted: 0, blocked: null });
    expect(await listStockReviews(pc.db)).toEqual([row]);

    pc.clockMs += 2_000;
    const correction = await pc.bus.adjustStock(
      {
        productId: 'prod-a',
        reason: 'counted',
        note: 'Checked the physical shelf',
        batches: [{ batchId: row.batchId, expectedQtyBase: 12, countedQtyBase: 6 }],
        found: [],
        review: { batchId: row.batchId, token: row.token },
      },
      ctx(pc),
    );
    expect(correction).toMatchObject([
      { type: 'stock.moved', schemaVersion: 1, payload: { qtyBase: -6 } },
      {
        type: 'alert.resolved',
        schemaVersion: 1,
        payload: {
          stockCount: { beforeQtyBase: 12, afterQtyBase: 6, reviewBatchIds: row.batchIds },
        },
      },
    ]);

    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await phone.bus.replayIfDue();
    for (const till of [pc, phone]) {
      expect((await stockOf(till, first)) + (await stockOf(till, second))).toBe(6);
      expect(await stockOf(till, differentExpiry)).toBe(4);
      const stored = await till.db
        .selectFrom('ops')
        .select(['id', 'hash', 'schema_version'])
        .where(
          'id',
          'in',
          originals.map((op) => op.id),
        )
        .orderBy('id')
        .execute();
      expect(stored).toEqual(
        originals
          .map((op) => ({ id: op.id, hash: op.hash, schema_version: 1 }))
          .sort((a, b) => a.id.localeCompare(b.id)),
      );
      expect((await verifyLedgerIntegrity(till.db)).valid).toBe(true);
      expect(await listStockReviews(till.db)).toEqual([]);
      expect(await till.engine.syncOnce()).toMatchObject({ inserted: 0, blocked: null });
      expect(await listStockReviews(till.db)).toEqual([]);
      const audit = await listAuditEntries(till.db, { categories: ['stock'] });
      expect(audit.entries.find((entry) => entry.opId === correction[1]?.id)?.summary).toContain(
        '12 → 6 (Counted (stock take)) · Checked the physical shelf',
      );
    }
  });

  it('keeps both offline counts and updates one Stock Review row through repeated sync', async () => {
    const relay = new MemoryRelay();
    const pc = await device('count-pc', relay);
    const phone = await device('count-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    const count = {
      productId: 'prod-a',
      reason: 'counted' as const,
      batches: [{ batchId: 'b-prod-a', expectedQtyBase: 100, countedQtyBase: 40 }],
      found: [],
    };
    phone.clockMs = pc.clockMs + 1_000;
    pc.clockMs += 2_000;
    await pc.bus.adjustStock(count, ctx(pc));
    await phone.bus.adjustStock(count, ctx(phone));
    expect(await stockOf(pc, 'b-prod-a')).toBe(40);
    expect(await stockOf(phone, 'b-prod-a')).toBe(40);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    await pc.bus.replayIfDue();
    await phone.bus.replayIfDue();

    const [row] = await listStockReviews(pc.db);
    expect(row).toMatchObject({
      batchId: 'b-prod-a',
      observedQtyBase: 40,
      ledgerQtyBase: -20,
      activity: [{ deviceId: phone.id, qtyBase: -60, countedQtyBase: 40 }],
    });
    expect(await listStockReviews(phone.db)).toEqual([row]);
    expect(await listStockReviews(pc.db, { productId: 'prod-a' })).toEqual([row]);
    expect(await pc.engine.syncOnce()).toMatchObject({ inserted: 0, blocked: null });
    expect(await phone.engine.syncOnce()).toMatchObject({ inserted: 0, blocked: null });
    expect(await listStockReviews(pc.db)).toEqual([row]);

    // A plain count cannot skip past a batch that is waiting in Stock Review.
    await expect(
      pc.bus.adjustStock(
        { ...count, batches: [{ batchId: 'b-prod-a', expectedQtyBase: -20, countedQtyBase: 40 }] },
        ctx(pc),
      ),
    ).rejects.toThrow('Check this batch in Stock Review before adjusting it.');

    // A later review confirmation supersedes the two original observations.
    pc.clockMs += 1_000;
    const corrections = await pc.bus.adjustStock(
      {
        ...count,
        review: { batchId: 'b-prod-a', token: row?.token ?? '' },
        batches: [{ batchId: 'b-prod-a', expectedQtyBase: -20, countedQtyBase: 40 }],
        note: 'Shelf recounted',
      },
      ctx(pc),
    );
    expect(corrections).toMatchObject([{ schemaVersion: 1, payload: { qtyBase: 60 } }]);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    expect(await listStockReviews(pc.db)).toEqual([]);
    expect(await listStockReviews(phone.db)).toEqual([]);
    expect(await stockOf(phone, 'b-prod-a')).toBe(40);
    const audit = await listAuditEntries(phone.db, { categories: ['stock'] });
    expect(
      audit.entries.filter((entry) => entry.summary.startsWith('Adjusted stock')),
    ).toHaveLength(2);
    expect(audit.entries.find((entry) => entry.opId === corrections[0]?.id)?.summary).toContain(
      '-20 → 40 (Counted (stock take)) · Shelf recounted',
    );
  });

  it('flags an offline sale against a count and stays quiet for sales that have seen it', async () => {
    const relay = new MemoryRelay();
    const pc = await device('adjust-pc', relay);
    const phone = await device('sale-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    pc.clockMs += 1_000;
    await pc.bus.adjustStock(
      {
        productId: 'prod-a',
        reason: 'counted',
        batches: [{ batchId: 'b-prod-a', expectedQtyBase: 100, countedQtyBase: 90 }],
        found: [],
      },
      ctx(pc),
    );
    phone.clockMs = pc.clockMs + 1_000;
    await openShift(phone);
    const sale = await sell(phone, 'prod-a', 10, 'b-prod-a');
    expect(sale).not.toBeNull();
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    const [initial] = await listStockReviews(pc.db);
    expect(initial).toMatchObject({
      observedQtyBase: 90,
      ledgerQtyBase: 80,
      activity: [{ opId: sale?.id, type: 'sale.completed', qtyBase: -10 }],
    });

    const secondSale = await sell(phone, 'prod-a', 5, 'b-prod-a');
    expect(secondSale).not.toBeNull();
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    const [row] = await listStockReviews(pc.db);
    expect(row).toMatchObject({
      ledgerQtyBase: 75,
      activity: [{ opId: sale?.id }, { opId: secondSale?.id, qtyBase: -5 }],
    });
    expect(await listStockReviews(phone.db)).toEqual([row]);
    await expect(
      pc.bus.adjustStock(
        {
          productId: 'prod-a',
          reason: 'counted',
          batches: [{ batchId: 'b-prod-a', expectedQtyBase: 75, countedQtyBase: 75 }],
          found: [],
          review: { batchId: 'b-prod-a', token: initial?.token ?? '' },
        },
        ctx(pc),
      ),
    ).rejects.toThrow('Stock review has changed');

    const confirmation = await pc.bus.adjustStock(
      {
        productId: 'prod-a',
        reason: 'counted',
        batches: [{ batchId: 'b-prod-a', expectedQtyBase: 75, countedQtyBase: 75 }],
        found: [],
        review: { batchId: 'b-prod-a', token: row?.token ?? '' },
      },
      ctx(pc),
    );
    expect(confirmation).toMatchObject([{ type: 'alert.resolved', schemaVersion: 1 }]);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await phone.bus.replayIfDue();
    expect(await listStockReviews(phone.db)).toEqual([]);
    const audit = await listAuditEntries(phone.db, { categories: ['stock'] });
    expect(audit.entries.find((entry) => entry.opId === confirmation[0]?.id)?.summary).toContain(
      '75 → 75',
    );

    const subsequent = await sell(phone, 'prod-a', 2, 'b-prod-a');
    expect(subsequent).not.toBeNull();
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    expect(await stockOf(pc, 'b-prod-a')).toBe(73);
    expect(await listStockReviews(pc.db)).toEqual([]);
  });

  it('tells the screens which products and batches a pulled page touched (R3-M4)', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 333);
    await seedShop(pc);
    await openShift(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await openShift(phone);
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();

    const seen: (RemoteOpsSummary | null)[] = [];
    const listening = new SyncEngine(pc.db, pc.bus, pc.id, relay.view(pc.id), {
      pageSize: 7,
      now: () => pc.clockMs,
      onProjectionsCommitted: (change) => seen.push(change),
    });
    await sell(phone, 'prod-b', 2, 'b-prod-b');
    await phone.engine.syncOnce();
    await listening.syncOnce();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.opTypes).toEqual(['sale.completed']);
    expect(seen[0]?.productIds).toEqual(['prod-b']);
    expect(seen[0]?.batchIds).toEqual(['b-prod-b']);
  });

  it('summariseRemoteOps reads product and batch ids at any depth, each once', () => {
    expect(
      summariseRemoteOps([
        { type: 'sale.completed', payload: { lines: [{ productId: 'p1', batchId: 'b1' }] } },
        { type: 'batch.status_changed', payload: { batchId: 'b2', status: 'recalled' } },
        { type: 'sale.completed', payload: { lines: [{ productId: 'p1', batchId: null }] } },
        { type: 'patient.upserted', payload: { patientId: 'x', name: 'Synthetic Person' } },
      ]),
    ).toEqual({
      opTypes: ['sale.completed', 'batch.status_changed', 'patient.upserted'],
      productIds: ['p1'],
      batchIds: ['b1', 'b2'],
    });
  });

  it('a phone joins, both sell offline, both sync: identical stock and sales, nothing waiting', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 333);
    await seedShop(pc);
    await openShift(pc);
    // The seed's 6 ops (2 products, their units and batches) and the shift.
    expect((await pc.engine.syncOnce()).pushed).toBe(7);
    const first = await phone.engine.syncOnce();
    expect(first).toMatchObject({ pulled: 7, inserted: 7, blocked: null });
    await openShift(phone);

    relay.offline = true;
    await sell(pc, 'prod-a', 7, 'b-prod-a');
    await sell(pc, 'prod-b', 2, 'b-prod-b');
    await sell(phone, 'prod-a', 5, 'b-prod-a');
    await expect(phone.engine.syncOnce()).rejects.toThrow(/offline/);
    expect(await phone.engine.pendingCount()).toBe(2);

    relay.offline = false;
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    expect(await stockOf(pc, 'b-prod-a')).toBe(88);
    expect(await stockOf(phone, 'b-prod-a')).toBe(88);
    await expectSame(pc, phone);
    expect(await pc.engine.pendingCount()).toBe(0);
    expect(await phone.engine.pendingCount()).toBe(0);
    expect((await verifyLedgerIntegrity(phone.db)).valid).toBe(true);
    expect((await phone.engine.position()).syncedAt).not.toBeNull();
  });

  for (const seed of [11, 29, 47, 83, 101]) {
    it(`three devices, random offline work and sync rounds (seed ${String(seed)}): all converge to the rebuild`, async () => {
      let s = seed;
      const r = () => {
        s = (s * 1103515245 + 12345) % 2147483648;
        return s / 2147483648;
      };
      const relay = new MemoryRelay();
      const ds = [
        await device('dev-a', relay, T0),
        await device('dev-b', relay, T0 + 50_000),
        await device('dev-c', relay, T0 - 40_000),
      ];
      const [a] = ds as [Device];
      await seedShop(a);
      for (const d of ds) {
        await d.engine.syncOnce();
        await openShift(d);
      }
      for (let step = 0; step < 80; step += 1) {
        const d = ds[Math.floor(r() * ds.length)] as Device;
        const roll = r();
        const productId = r() < 0.5 ? 'prod-a' : 'prod-b';
        if (roll < 0.15) {
          await d.engine.syncOnce();
        } else if (roll < 0.55) {
          await sell(d, productId, 1 + Math.floor(r() * 5), r() < 0.8 ? `b-${productId}` : null);
        } else if (roll < 0.7) {
          d.n += 1;
          await tryRun(d, {
            type: 'batch.received',
            payload: {
              batchId: `b-${d.id}-${String(d.n)}`,
              productId,
              batchNo: `BN-${String(d.n)}`,
              expiryDate: '2028-12-31',
              costPerBaseUnit: 120,
              receivedAt: new Date(d.clockMs).toISOString(),
              qtyBase: 10,
              movementId: `m-r-${d.id}-${String(d.n)}`,
            },
          });
        } else if (roll < 0.85) {
          await tryRun(d, {
            type: 'product.upserted',
            payload: { productId, fields: { brandName: `Sim ${productId} v${String(step)}` } },
          });
        } else {
          await tryRun(d, {
            type: 'product_unit.upserted',
            payload: {
              productId,
              level: 'tab',
              name: 'Tablet',
              baseQty: 1,
              sellPriceUgx: 100 * (1 + Math.floor(r() * 9)),
              splittable: false,
            },
          });
        }
      }
      for (let round = 0; round < 2; round += 1) {
        for (const d of ds) {
          const rep = await d.engine.syncOnce();
          expect(rep.blocked, `seed ${String(seed)}`).toBeNull();
        }
      }
      // Replays were deferred during the rounds (never mid-sale); the idle moment comes now.
      for (const d of ds) await d.bus.replayIfDue();
      const [x, y, z] = ds as [Device, Device, Device];
      await expectSame(x, y);
      await expectSame(x, z);
      const before = await snapshot(x.db);
      await rebuildProjections(x.db);
      expect(await snapshot(x.db), `seed ${String(seed)}: rebuild`).toEqual(before);
      for (const d of ds) expect(await d.engine.pendingCount()).toBe(0);
    }, 30_000);
  }

  it('an op from a newer app stops the pull before it; the cursor waits there', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    const last = relay.log[relay.log.length - 1] as ChainedSyncOp;
    relay.log.push({ ...last, id: 'op-future', seq: last.seq + 1, type: 'future.thing' });
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toMatchObject({ reason: 'update_app', opId: 'op-future' });
    expect(rep.inserted).toBe(6);
    expect((await phone.engine.position()).pullCursor).toBeNull();
    // Again: the same stop, nothing new, nothing skipped.
    const again = await phone.engine.syncOnce();
    expect(again.blocked?.reason).toBe('update_app');
    expect(again.inserted).toBe(0);
  });

  it('an edited op (stock changed on the server) is refused by the chain check', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    const i = relay.log.findIndex((o) => o.type === 'batch.received');
    const op = relay.log[i] as ChainedSyncOp;
    relay.log[i] = { ...op, payload: { ...(op.payload as object), qtyBase: 100000 } };
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked?.reason).toBe('chain');
    expect(await stockOf(phone, 'b-prod-a')).toBe(0);
  });

  it("another pharmacy's ops are refused", async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(phone); // the phone already belongs to its own pharmacy
    await seedShop(pc);
    relay.log.splice(0);
    await pc.engine.syncOnce();
    for (const o of relay.log) Object.assign(o, { tenantId: 'ten-other' });
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked?.reason).toBe('wrong_pharmacy');
    expect(rep.inserted).toBe(0);
  });

  it('a gap in a device chain stops the pull before the gap', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    relay.log.splice(1, 1); // the relay lost op 2
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked?.reason).toBe('gap');
    expect(rep.inserted).toBe(1);
  });

  it('a push cut off part way resumes without duplicates', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    await openShift(pc);
    for (let i = 0; i < 8; i += 1) await sell(pc, 'prod-a', 1, 'b-prod-a');
    const realPush = relay.push.bind(relay);
    let calls = 0;
    relay.push = async (deviceId, ops) => {
      calls += 1;
      if (calls === 2) throw new Error('connection reset');
      return realPush(deviceId, ops);
    };
    await expect(pc.engine.syncOnce()).rejects.toThrow(/reset/);
    expect((await pc.engine.position()).pushedSeq).toBe(5);
    await pc.engine.syncOnce();
    expect(relay.log.map((o) => o.seq)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    expect(await pc.engine.pendingCount()).toBe(0);
  });

  it('a device whose ledger is behind its own chain on the relay gets its own ops back first', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    await openShift(pc);
    await sell(pc, 'prod-a', 3, 'b-prod-a');
    await pc.engine.syncOnce();
    // The same device id on a fresh ledger holding only its first two ops (an older backup).
    const back = await device('dev-pc', relay, pc.clockMs);
    await back.bus.ingestRemoteOps(
      relay.log
        .slice(0, 2)
        .map((o) => ({ ...o, approverUserId: o.approverUserId ?? null }) as never),
    );
    const rep = await back.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect(rep.inserted).toBe(6);
    // Its next op continues the chain the relay holds (seq 9), it does not fork it.
    const next = await run(back, {
      type: 'product.upserted',
      payload: { productId: 'prod-a', fields: { dosageForm: 'tablet' } },
    });
    expect(next.seq).toBe(9);
    const after = await back.engine.syncOnce();
    expect(after).toMatchObject({ pushed: 1, blocked: null });
    expect(relay.log[relay.log.length - 1]?.id).toBe(next.id);
  });

  it('two different histories for one device are reported as a fork, not merged', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    const twin = await device('dev-pc', relay, pc.clockMs + 5_000);
    await run(twin, {
      type: 'product.upserted',
      payload: { productId: 'prod-z', fields: { brandName: 'Sim Z' } },
    });
    const rep = await twin.engine.syncOnce();
    expect(rep.blocked?.reason).toBe('fork');
    // Nothing of the twin's was accepted by the relay.
    expect(relay.log.filter((o) => o.deviceId === 'dev-pc')).toHaveLength(6);
  });

  it('a restored device whose credential ops are placeholders does not resend what the relay holds', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    // As after a restore: positions cleared, and op 1 came back with its payload replaced.
    await pc.db.deleteFrom('sync_state').execute();
    const first = await pc.db
      .selectFrom('ops')
      .select('id')
      .where('seq', '=', 1)
      .executeTakeFirstOrThrow();
    await pc.db
      .insertInto('redacted_ops')
      .values({ op_id: first.id, restore_id: 'rst-1', payload_digest: '0'.repeat(64) })
      .execute();
    const rep = await pc.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect((await pc.engine.position()).pushedSeq).toBe(6);
    expect(relay.log).toHaveLength(6);
  });

  it('a placeholder op the relay never received blocks the push (it cannot be verified elsewhere)', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    const first = await pc.db
      .selectFrom('ops')
      .select('id')
      .where('seq', '=', 1)
      .executeTakeFirstOrThrow();
    await pc.db
      .insertInto('redacted_ops')
      .values({ op_id: first.id, restore_id: 'rst-1', payload_digest: '0'.repeat(64) })
      .execute();
    const rep = await pc.engine.syncOnce();
    expect(rep.blocked?.reason).toBe('restored_ledger');
    expect(relay.log).toHaveLength(0);
  });

  it('a replay is deferred: the ops are stored, shown only after replayIfDue, and the mark survives', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 100);
    await seedShop(pc);
    await openShift(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await openShift(phone);
    // Both offline: the phone sells with no stock record (order-sensitive), the PC receives later.
    relay.offline = true;
    await sell(phone, 'prod-a', 3, null);
    pc.clockMs += 60_000;
    await tryRun(pc, {
      type: 'batch.received',
      payload: {
        batchId: 'b-late',
        productId: 'prod-a',
        batchNo: 'BN-LATE',
        expiryDate: '2029-01-31',
        costPerBaseUnit: 100,
        receivedAt: new Date(pc.clockMs).toISOString(),
        qtyBase: 10,
        movementId: 'm-late',
      },
    });
    relay.offline = false;
    await phone.engine.syncOnce();
    const rep = await pc.engine.syncOnce();
    expect(rep).toMatchObject({ replayDue: true, replays: 0, blocked: null });
    expect(await pc.bus.replayDue()).toBe(true);
    // Stored but not shown yet: the PC's projections still lack the phone's sale.
    expect(
      await pc.db.selectFrom('sales').select('id').where('device_id', '=', 'dev-phone').execute(),
    ).toEqual([]);
    expect(await pc.bus.replayIfDue()).toBe(true);
    expect(await pc.bus.replayDue()).toBe(false);
    expect(
      await pc.db.selectFrom('sales').select('id').where('device_id', '=', 'dev-phone').execute(),
    ).toHaveLength(1);
    const before = await snapshot(pc.db);
    await rebuildProjections(pc.db);
    expect(await snapshot(pc.db)).toEqual(before);
  });

  it('a page that made a replay rebuild everything is reported as "anything may have changed" (review of #185)', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 100);
    await seedShop(pc);
    await openShift(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await openShift(phone);
    relay.offline = true;
    await sell(phone, 'prod-a', 3, null);
    pc.clockMs += 60_000;
    await tryRun(pc, {
      type: 'batch.received',
      payload: {
        batchId: 'b-late',
        productId: 'prod-a',
        batchNo: 'BN-LATE',
        expiryDate: '2029-01-31',
        costPerBaseUnit: 100,
        receivedAt: new Date(pc.clockMs).toISOString(),
        qtyBase: 10,
        movementId: 'm-late',
      },
    });
    relay.offline = false;
    await phone.engine.syncOnce();
    const seen: (RemoteOpsSummary | null)[] = [];
    const now = new SyncEngine(pc.db, pc.bus, pc.id, relay.view(pc.id), {
      pageSize: 7,
      now: () => pc.clockMs,
      replay: 'now',
      onProjectionsCommitted: (change) => seen.push(change),
    });
    const rep = await now.syncOnce();
    expect(rep.replays).toBeGreaterThan(0);
    expect(seen).toContain(null);
  });

  it('an op dated more than a day ahead stops the pull with a clock block naming the device', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay, T0 + 3 * 24 * 3600_000);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toMatchObject({ reason: 'clock', deviceId: 'dev-pc' });
    expect(rep.inserted).toBe(0);
  });

  it('the same op twice in one page is not taken for tampering', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    relay.log.splice(2, 0, relay.log[1] as ChainedSyncOp);
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect(rep.inserted).toBe(6);
  });

  it('a relay that takes part of a push (a size cap) is not reported as a fork', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    const real = relay.push.bind(relay);
    relay.push = (deviceId, ops) => real(deviceId, ops.slice(0, 2));
    const rep = await pc.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect(relay.log).toHaveLength(6);
  });
});

describe('relay rebuilt or lost data (ADR-026 reset and gap)', () => {
  it('a relay rebuilt in a new epoch: the pull starts again and nothing is lost or doubled', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    const before = await snapshot(phone.db);
    relay.rebuild();
    await run(pc, {
      type: 'product.upserted',
      payload: { productId: 'prod-n', fields: { brandName: 'Sim N' } },
    });
    expect((await pc.engine.syncOnce()).blocked).toBeNull();
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect(rep.inserted).toBe(1); // the rest was already here
    expect(await snapshot(phone.db)).not.toEqual(before);
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
  });

  it("a relay that lost the end of this device's chain gets it sent again (push gap)", async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    expect((await pc.engine.position()).pushedSeq).toBe(6);
    // The relay comes back from its own backup holding only the PC's first two ops.
    relay.rebuild((o) => o.seq <= 2);
    await run(pc, {
      type: 'product.upserted',
      payload: { productId: 'prod-n', fields: { brandName: 'Sim N' } },
    });
    const rep = await pc.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect(relay.log.map((o) => o.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect((await phone.engine.syncOnce()).blocked).toBeNull();
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
  });

  it("a relay holding a different op at this device's next position is a fork", async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    await seedShop(pc);
    await pc.engine.syncOnce();
    const twin = await device('dev-pc', relay, pc.clockMs + 5_000);
    await run(twin, {
      type: 'product.upserted',
      payload: { productId: 'prod-z', fields: { brandName: 'Sim Z' } },
    });
    expect((await twin.engine.syncOnce()).blocked?.reason).toBe('fork');
  });
});

describe('erasure on request over sync (ADR-024 section 6, ADR-025)', () => {
  const NAME = 'Sim Patient Nakato';

  async function addPatient(d: Device, id: string, name: string): Promise<void> {
    await run(d, {
      type: 'patient.upserted',
      payload: {
        patientId: id,
        createdAt: new Date(d.clockMs).toISOString(),
        fields: { name, phone: '+256700000001' },
      },
    });
    await run(d, {
      type: 'patient.upserted',
      payload: { patientId: id, fields: { address: 'Sim Road 1' } },
    });
  }

  async function erase(d: Device, id: string): Promise<void> {
    await run(d, {
      type: 'patient.erased',
      payload: {
        patientId: id,
        erasedAt: new Date(d.clockMs).toISOString(),
        basis: 'patient_request',
        scrubbedOps: {},
      },
    });
  }

  async function opsText(d: Device): Promise<string> {
    const rows = await d.db.selectFrom('ops').select('payload').execute();
    return rows.map((r) => r.payload).join('\n');
  }

  it('a patient erased while offline reaches the phone scrubbed, vouched by the erase in a later page', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await seedShop(pc); // 4 ops, so the patient ops and the erase fall on different pages of 7
    await addPatient(pc, 'pat-1', NAME);
    for (let i = 0; i < 6; i += 1) {
      await run(pc, {
        type: 'product.upserted',
        payload: { productId: `prod-x${String(i)}`, fields: { brandName: `Sim X${String(i)}` } },
      });
    }
    await erase(pc, 'pat-1');
    expect(await opsText(pc)).not.toContain('Nakato');
    expect((await pc.engine.syncOnce()).blocked).toBeNull();
    // Only the scrubbed payloads ever left the PC.
    expect(JSON.stringify(relay.log)).not.toContain('Nakato');

    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toBeNull();
    expect(rep.inserted).toBe(relay.log.length);
    expect(await opsText(phone)).not.toContain('Nakato');
    expect(await verifyLedgerIntegrity(phone.db)).toMatchObject({ valid: true });
    const before = await snapshot(phone.db);
    await rebuildProjections(phone.db);
    expect(await snapshot(phone.db)).toEqual(before);
    // The eraser, a device that only saw the scrubbed ops, and a rebuild all agree.
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
    const pcBefore = await snapshot(pc.db);
    await rebuildProjections(pc.db);
    expect(await snapshot(pc.db)).toEqual(pcBefore);
  });

  it('a phone that holds the original scrubs it when the erase arrives', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await addPatient(pc, 'pat-1', NAME);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    expect(await opsText(phone)).toContain('Nakato');
    await erase(pc, 'pat-1');
    await pc.engine.syncOnce();
    expect((await phone.engine.syncOnce()).blocked).toBeNull();
    expect(await opsText(phone)).not.toContain('Nakato');
    expect(await verifyLedgerIntegrity(phone.db)).toMatchObject({ valid: true });
  });

  it('a scrubbed op with no erase at all is refused as tampering once everything is pulled', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await addPatient(pc, 'pat-1', NAME);
    await seedShop(pc);
    await pc.engine.syncOnce();
    // Someone empties the patient's record on the relay without an erase.
    const first = relay.log.find((o) => o.type === 'patient.upserted') as ChainedSyncOp;
    const p = first.payload as { createdAt?: string };
    first.payload = scrubbedUpsertPayload('pat-1', p.createdAt);
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toMatchObject({ reason: 'chain', opId: first.id, deviceId: 'dev-pc' });
    // Stored as a placeholder (it holds no data) while waiting; the block stays every round.
    expect((await phone.engine.syncOnce()).blocked).toMatchObject({ reason: 'chain' });
  });

  it('an erase that arrives in a later round clears a scrub that waited for it', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await addPatient(pc, 'pat-1', NAME);
    await erase(pc, 'pat-1');
    await seedShop(pc);
    await pc.engine.syncOnce();
    // The relay hands out the PC's chain only up to before the erase (as a relay mid-compaction).
    const at = relay.log.findIndex((o) => o.type === 'patient.erased');
    const tail = relay.log.splice(at);
    expect((await phone.engine.syncOnce()).blocked).toMatchObject({ reason: 'chain' });
    expect(await phone.bus.pendingScrubs()).toHaveLength(2); // both upserts of the patient
    // A device stopped mid-download is not reported as tampered, nor as valid: it is waiting.
    const waiting = await verifyLedgerIntegrity(phone.db, { localDeviceId: 'dev-phone' });
    expect(waiting).toMatchObject({ valid: false, hashChainErrors: [] });
    expect(waiting.pendingScrubs.map((p) => p.deviceId)).toEqual(['dev-pc', 'dev-pc']);
    relay.log.push(...tail);
    expect((await phone.engine.syncOnce()).blocked).toBeNull();
    expect(await phone.bus.pendingScrubs()).toEqual([]);
    expect(await verifyLedgerIntegrity(phone.db)).toMatchObject({ valid: true });
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
  });

  it('a forged erase cannot empty another patient: it vouches only for its own patient', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await addPatient(pc, 'pat-1', NAME);
    await addPatient(pc, 'pat-2', 'Sim Patient Okello');
    await erase(pc, 'pat-1');
    await pc.engine.syncOnce();
    // Forge: the erase of pat-1 also names pat-2's record, which is emptied; the erase and every
    // later op are re-hashed so each op's own hash and every link are consistent.
    const log = relay.log;
    const victim = log.find(
      (o) =>
        o.type === 'patient.upserted' &&
        (o.payload as { patientId: string; createdAt?: string }).patientId === 'pat-2' &&
        (o.payload as { createdAt?: string }).createdAt,
    ) as ChainedSyncOp;
    const createdAt = (victim.payload as { createdAt?: string }).createdAt;
    victim.payload = scrubbedUpsertPayload('pat-2', createdAt);
    const at = log.findIndex((o) => o.type === 'patient.erased');
    const forged = log[at] as ChainedSyncOp;
    const fp = forged.payload as { scrubbedOps: Record<string, string> };
    fp.scrubbedOps[victim.id] = await patientScrubDigest('pat-2', createdAt);
    for (let i = at; i < log.length; i += 1) {
      const op = log[i] as ChainedSyncOp;
      if (i > at) op.prevHash = (log[i - 1] as ChainedSyncOp).hash;
      op.hash = await computeOpHash(op);
    }
    expect(canonicalJson(victim.payload)).not.toContain('Okello');
    const rep = await phone.engine.syncOnce();
    expect(rep.blocked).toMatchObject({ reason: 'chain', opId: victim.id });
  });

  it('a forged erase cannot empty a record a device already holds', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay);
    await addPatient(pc, 'pat-1', NAME);
    await addPatient(pc, 'pat-2', 'Sim Patient Okello');
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await erase(pc, 'pat-1');
    await pc.engine.syncOnce();
    const log = relay.log;
    const victim = log.find(
      (o) =>
        o.type === 'patient.upserted' && (o.payload as { patientId: string }).patientId === 'pat-2',
    ) as ChainedSyncOp;
    const at = log.findIndex((o) => o.type === 'patient.erased');
    const forged = log[at] as ChainedSyncOp;
    (forged.payload as { scrubbedOps: Record<string, string> }).scrubbedOps[victim.id] =
      await patientScrubDigest('pat-2', (victim.payload as { createdAt?: string }).createdAt);
    forged.hash = await computeOpHash(forged);
    await phone.engine.syncOnce();
    const kept = await phone.db
      .selectFrom('patients')
      .select('name')
      .where('id', '=', 'pat-2')
      .executeTakeFirstOrThrow();
    expect(kept.name).toBe('Sim Patient Okello');
    expect(
      (
        await phone.db
          .selectFrom('ops')
          .select('payload')
          .where('id', '=', victim.id)
          .executeTakeFirstOrThrow()
      ).payload,
    ).toContain('Okello');
  });

  it('an edit made offline while the patient was erased elsewhere is erased too, before it is sent', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 100);
    await addPatient(pc, 'pat-1', NAME);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    // Offline: the phone adds an address while the PC erases the patient.
    await run(phone, {
      type: 'patient.upserted',
      payload: { patientId: 'pat-1', fields: { address: 'Sim Secret Lane 9' } },
    });
    await erase(pc, 'pat-1');
    for (const d of [pc, phone, pc, phone]) {
      expect((await d.engine.syncOnce()).blocked).toBeNull();
    }
    for (const d of [pc, phone]) {
      expect(await opsText(d)).not.toContain('Secret Lane');
      expect(await verifyLedgerIntegrity(d.db, { localDeviceId: d.id })).toMatchObject({
        valid: true,
        pendingScrubs: [],
      });
      const row = await d.db
        .selectFrom('patients')
        .select(['name', 'address'])
        .where('id', '=', 'pat-1')
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ name: 'Erased patient', address: null });
      expect(await d.db.selectFrom('pending_erasures').selectAll().execute()).toEqual([]);
    }
    // The phone erased its own edit before sending it: the relay never held the address.
    expect(JSON.stringify(relay.log)).not.toContain('Secret Lane');
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
  });

  it('a push refused as erased_op (an erase reached the relay mid-round) pulls it and sends the scrubbed op', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 100);
    await addPatient(pc, 'pat-1', NAME);
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await run(phone, {
      type: 'patient.upserted',
      payload: { patientId: 'pat-1', fields: { address: 'Sim Secret Lane 9' } },
    });
    await erase(pc, 'pat-1');
    expect((await pc.engine.syncOnce()).blocked).toBeNull();
    // The phone's first pull of the round misses the erase (it reached the relay just after);
    // the relay then refuses the original as `erased_op`, as the cloud relay does (ADR-026).
    const view = relay.view('dev-phone');
    let pulls = 0;
    let refusals = 0;
    const racing: typeof view = {
      kind: view.kind,
      relayId: view.relayId,
      pull: async (cursor, limit, options) => {
        pulls += 1;
        const page = await view.pull(cursor, limit, options);
        // The first pull of the round sees nothing new (the erase reached the relay just after).
        if (pulls > 1 || cursor === null) return page;
        return { ops: [], cursor, more: false };
      },
      push: async (deviceId, ops) => {
        if (JSON.stringify(ops).includes('Secret Lane')) {
          refusals += 1;
          throw Object.assign(new Error('erased'), { code: 'erased_op' });
        }
        return view.push(deviceId, ops);
      },
    };
    const engine = new SyncEngine(phone.db, phone.bus, 'dev-phone', racing, {
      pageSize: 7,
      pushBatch: 5,
      now: () => phone.clockMs,
    });
    expect((await engine.syncOnce()).blocked).toBeNull();
    expect(refusals).toBe(1);
    expect(pulls).toBeGreaterThan(1);
    expect(JSON.stringify(relay.log)).not.toContain('Secret Lane');
    expect(await opsText(phone)).not.toContain('Secret Lane');
    expect((await pc.engine.syncOnce()).blocked).toBeNull();
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
  });

  it('a push refused as erased_op twice in one round stops the round with a block', async () => {
    const relay = new MemoryRelay();
    const phone = await device('dev-phone', relay);
    await addPatient(phone, 'pat-1', NAME);
    const view = relay.view('dev-phone');
    let refusals = 0;
    const engine = new SyncEngine(
      phone.db,
      phone.bus,
      'dev-phone',
      {
        kind: view.kind,
        relayId: view.relayId,
        pull: (c, l, o) => view.pull(c, l, o),
        push: () => {
          refusals += 1;
          return Promise.reject(Object.assign(new Error('erased'), { code: 'erased_op' }));
        },
      },
      { pageSize: 7, pushBatch: 5, now: () => phone.clockMs },
    );
    const rep = await engine.syncOnce();
    expect(refusals).toBe(2);
    expect(rep.blocked).toMatchObject({ reason: 'invalid', deviceId: 'dev-phone' });
    expect(rep.blocked?.message).toMatch(/erased elsewhere/);
  });

  it('a contact made on another device after the erase is not linked to the erased record', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 100);
    await addPatient(pc, 'pat-1', NAME);
    await run(pc, {
      type: 'patient.consent_recorded',
      payload: {
        patientId: 'pat-1',
        kind: 'contact',
        granted: true,
        how: 'verbal',
        recordedAt: new Date(pc.clockMs).toISOString(),
      },
    });
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await erase(pc, 'pat-1');
    phone.clockMs = pc.clockMs + 60_000; // sorts after the erase
    await run(phone, {
      type: 'patient.contacted',
      payload: {
        patientId: 'pat-1',
        channel: 'sms',
        templateId: 'general',
        at: new Date(phone.clockMs).toISOString(),
      },
    });
    for (const d of [pc, phone, pc]) await d.engine.syncOnce();
    await pc.bus.replayIfDue();
    await phone.bus.replayIfDue();
    for (const d of [pc, phone]) {
      expect(await d.db.selectFrom('patient_contacts').selectAll().execute()).toEqual([]);
      const row = await d.db
        .selectFrom('patients')
        .select('last_contacted_at')
        .where('id', '=', 'pat-1')
        .executeTakeFirstOrThrow();
      expect(row.last_contacted_at).toBeNull();
    }
  });

  it('withdrawing consent clears health data on every device, whatever order edits arrive in', async () => {
    const relay = new MemoryRelay();
    const pc = await device('dev-pc', relay);
    const phone = await device('dev-phone', relay, T0 + 100);
    await addPatient(pc, 'pat-1', NAME);
    await run(pc, {
      type: 'patient.consent_recorded',
      payload: {
        patientId: 'pat-1',
        kind: 'records',
        granted: true,
        how: 'verbal',
        recordedAt: new Date(pc.clockMs).toISOString(),
      },
    });
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    // Offline: the phone notes an allergy, then (later) the PC records the withdrawal.
    await run(phone, {
      type: 'patient.upserted',
      payload: { patientId: 'pat-1', fields: { allergiesText: 'Sim penicillin' } },
    });
    pc.clockMs = phone.clockMs + 60_000;
    await run(pc, {
      type: 'patient.consent_recorded',
      payload: {
        patientId: 'pat-1',
        kind: 'records',
        granted: false,
        how: 'verbal',
        recordedAt: new Date(pc.clockMs).toISOString(),
      },
    });
    await pc.engine.syncOnce();
    await phone.engine.syncOnce();
    await pc.engine.syncOnce();
    await pc.bus.replayIfDue();
    await phone.bus.replayIfDue();
    for (const d of [pc, phone]) {
      const row = await d.db
        .selectFrom('patients')
        .select('allergies_text')
        .where('id', '=', 'pat-1')
        .executeTakeFirstOrThrow();
      expect(row.allergies_text).toBeNull();
    }
    expect(await snapshot(phone.db)).toEqual(await snapshot(pc.db));
  });
});

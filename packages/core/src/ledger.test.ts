import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { describe, expect, it } from 'vitest';
import { CommandBus, type CommandContext } from './command-bus.js';
import { SafetyBlockError } from './fefo.js';
import type { Op } from './ops.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';

async function createTestLedger() {
  const executor = new NodeSqliteExecutor(':memory:');
  const db = createDawaDb<LedgerDatabase>(executor);
  await runLedgerMigrations(db);
  return { db, executor };
}

async function snapshotProjections(db: import('kysely').Kysely<LedgerDatabase>) {
  return {
    products: await db.selectFrom('products').selectAll().orderBy('id', 'asc').execute(),
    batches: await db.selectFrom('batches').selectAll().orderBy('id', 'asc').execute(),
    stockLevels: await db
      .selectFrom('stock_levels')
      .selectAll()
      .orderBy('batch_id', 'asc')
      .execute(),
    stockMovements: await db
      .selectFrom('stock_movements')
      .selectAll()
      .orderBy('id', 'asc')
      .execute(),
    unallocated: await db
      .selectFrom('unallocated_stock_movements')
      .selectAll()
      .orderBy('id', 'asc')
      .execute(),
    sales: await db.selectFrom('sales').selectAll().orderBy('id', 'asc').execute(),
    saleLines: await db.selectFrom('sale_lines').selectAll().orderBy('id', 'asc').execute(),
    payments: await db.selectFrom('payments').selectAll().orderBy('id', 'asc').execute(),
  };
}

describe('@dawa/core CommandBus, projections, rebuild, integrity & op-merge determinism', () => {
  const baseCtx = (deviceId: string, nowMs: number): CommandContext => ({
    tenantId: 'ten-pilot',
    branchId: 'br-main',
    deviceId,
    actorUserId: 'usr-cashier',
    asOfDateIso: '2026-11-27',
    nowMs,
  });

  it('enforces built-in safety blocks, rebuilds identical projections, and detects tampering', async () => {
    const { db } = await createTestLedger();
    try {
      const bus = new CommandBus(db, 'dev-t1');

      await bus.dispatch(
        {
          type: 'product.upserted',
          payload: {
            productId: 'prod-pcm',
            fields: {
              brandName: 'Panadol',
              strengthValue: '500',
              strengthUnit: 'mg',
              dosageForm: 'tablet',
              regClass: 'OTC',
            },
          },
        },
        baseCtx('dev-t1', 1_764_268_800_000),
      );

      // Receive valid batch + expired batch
      await bus.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-good',
            productId: 'prod-pcm',
            batchNo: 'PCM-GOOD',
            expiryDate: '2028-06-30',
            costPerBaseUnit: 50,
            receivedAt: '2026-11-27T08:00:00Z',
            qtyBase: 100,
            movementId: 'mov-rcv-1',
          },
        },
        baseCtx('dev-t1', 1_764_268_801_000),
      );

      await bus.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-exp',
            productId: 'prod-pcm',
            batchNo: 'PCM-EXP',
            expiryDate: '2026-10-31',
            costPerBaseUnit: 50,
            receivedAt: '2026-11-27T08:01:00Z',
            qtyBase: 50,
            movementId: 'mov-rcv-2',
          },
        },
        baseCtx('dev-t1', 1_764_268_802_000),
      );

      // Built-in safety block: selling expired batch must fail and leave ledger untouched
      await expect(
        bus.dispatch(
          {
            type: 'sale.completed',
            payload: {
              saleId: 'sale-blocked',
              number: 'RCP-T1-000001',
              channel: 'retail',
              cashierId: 'usr-cashier',
              subtotalUgx: 3000,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 3000,
              roundingUgx: 0,
              createdAt: '2026-11-27T09:00:00Z',
              lines: [
                {
                  lineId: 'sl-blocked',
                  productId: 'prod-pcm',
                  batchId: 'batch-exp',
                  movementId: 'mov-blocked',
                  unitLevel: 'strip',
                  qty: 1,
                  qtyBase: 10,
                  unitPriceUgx: 3000,
                  discountUgx: 0,
                  costBaseUgx: 50,
                },
              ],
              payments: [{ paymentId: 'pay-blocked', method: 'cash', amountUgx: 3000 }],
            },
          },
          baseCtx('dev-t1', 1_764_268_803_000),
        ),
      ).rejects.toThrow(SafetyBlockError);

      // Valid sale succeeds and decrements stock via movement
      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-1',
            number: 'RCP-T1-000001',
            channel: 'retail',
            cashierId: 'usr-cashier',
            subtotalUgx: 3000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 3000,
            roundingUgx: 0,
            createdAt: '2026-11-27T09:05:00Z',
            lines: [
              {
                lineId: 'sl-1',
                productId: 'prod-pcm',
                batchId: 'batch-good',
                movementId: 'mov-sale-1',
                unitLevel: 'strip',
                qty: 1,
                qtyBase: 10,
                unitPriceUgx: 3000,
                discountUgx: 0,
                costBaseUgx: 50,
              },
            ],
            payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 3000 }],
          },
        },
        baseCtx('dev-t1', 1_764_268_804_000),
      );

      // Quarantine batch-good, then verify selling it is blocked
      await bus.dispatch(
        {
          type: 'batch.status_changed',
          payload: { batchId: 'batch-good', status: 'quarantined', reason: 'damaged seal' },
        },
        baseCtx('dev-t1', 1_764_268_805_000),
      );

      await expect(
        bus.dispatch(
          {
            type: 'sale.completed',
            payload: {
              saleId: 'sale-qua-blocked',
              number: 'RCP-T1-000002',
              channel: 'retail',
              cashierId: 'usr-cashier',
              subtotalUgx: 3000,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 3000,
              roundingUgx: 0,
              createdAt: '2026-11-27T09:10:00Z',
              lines: [
                {
                  lineId: 'sl-qua',
                  productId: 'prod-pcm',
                  batchId: 'batch-good',
                  movementId: 'mov-qua',
                  unitLevel: 'strip',
                  qty: 1,
                  qtyBase: 10,
                  unitPriceUgx: 3000,
                  discountUgx: 0,
                  costBaseUgx: 50,
                },
              ],
              payments: [{ paymentId: 'pay-qua', method: 'cash', amountUgx: 3000 }],
            },
          },
          baseCtx('dev-t1', 1_764_268_806_000),
        ),
      ).rejects.toThrow(SafetyBlockError);

      // Integrity passes
      const cleanIntegrity = await verifyLedgerIntegrity(db);
      expect(cleanIntegrity.valid).toBe(true);
      expect(cleanIntegrity.checkedOps).toBe(5);

      // Rebuild projections produces identical state
      const before = await snapshotProjections(db);
      expect(before.stockLevels.find((s) => s.batch_id === 'batch-good')?.qty_base).toBe(90);

      const rebuilt = await rebuildProjections(db);
      expect(rebuilt.replayedOps).toBe(5);
      const after = await snapshotProjections(db);
      expect(after).toEqual(before);

      // Direct tampering with stock_levels is caught by verifyLedgerIntegrity
      await db
        .updateTable('stock_levels')
        .set({ qty_base: 999 })
        .where('batch_id', '=', 'batch-good')
        .execute();
      const tamperedStock = await verifyLedgerIntegrity(db);
      expect(tamperedStock.valid).toBe(false);
      expect(tamperedStock.stockMismatches).toHaveLength(1);

      // Direct tampering with ops payload is caught by hash-chain verification
      await db
        .updateTable('ops')
        .set({ payload: '{"tampered":true}' })
        .where('type', '=', 'sale.completed')
        .execute();
      const tamperedOp = await verifyLedgerIntegrity(db);
      expect(tamperedOp.valid).toBe(false);
      expect(tamperedOp.hashChainErrors.some((e) => e.reason === 'hash_mismatch')).toBe(true);
    } finally {
      await db.destroy();
    }
  });

  it('reconciles unallocated negative-stock sales on the next GRN receipt (Q06)', async () => {
    const { db } = await createTestLedger();
    try {
      const bus = new CommandBus(db, 'dev-t1');

      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-neg',
            number: 'RCP-T1-000010',
            channel: 'retail',
            cashierId: 'usr-cashier',
            subtotalUgx: 5000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 5000,
            roundingUgx: 0,
            createdAt: '2026-11-27T10:00:00Z',
            lines: [
              {
                lineId: 'sl-neg',
                productId: 'prod-amox',
                batchId: null, // sold before GRN was posted
                movementId: 'mov-unalloc-1',
                unitLevel: 'strip',
                qty: 1,
                qtyBase: 10,
                unitPriceUgx: 5000,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: 'pay-neg', method: 'cash', amountUgx: 5000 }],
          },
        },
        baseCtx('dev-t1', 1_764_269_000_000),
      );

      // Unresolved before GRN
      const unresolvedBefore = await db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('reconciled_batch_id', 'is', null)
        .execute();
      expect(unresolvedBefore).toHaveLength(1);
      expect(unresolvedBefore[0]?.qty_base).toBe(-10);

      // Receive 100 base units -> reconciles -10 onto batch-new leaving net 90
      await bus.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-new',
            productId: 'prod-amox',
            batchNo: 'AMX-2026',
            expiryDate: '2028-12-31',
            costPerBaseUnit: 200,
            receivedAt: '2026-11-27T11:00:00Z',
            qtyBase: 100,
            movementId: 'mov-grn-1',
          },
        },
        baseCtx('dev-t1', 1_764_269_100_000),
      );

      const level = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-new')
        .executeTakeFirst();
      expect(level?.qty_base).toBe(90);

      const unresolvedAfter = await db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('reconciled_batch_id', 'is', null)
        .execute();
      expect(unresolvedAfter).toHaveLength(0);
    } finally {
      await db.destroy();
    }
  });

  it('op-merge determinism: ops from two simulated devices applied in different orders yield identical projections', async () => {
    // Device 1 and Device 2 generate concurrent offline ops on isolated DBs
    const d1 = await createTestLedger();
    const d2 = await createTestLedger();
    const mergedOrderA = await createTestLedger();
    const mergedOrderB = await createTestLedger();
    const mergedInterleaved = await createTestLedger();

    try {
      const bus1 = new CommandBus(d1.db, 'dev-till-1');
      const bus2 = new CommandBus(d2.db, 'dev-till-2');

      // Shared initial seed op (created on dev-till-1)
      const seedProd = await bus1.dispatch(
        {
          type: 'product.upserted',
          payload: {
            productId: 'prod-amox',
            fields: {
              brandName: 'Amoxyl',
              strengthValue: '500',
              strengthUnit: 'mg',
              regClass: 'B',
            },
          },
        },
        baseCtx('dev-till-1', 1_764_270_000_000),
      );
      const seedBatch = await bus1.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-shared',
            productId: 'prod-amox',
            batchNo: 'AMX-01',
            expiryDate: '2028-08-31',
            costPerBaseUnit: 185,
            receivedAt: '2026-11-27T07:00:00Z',
            qtyBase: 30,
            movementId: 'mov-seed-batch',
          },
        },
        baseCtx('dev-till-1', 1_764_270_001_000),
      );

      // Sync seed ops to Device 2 before going offline
      await bus2.ingestRemoteOps([seedProd, seedBatch], 1_764_270_002_000);

      // --- OFFLINE DIVERGENCE ---
      // Device 1 updates dosageForm and sells 20 units
      const d1ProdEdit = await bus1.dispatch(
        {
          type: 'product.upserted',
          payload: {
            productId: 'prod-amox',
            fields: { dosageForm: 'capsule', brandName: 'Amoxyl 500 (D1)' },
          },
        },
        baseCtx('dev-till-1', 1_764_270_010_000),
      );
      const d1Sale = await bus1.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-d1',
            number: 'RCP-T1-000001',
            channel: 'retail',
            cashierId: 'usr-1',
            subtotalUgx: 10000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 10000,
            roundingUgx: 0,
            createdAt: '2026-11-27T09:00:00Z',
            lines: [
              {
                lineId: 'sl-d1',
                productId: 'prod-amox',
                batchId: 'batch-shared',
                movementId: 'mov-sale-d1',
                unitLevel: 'strip',
                qty: 2,
                qtyBase: 20,
                unitPriceUgx: 5000,
                discountUgx: 0,
                costBaseUgx: 185,
              },
            ],
            payments: [{ paymentId: 'pay-d1', method: 'cash', amountUgx: 10000 }],
          },
        },
        baseCtx('dev-till-1', 1_764_270_011_000),
      );

      // Device 2 concurrently updates brandName (later HLC -> wins brandName, keeps D1's dosageForm!)
      // and sells 25 units (concurrent offline sales drive stock to 30 - 20 - 25 = -15!)
      const d2ProdEdit = await bus2.dispatch(
        {
          type: 'product.upserted',
          payload: {
            productId: 'prod-amox',
            fields: { brandName: 'Amoxyl 500 (D2)', vatCode: 'EXEMPT' },
          },
        },
        baseCtx('dev-till-2', 1_764_270_020_000),
      );
      const d2Sale = await bus2.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-d2',
            number: 'RCP-T2-000001',
            channel: 'retail',
            cashierId: 'usr-2',
            subtotalUgx: 12500,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 12500,
            roundingUgx: 0,
            createdAt: '2026-11-27T09:01:00Z',
            lines: [
              {
                lineId: 'sl-d2',
                productId: 'prod-amox',
                batchId: 'batch-shared',
                movementId: 'mov-sale-d2',
                unitLevel: 'tablet',
                qty: 25,
                qtyBase: 25,
                unitPriceUgx: 500,
                discountUgx: 0,
                costBaseUgx: 185,
              },
            ],
            payments: [{ paymentId: 'pay-d2', method: 'cash', amountUgx: 12500 }],
          },
        },
        baseCtx('dev-till-2', 1_764_270_021_000),
      );

      const dev1Ops: Op[] = [seedProd, seedBatch, d1ProdEdit, d1Sale];
      const dev2Ops: Op[] = [d2ProdEdit, d2Sale];

      // Order A: all Device 1 ops, then all Device 2 ops
      const busA = new CommandBus(mergedOrderA.db, 'dev-hub-a');
      await busA.ingestRemoteOps([...dev1Ops, ...dev2Ops]);

      // Order B: Device 2 ops FIRST, then Device 1 ops (completely reversed across devices!)
      const busB = new CommandBus(mergedOrderB.db, 'dev-hub-b');
      await busB.ingestRemoteOps([...dev2Ops, ...dev1Ops]);

      // Order C: interleaved
      const busC = new CommandBus(mergedInterleaved.db, 'dev-hub-c');
      await busC.ingestRemoteOps([seedProd, d2ProdEdit, seedBatch, d2Sale, d1ProdEdit, d1Sale]);

      const snapA = await snapshotProjections(mergedOrderA.db);
      const snapB = await snapshotProjections(mergedOrderB.db);
      const snapC = await snapshotProjections(mergedInterleaved.db);

      expect(snapB).toEqual(snapA);
      expect(snapC).toEqual(snapA);

      // Verify per-field LWW merge result: D2 won brandName & vatCode, D1 preserved dosageForm
      expect(snapA.products[0]).toMatchObject({
        id: 'prod-amox',
        brand_name: 'Amoxyl 500 (D2)',
        dosage_form: 'capsule',
        vat_code: 'EXEMPT',
      });
      // Verify commutative stock movement sum: 30 - 20 - 25 = -15
      expect(snapA.stockLevels[0]?.qty_base).toBe(-15);

      // Verify integrity & rebuild parity on all three merged DBs
      expect((await verifyLedgerIntegrity(mergedOrderA.db)).valid).toBe(true);
      expect((await verifyLedgerIntegrity(mergedOrderB.db)).valid).toBe(true);
      expect((await verifyLedgerIntegrity(mergedInterleaved.db)).valid).toBe(true);

      await rebuildProjections(mergedOrderB.db);
      expect(await snapshotProjections(mergedOrderB.db)).toEqual(snapA);
    } finally {
      await Promise.all([
        d1.db.destroy(),
        d2.db.destroy(),
        mergedOrderA.db.destroy(),
        mergedOrderB.db.destroy(),
        mergedInterleaved.db.destroy(),
      ]);
    }
  });
});

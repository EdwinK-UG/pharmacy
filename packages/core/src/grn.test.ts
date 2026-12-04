import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { describe, expect, it } from 'vitest';
import { quickAddProduct } from './catalogue-seeds.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import { nextDocumentNumber } from './pos-rules.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import { grnRecordCsv, loadGrnRecord, type GrnRecordLine } from './grn-record.js';
import { supplierPriceHistory } from './reports/suppliers.js';

describe('@dawa/core M06 GRN Receiving, Duplicate/Expiry Guards, FEFO Negative Reconciliation & Aliases', () => {
  it('posts GRNs, reconciles negative-stock sales to earliest-expiring batch (FEFO), blocks duplicates & expired stock, learns aliases/templates, and rebuilds identically', async () => {
    const executor = new NodeSqliteExecutor(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-rcv-1', 'unenforced');
      const ctx: CommandContext = {
        tenantId: 'ten-pilot',
        branchId: 'br-main',
        deviceId: 'dev-rcv-1',
        actorUserId: 'usr-clerk',
        nowMs: 1_764_268_800_000,
        asOfDateIso: '2026-11-27',
      };

      await quickAddProduct(
        bus,
        {
          productId: 'prod-amox',
          brandName: 'Amoxyl 500mg',
          regClass: 'ClassB',
          units: [
            { level: 'strip', name: 'Strip', baseQty: 10, sellPriceUgx: 3500, splittable: true },
            {
              level: 'box',
              name: 'Box (10x10)',
              baseQty: 100,
              sellPriceUgx: 30000,
              splittable: true,
            },
          ],
        },
        ctx,
      );

      await bus.dispatch(
        {
          type: 'supplier.upserted',
          payload: {
            supplierId: 'sup-kpd',
            fields: { name: 'Kampala Pharma Distributors', tin: null },
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 10 },
      );

      // A sale needs an open shift on this till (final review A)
      await bus.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'shift-t',
            userId: 'usr-clerk',
            openingFloatUgx: 0,
            openedAt: '2026-11-27T07:00:00Z',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 15 },
      );

      // Simulate an earlier negative-stock retail sale of 20 capsules (unallocated)
      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-neg-1',
            number: 'RCP-RCV1-000001',
            channel: 'retail',
            shiftId: 'shift-t',
            cashierId: 'usr-cashier',
            subtotalUgx: 7000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 7000,
            roundingUgx: 0,
            createdAt: '2026-11-27T08:00:00Z',
            lines: [
              {
                lineId: 'sl-neg-1',
                movementId: 'mov-neg-1',
                productId: 'prod-amox',
                batchId: null,
                unitLevel: 'strip',
                qty: 2,
                qtyBase: 20,
                unitPriceUgx: 3500,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: 'pay-neg-1', method: 'cash', amountUgx: 7000 }],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 20 },
      );

      const grnNo1 = await nextDocumentNumber(db, 'GRN', 'dev-rcv-1');
      expect(grnNo1).toBe('GRN-RCV1-000001');

      // Posting a GRN with an expired batch MUST be blocked (built-in patient-safety block)
      await expect(
        bus.dispatch(
          {
            type: 'grn.posted',
            payload: {
              grnId: 'grn-exp',
              grnNo: grnNo1,
              supplierId: 'sup-kpd',
              invoiceNo: 'INV-EXP',
              invoiceDate: '2026-11-27',
              subtotalUgx: 18500,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 18500,
              payableId: 'ap-exp',
              verifiedBy: 'usr-clerk',
              postedAt: '2026-11-27T09:00:00Z',
              lines: [
                {
                  lineId: 'gl-exp',
                  movementId: 'mov-exp',
                  batchId: 'batch-exp',
                  productId: 'prod-amox',
                  description: 'Amoxyl 500mg',
                  invoicedQty: 1,
                  receivedQty: 1,
                  freeQty: 0,
                  unitLevel: 'box',
                  unitBaseQty: 100,
                  qtyBaseReceived: 100,
                  unitCostUgx: 18500,
                  costPerBaseUnitUgx: 185,
                  lineTotalUgx: 18500,
                  batchNo: 'EXP01',
                  expiryDate: '2026-10-31',
                  verified: true,
                },
              ],
            },
          },
          { ...ctx, nowMs: (ctx.nowMs ?? 0) + 30 },
        ),
      ).rejects.toThrow(/Blocked receiving expired batch/);

      // Post valid GRN with TWO batches of Amoxyl (later expiry listed first to prove FEFO sort)
      await bus.dispatch(
        {
          type: 'grn.posted',
          payload: {
            grnId: 'grn-1',
            grnNo: grnNo1,
            supplierId: 'sup-kpd',
            invoiceNo: 'INV-2026-0418',
            invoiceDate: '2026-11-27',
            subtotalUgx: 37000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 37000,
            payableId: 'ap-1',
            verifiedBy: 'usr-clerk',
            postedAt: '2026-11-27T09:10:00Z',
            lines: [
              {
                lineId: 'gl-late',
                movementId: 'mov-late',
                batchId: 'batch-late',
                productId: 'prod-amox',
                description: 'AMOXICILLIN 500MG CAPS',
                packText: '10x10',
                invoicedQty: 1,
                receivedQty: 1,
                freeQty: 0,
                unitLevel: 'box',
                unitBaseQty: 100,
                qtyBaseReceived: 100,
                unitCostUgx: 18500,
                costPerBaseUnitUgx: 185,
                lineTotalUgx: 18500,
                batchNo: 'LATE29',
                expiryDate: '2029-06-30',
                verified: true,
              },
              {
                lineId: 'gl-early',
                movementId: 'mov-early',
                batchId: 'batch-early',
                productId: 'prod-amox',
                description: 'AMOXICILLIN 500MG CAPS',
                packText: '10x10',
                invoicedQty: 1,
                receivedQty: 1,
                freeQty: 0,
                unitLevel: 'box',
                unitBaseQty: 100,
                qtyBaseReceived: 100,
                unitCostUgx: 18500,
                costPerBaseUnitUgx: 185,
                lineTotalUgx: 18500,
                batchNo: 'EARLY28',
                expiryDate: '2028-01-31',
                verified: true,
                newSellPriceUgx: 24000, // markup price update
              },
            ],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 40 },
      );

      // Duplicate supplier invoice MUST be rejected
      const grnNo2 = await nextDocumentNumber(db, 'GRN', 'dev-rcv-1');
      expect(grnNo2).toBe('GRN-RCV1-000002');
      await expect(
        bus.dispatch(
          {
            type: 'grn.posted',
            payload: {
              grnId: 'grn-dup',
              grnNo: grnNo2,
              supplierId: 'sup-kpd',
              invoiceNo: 'inv-2026-0418', // case-insensitive duplicate
              invoiceDate: '2026-11-27',
              subtotalUgx: 18500,
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: 18500,
              payableId: 'ap-dup',
              verifiedBy: 'usr-clerk',
              postedAt: '2026-11-27T09:15:00Z',
              lines: [
                {
                  lineId: 'gl-dup',
                  movementId: 'mov-dup',
                  batchId: 'batch-dup',
                  productId: 'prod-amox',
                  description: 'AMOXICILLIN 500MG CAPS',
                  invoicedQty: 1,
                  receivedQty: 1,
                  freeQty: 0,
                  unitLevel: 'box',
                  unitBaseQty: 100,
                  qtyBaseReceived: 100,
                  unitCostUgx: 18500,
                  costPerBaseUnitUgx: 185,
                  lineTotalUgx: 18500,
                  batchNo: 'DUP01',
                  expiryDate: '2028-12-31',
                  verified: true,
                },
              ],
            },
          },
          { ...ctx, nowMs: (ctx.nowMs ?? 0) + 50 },
        ),
      ).rejects.toThrow(/Duplicate supplier invoice/);

      // Earlier-expiring batch MUST absorb the -20 negative-stock movement (100 - 20 = 80)
      const earlyLevel = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-early')
        .executeTakeFirstOrThrow();
      const lateLevel = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-late')
        .executeTakeFirstOrThrow();
      expect(earlyLevel.qty_base).toBe(80);
      expect(lateLevel.qty_base).toBe(100);

      // Selling price updated on box level
      const boxUnit = await db
        .selectFrom('product_units')
        .select('sell_price')
        .where('product_id', '=', 'prod-amox')
        .where('level', '=', 'box')
        .executeTakeFirstOrThrow();
      expect(boxUnit.sell_price).toBe(24000);

      // Supplier payable created
      const payable = await db
        .selectFrom('supplier_payables')
        .selectAll()
        .where('grn_id', '=', 'grn-1')
        .executeTakeFirstOrThrow();
      expect(payable.amount_ugx).toBe(37000);
      expect(payable.status).toBe('open');

      // Learn supplier alias & import template
      await bus.dispatch(
        {
          type: 'supplier.alias_learned',
          payload: {
            aliasId: 'alias-1',
            supplierId: 'sup-kpd',
            supplierCode: 'KPD-001',
            normalizedDescription: 'amoxicillin 500mg caps',
            productId: 'prod-amox',
            unitLevel: 'box',
            createdAt: '2026-11-27T09:11:00Z',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 60 },
      );

      await bus.dispatch(
        {
          type: 'supplier.template_saved',
          payload: {
            templateId: 'tpl-kpd-csv',
            supplierId: 'sup-kpd',
            name: 'KPD CSV Layout',
            sourceKind: 'csv',
            columnMapJson: JSON.stringify({ description: 1, invoicedQty: 5, unitCostUgx: 7 }),
            updatedAt: '2026-11-27T09:12:00Z',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 70 },
      );

      // Integrity check + rebuildProjections parity
      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
      await rebuildProjections(db);

      const rebuiltEarly = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-early')
        .executeTakeFirstOrThrow();
      expect(rebuiltEarly.qty_base).toBe(80);

      const rebuiltAlias = await db
        .selectFrom('supplier_aliases')
        .selectAll()
        .where('id', '=', 'alias-1')
        .executeTakeFirstOrThrow();
      expect(rebuiltAlias.product_id).toBe('prod-amox');

      const rebuiltTemplate = await db
        .selectFrom('supplier_import_templates')
        .selectAll()
        .where('id', '=', 'tpl-kpd-csv')
        .executeTakeFirstOrThrow();
      expect(rebuiltTemplate.source_kind).toBe('csv');
    } finally {
      await db.destroy();
    }
  });

  it('caps FEFO negative-stock reconciliation by received batch qty across multi-batch and partial GRNs', async () => {
    const executor = new NodeSqliteExecutor(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-rcv-2', 'unenforced');
      const ctx: CommandContext = {
        tenantId: 'ten-pilot',
        branchId: 'br-main',
        deviceId: 'dev-rcv-2',
        actorUserId: 'usr-clerk',
        nowMs: 1_764_268_800_000,
        asOfDateIso: '2026-11-27',
      };

      await quickAddProduct(
        bus,
        {
          productId: 'prod-spill',
          brandName: 'Panadol',
          regClass: 'OTC',
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
          ],
        },
        ctx,
      );
      await quickAddProduct(
        bus,
        {
          productId: 'prod-partial',
          brandName: 'Brufen',
          regClass: 'OTC',
          units: [
            { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
          ],
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 5 },
      );

      // A sale needs an open shift on this till (final review A)
      await bus.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'shift-t',
            userId: 'usr-clerk',
            openingFloatUgx: 0,
            openedAt: '2026-11-27T07:00:00Z',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 6 },
      );

      // Record -50 unallocated sale on BOTH prod-spill and prod-partial
      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-neg-both',
            number: 'RCP-RCV2-000001',
            channel: 'retail',
            shiftId: 'shift-t',
            cashierId: 'usr-cashier',
            subtotalUgx: 30000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 30000,
            roundingUgx: 0,
            createdAt: '2026-11-27T08:00:00Z',
            lines: [
              {
                lineId: 'sl-sp',
                movementId: 'mov-neg-sp',
                productId: 'prod-spill',
                batchId: null,
                unitLevel: 'tablet',
                qty: 50,
                qtyBase: 50,
                unitPriceUgx: 300,
                discountUgx: 0,
                costBaseUgx: 0,
              },
              {
                lineId: 'sl-pa',
                movementId: 'mov-neg-pa',
                productId: 'prod-partial',
                batchId: null,
                unitLevel: 'tablet',
                qty: 50,
                qtyBase: 50,
                unitPriceUgx: 300,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: 'pay-neg-both', method: 'cash', amountUgx: 30000 }],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 10 },
      );

      // GRN 1: prod-spill gets Batch A (20, exp 2027-06-30) + Batch B (100, exp 2028-06-30)
      //        prod-partial gets only Batch P1 (20, exp 2027-06-30)
      await bus.dispatch(
        {
          type: 'grn.posted',
          payload: {
            grnId: 'grn-cap-1',
            grnNo: 'GRN-RCV2-000001',
            supplierId: 'sup-kpd',
            invoiceNo: 'INV-CAP-1',
            invoiceDate: '2026-11-27',
            subtotalUgx: 20000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 20000,
            payableId: 'ap-cap-1',
            verifiedBy: 'usr-clerk',
            postedAt: '2026-11-27T09:00:00Z',
            lines: [
              {
                lineId: 'gl-b',
                movementId: 'mov-b',
                batchId: 'batch-b',
                productId: 'prod-spill',
                description: 'Panadol',
                invoicedQty: 100,
                receivedQty: 100,
                freeQty: 0,
                unitLevel: 'tablet',
                unitBaseQty: 1,
                qtyBaseReceived: 100,
                unitCostUgx: 100,
                costPerBaseUnitUgx: 100,
                lineTotalUgx: 10000,
                batchNo: 'B28',
                expiryDate: '2028-06-30',
                verified: true,
              },
              {
                lineId: 'gl-a',
                movementId: 'mov-a',
                batchId: 'batch-a',
                productId: 'prod-spill',
                description: 'Panadol',
                invoicedQty: 20,
                receivedQty: 20,
                freeQty: 0,
                unitLevel: 'tablet',
                unitBaseQty: 1,
                qtyBaseReceived: 20,
                unitCostUgx: 100,
                costPerBaseUnitUgx: 100,
                lineTotalUgx: 2000,
                batchNo: 'A27',
                expiryDate: '2027-06-30',
                verified: true,
              },
              {
                lineId: 'gl-p1',
                movementId: 'mov-p1',
                batchId: 'batch-p1',
                productId: 'prod-partial',
                description: 'Brufen',
                invoicedQty: 20,
                receivedQty: 20,
                freeQty: 0,
                unitLevel: 'tablet',
                unitBaseQty: 1,
                qtyBaseReceived: 20,
                unitCostUgx: 100,
                costPerBaseUnitUgx: 100,
                lineTotalUgx: 2000,
                batchNo: 'P27',
                expiryDate: '2027-06-30',
                verified: true,
              },
            ],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 20 },
      );

      // Multi-batch spill: Batch A exhausted to 0, Batch B absorbs remaining -30 -> 70
      const levelA = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-a')
        .executeTakeFirstOrThrow();
      const levelB = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-b')
        .executeTakeFirstOrThrow();
      expect(levelA.qty_base).toBe(0);
      expect(levelB.qty_base).toBe(70);

      // Partial coverage: Batch P1 exhausted to 0 (NOT -30!), and -30 stays unresolved
      const levelP1 = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-p1')
        .executeTakeFirstOrThrow();
      expect(levelP1.qty_base).toBe(0);

      const openNeg = await db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('product_id', '=', 'prod-partial')
        .where('reconciled_batch_id', 'is', null)
        .executeTakeFirstOrThrow();
      expect(openNeg.qty_base).toBe(-30);

      // GRN 2 arrives with Batch P2 (50) -> absorbs remaining -30 -> ends at 20, fully reconciled!
      await bus.dispatch(
        {
          type: 'grn.posted',
          payload: {
            grnId: 'grn-cap-2',
            grnNo: 'GRN-RCV2-000002',
            supplierId: 'sup-kpd',
            invoiceNo: 'INV-CAP-2',
            invoiceDate: '2026-11-27',
            subtotalUgx: 5000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 5000,
            payableId: 'ap-cap-2',
            verifiedBy: 'usr-clerk',
            postedAt: '2026-11-27T10:00:00Z',
            lines: [
              {
                lineId: 'gl-p2',
                movementId: 'mov-p2',
                batchId: 'batch-p2',
                productId: 'prod-partial',
                description: 'Brufen',
                invoicedQty: 50,
                receivedQty: 50,
                freeQty: 0,
                unitLevel: 'tablet',
                unitBaseQty: 1,
                qtyBaseReceived: 50,
                unitCostUgx: 100,
                costPerBaseUnitUgx: 100,
                lineTotalUgx: 5000,
                batchNo: 'P28',
                expiryDate: '2028-06-30',
                verified: true,
              },
            ],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 30 },
      );

      const levelP2 = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-p2')
        .executeTakeFirstOrThrow();
      expect(levelP2.qty_base).toBe(20);

      const remainingOpen = await db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('product_id', '=', 'prod-partial')
        .where('reconciled_batch_id', 'is', null)
        .execute();
      expect(remainingOpen).toHaveLength(0);

      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
      await rebuildProjections(db);
      const rebuiltB = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-b')
        .executeTakeFirstOrThrow();
      const rebuiltP2 = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-p2')
        .executeTakeFirstOrThrow();
      expect(rebuiltB.qty_base).toBe(70);
      expect(rebuiltP2.qty_base).toBe(20);
    } finally {
      await db.destroy();
    }
  });

  it('adds a receipt to the batch the product already has: one batch, summed stock, weighted cost, guarded, rebuilds identically (ADR-022)', async () => {
    const executor = new NodeSqliteExecutor(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-rcv-3', 'unenforced');
      const ctx: CommandContext = {
        tenantId: 'ten-pilot',
        branchId: 'br-main',
        deviceId: 'dev-rcv-3',
        actorUserId: 'usr-clerk',
        nowMs: 1_764_268_800_000,
        asOfDateIso: '2026-11-27',
      };
      const at = (n: number): CommandContext => ({ ...ctx, nowMs: (ctx.nowMs ?? 0) + n });
      for (const [id, name] of [
        ['prod-m1', 'Amoxyl'],
        ['prod-m2', 'Brufen'],
      ] as const) {
        await quickAddProduct(
          bus,
          {
            productId: id,
            brandName: name,
            regClass: 'OTC',
            units: [
              { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 300, splittable: true },
            ],
          },
          at(1),
        );
      }
      await bus.dispatch(
        {
          type: 'supplier.upserted',
          payload: { supplierId: 'sup-m', fields: { name: 'S1 Distributors', tin: null } },
        },
        at(2),
      );

      const line = (over: {
        id: string;
        batchId: string;
        productId?: string;
        batchNo: string;
        expiryDate: string;
        qty: number;
        cost: number;
        auto?: boolean;
      }) => ({
        lineId: `gl-${over.id}`,
        movementId: `mov-${over.id}`,
        batchId: over.batchId,
        productId: over.productId ?? 'prod-m1',
        description: 'Amoxyl',
        invoicedQty: over.qty,
        receivedQty: over.qty,
        freeQty: 0,
        unitLevel: 'tablet',
        unitBaseQty: 1,
        qtyBaseReceived: over.qty,
        unitCostUgx: over.cost,
        costPerBaseUnitUgx: over.cost,
        lineTotalUgx: over.qty * over.cost,
        batchNo: over.batchNo,
        expiryDate: over.expiryDate,
        ...(over.auto ? { batchAuto: true } : {}),
        verified: true,
      });
      const post = (no: number, lines: ReturnType<typeof line>[]) =>
        bus.dispatch(
          {
            type: 'grn.posted',
            payload: {
              grnId: `grn-m${String(no)}`,
              grnNo: `GRN-RCV3-00000${String(no)}`,
              supplierId: 'sup-m',
              invoiceNo: `INV-M${String(no)}`,
              invoiceDate: '2026-11-27',
              subtotalUgx: lines.reduce((t, l) => t + l.lineTotalUgx, 0),
              discountUgx: 0,
              taxUgx: 0,
              totalUgx: lines.reduce((t, l) => t + l.lineTotalUgx, 0),
              payableId: `ap-m${String(no)}`,
              verifiedBy: 'usr-clerk',
              postedAt: '2026-11-27T09:00:00Z',
              lines,
            },
          },
          at(10 + no),
        );

      // 1. First receipt: a new batch.
      await post(1, [
        line({
          id: 'a',
          batchId: 'batch-m1',
          batchNo: 'AB-12',
          expiryDate: '2028-06-30',
          qty: 100,
          cost: 100,
        }),
      ]);
      // 2. The same batch again (typed differently), same expiry: it adds to batch-m1.
      await post(2, [
        line({
          id: 'b',
          batchId: 'batch-m1',
          batchNo: 'ab 12',
          expiryDate: '2028-06-30',
          qty: 50,
          cost: 160,
        }),
      ]);
      const batches = await db
        .selectFrom('batches')
        .selectAll()
        .where('product_id', '=', 'prod-m1')
        .execute();
      expect(batches).toHaveLength(1);
      expect(batches[0]?.batch_no).toBe('AB-12'); // the batch keeps the number it was created with
      // Weighted average of 100 @ 100 and 50 @ 160 = 12000 / 150... = (10000 + 8000) / 150 = 120.
      expect(batches[0]?.cost_per_base_unit).toBe(120);
      const level = await db
        .selectFrom('stock_levels')
        .selectAll()
        .where('batch_id', '=', 'batch-m1')
        .executeTakeFirstOrThrow();
      expect(level.qty_base).toBe(150);
      // Both receipts are on the record, each with its own invoice, quantity and price.
      const lines = await db
        .selectFrom('grn_lines')
        .selectAll()
        .where('batch_id', '=', 'batch-m1')
        .orderBy('id')
        .execute();
      expect(lines.map((l) => [l.received_qty, l.unit_cost_ugx, l.batch_no])).toEqual([
        [100, 100, 'AB-12'],
        [50, 160, 'ab 12'],
      ]);

      // The supplier price history still shows each receipt at the price paid on it (not the
      // batch's averaged cost).
      const history = await supplierPriceHistory(db, {
        fromDay: '2026-11-01',
        toDay: '2026-11-30',
        supplierId: 'sup-m',
        productId: 'prod-m1',
      });
      expect(history.map((h) => [h.invoiceNo, h.qtyBase, h.costPerBaseUgx])).toEqual([
        ['INV-M1', 100, 100],
        ['INV-M2', 50, 160],
      ]);

      // The record of the second receipt keeps what the regulations ask for: supplier, invoice
      // number and date, product, batch, expiry, quantity received and free, unit cost, who
      // received it and when.
      const rec = await loadGrnRecord(db, 'grn-m2');
      expect(rec).toMatchObject({
        grnNo: 'GRN-RCV3-000002',
        supplier: 'S1 Distributors',
        invoiceNo: 'INV-M2',
        invoiceDate: '2026-11-27',
        receivedBy: 'usr-clerk',
        receivedAt: '2026-11-27T09:00:00Z',
      });
      expect(rec?.lines).toHaveLength(1);
      expect(rec?.lines[0]).toMatchObject({
        product: 'Amoxyl',
        batchNo: 'ab 12',
        expiryDate: '2028-06-30',
        receivedQty: 50,
        freeQty: 0,
        unitCostUgx: 160,
        lineTotalUgx: 8000,
      });
      const csv = grnRecordCsv(rec as NonNullable<typeof rec>, 'TEST — NOT FOR SALE');
      expect(csv.split('\n')[0]).toBe('TEST — NOT FOR SALE');
      expect(csv.split('\n')[1]).toContain('Received by');
      expect(csv.split('\n')[2]).toContain('INV-M2');
      expect(await loadGrnRecord(db, 'no-such-grn')).toBeNull();
      // Text that would run as a spreadsheet formula is defused.
      const evil = {
        ...(rec as NonNullable<typeof rec>),
        lines: [
          {
            ...((rec as NonNullable<typeof rec>).lines[0] as GrnRecordLine),
            description: '=1+1',
            unitLevel: '-5',
          },
        ],
      };
      const evilCsv = grnRecordCsv(evil);
      expect(evilCsv).toContain(",'=1+1,");
      expect(evilCsv).toContain(",'-5,");

      // 3. A different batch number is a new batch, as before.
      await post(3, [
        line({
          id: 'c',
          batchId: 'batch-m3',
          batchNo: 'AB-13',
          expiryDate: '2028-06-30',
          qty: 10,
          cost: 100,
        }),
      ]);
      expect(
        await db.selectFrom('batches').select('id').where('product_id', '=', 'prod-m1').execute(),
      ).toHaveLength(2);

      // 4. Two lines of one note for the same new batch make one batch.
      await post(4, [
        line({
          id: 'd1',
          batchId: 'batch-m4',
          batchNo: 'LOT-9',
          expiryDate: '2029-01-31',
          qty: 20,
          cost: 50,
        }),
        line({
          id: 'd2',
          batchId: 'batch-m4',
          batchNo: 'LOT-9',
          expiryDate: '2029-01-31',
          qty: 20,
          cost: 70,
        }),
      ]);
      const lot9 = await db
        .selectFrom('batches')
        .selectAll()
        .where('id', '=', 'batch-m4')
        .executeTakeFirstOrThrow();
      expect(lot9.cost_per_base_unit).toBe(60);
      expect(
        (
          await db
            .selectFrom('stock_levels')
            .select('qty_base')
            .where('batch_id', '=', 'batch-m4')
            .executeTakeFirstOrThrow()
        ).qty_base,
      ).toBe(40);

      // 5. The guard: never a silent merge into a different expiry, product or an automatic batch.
      await expect(
        post(5, [
          line({
            id: 'e',
            batchId: 'batch-m1',
            batchNo: 'AB-12',
            expiryDate: '2028-07-31',
            qty: 5,
            cost: 100,
          }),
        ]),
      ).rejects.toThrow(/already has 2028-06-30/);
      await expect(
        post(6, [
          line({
            id: 'f',
            batchId: 'batch-m1',
            productId: 'prod-m2',
            batchNo: 'AB-12',
            expiryDate: '2028-06-30',
            qty: 5,
            cost: 100,
          }),
        ]),
      ).rejects.toThrow(/another product/);
      await expect(
        post(7, [
          line({
            id: 'g',
            batchId: 'batch-m1',
            batchNo: 'ZZ-99',
            expiryDate: '2028-06-30',
            qty: 5,
            cost: 100,
          }),
        ]),
      ).rejects.toThrow(/not the same batch number/);
      expect((await db.selectFrom('grns').select('id').execute()).map((g) => g.id).sort()).toEqual([
        'grn-m1',
        'grn-m2',
        'grn-m3',
        'grn-m4',
      ]);

      // 5b. Lines of one note that share a new batch id must agree on the expiry.
      await expect(
        post(8, [
          line({
            id: 'h1',
            batchId: 'batch-m8',
            batchNo: 'LOT-8',
            expiryDate: '2029-01-31',
            qty: 5,
            cost: 50,
          }),
          line({
            id: 'h2',
            batchId: 'batch-m8',
            batchNo: 'LOT-8',
            expiryDate: '2028-09-30',
            qty: 5,
            cost: 50,
          }),
        ]),
      ).rejects.toThrow(/One batch has one expiry/);
      await expect(
        post(9, [
          line({
            id: 'i1',
            batchId: 'batch-m9',
            batchNo: 'LOT-9X',
            expiryDate: '2029-01-31',
            qty: 5,
            cost: 50,
          }),
          line({
            id: 'i2',
            batchId: 'batch-m9',
            batchNo: 'OTHER',
            expiryDate: '2029-01-31',
            qty: 5,
            cost: 50,
          }),
        ]),
      ).rejects.toThrow(/differ in product, batch number or expiry/);
      expect(
        await db
          .selectFrom('batches')
          .select('id')
          .where('id', 'in', ['batch-m8', 'batch-m9'])
          .execute(),
      ).toHaveLength(0);

      // 6. Rebuilding from the ledger gives the same batches, stock and cost.
      const snapshot = async () => ({
        batches: await db.selectFrom('batches').selectAll().orderBy('id').execute(),
        levels: await db.selectFrom('stock_levels').selectAll().orderBy('batch_id').execute(),
        movements: await db.selectFrom('stock_movements').selectAll().orderBy('id').execute(),
        grnLines: await db.selectFrom('grn_lines').selectAll().orderBy('id').execute(),
      });
      const before = await snapshot();
      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
      await rebuildProjections(db);
      expect(await snapshot()).toEqual(before);
    } finally {
      await db.destroy();
    }
  });
});

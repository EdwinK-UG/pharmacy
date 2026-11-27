import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { describe, expect, it } from 'vitest';
import { quickAddProduct } from './catalogue-seeds.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import { nextDocumentNumber } from './pos-rules.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';

describe('@dawa/core M06 GRN Receiving, Duplicate/Expiry Guards, FEFO Negative Reconciliation & Aliases', () => {
  it('posts GRNs, reconciles negative-stock sales to earliest-expiring batch (FEFO), blocks duplicates & expired stock, learns aliases/templates, and rebuilds identically', async () => {
    const executor = new NodeSqliteExecutor(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-rcv-1');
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

      // Simulate an earlier negative-stock retail sale of 20 capsules (unallocated)
      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-neg-1',
            number: 'RCP-RCV1-000001',
            channel: 'retail',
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
});

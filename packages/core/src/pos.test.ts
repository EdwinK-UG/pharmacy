import { createDawaDb, runLedgerMigrations, type LedgerDatabase } from '@dawa/db';
import { NodeSqliteExecutor } from '@dawa/db/node';
import { describe, expect, it } from 'vitest';
import { quickAddProduct } from './catalogue-seeds.js';
import { CommandBus, type CommandContext } from './command-bus.js';
import { parseDosageShorthand } from './dosage-shorthand.js';
import { formatExpiryMmYyyy, parseGs1ExpiryDate, parseScanInput } from './gs1.js';
import { divRoundHalfUpUgx, ugx } from './money.js';
import {
  calculateTenderSummary,
  computeShiftZReport,
  nextDocumentNumber,
  parseQtyPrefixedSearch,
} from './pos-rules.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';

describe('@dawa/core M05 GS1 DataMatrix, Dosage Shorthand, Tender & Shift Z-Report', () => {
  it('parses GS1 AI(17) expiry dates including day "00" as last day of month (incl. leap years)', () => {
    expect(parseGs1ExpiryDate('280200')).toBe('2028-02-29'); // 2028 is leap year
    expect(parseGs1ExpiryDate('270200')).toBe('2027-02-28'); // 2027 is non-leap year
    expect(parseGs1ExpiryDate('260400')).toBe('2026-04-30');
    expect(parseGs1ExpiryDate('261200')).toBe('2026-12-31');
    expect(parseGs1ExpiryDate('280615')).toBe('2028-06-15');
    expect(formatExpiryMmYyyy('2028-02-29')).toBe('02/2028');

    expect(() => parseGs1ExpiryDate('261300')).toThrow();
    expect(() => parseGs1ExpiryDate('270229')).toThrow(); // 2027 not leap
  });

  it('parses raw FNC1 GS1 DataMatrix, parenthesized GS1, and plain EAN-13 barcodes', () => {
    const fnc1 = '\u001d';
    const rawDm = `]d201061611001234561728020010AMX2802${fnc1}21SN998877`;
    const parsed = parseScanInput(rawDm);
    expect(parsed.kind).toBe('gs1');
    if (parsed.kind === 'gs1') {
      expect(parsed.gtin14).toBe('06161100123456');
      expect(parsed.ean13).toBe('6161100123456');
      expect(parsed.expiryDateIso).toBe('2028-02-29');
      expect(parsed.batchNo).toBe('AMX2802');
      expect(parsed.serialNo).toBe('SN998877');
    }

    const paren = parseScanInput('(01)06161100123456(17)270200(10)LOT42');
    expect(paren.kind).toBe('gs1');
    if (paren.kind === 'gs1') {
      expect(paren.expiryDateIso).toBe('2027-02-28');
      expect(paren.batchNo).toBe('LOT42');
    }

    const ean = parseScanInput('6161100123456');
    expect(ean).toEqual({
      kind: 'barcode',
      raw: '6161100123456',
      code: '6161100123456',
      symbology: 'EAN13',
    });
  });

  it('parses dosage shorthand (1x3x5 -> instructions + suggested qty) and qty-prefixed search', () => {
    expect(parseDosageShorthand('1x3x5', 'tablet')).toEqual({
      shorthand: '1x3x5',
      dosePerAdmin: 1,
      timesPerDay: 3,
      days: 5,
      suggestedBaseQty: 15,
      instructions: 'Take 1 tablet 3 times a day for 5 days',
    });

    expect(parseDosageShorthand('2*2*7', 'capsule')).toEqual({
      shorthand: '2x2x7',
      dosePerAdmin: 2,
      timesPerDay: 2,
      days: 7,
      suggestedBaseQty: 28,
      instructions: 'Take 2 capsules twice a day for 7 days',
    });

    expect(parseDosageShorthand('not-valid')).toBeNull();
    expect(parseQtyPrefixedSearch('3*amox 500')).toEqual({ qty: 3, query: 'amox 500' });
    expect(parseQtyPrefixedSearch('pcm')).toEqual({ qty: 1, query: 'pcm' });
  });

  it('computes integer UGX half-up division and split-payment tender rounding/change', () => {
    expect(divRoundHalfUpUgx(ugx(2500), 10)).toBe(250);
    expect(divRoundHalfUpUgx(ugx(5), 2)).toBe(3);
    expect(divRoundHalfUpUgx(ugx(4), 2)).toBe(2);

    const summary = calculateTenderSummary(
      ugx(12480),
      ugx(0),
      [
        { method: 'cash', amountUgx: ugx(10000) },
        { method: 'momo_mtn', amountUgx: ugx(5000), ref: 'MTN-12345' },
      ],
      100,
    );
    expect(summary.payableTotalUgx).toBe(12500);
    expect(summary.roundingDeltaUgx).toBe(20);
    expect(summary.totalTenderedUgx).toBe(15000);
    expect(summary.changeDueUgx).toBe(2500);
    expect(summary.isSettled).toBe(true);
  });

  it('tracks shifts, sale voids, Z-reports, and blocks duplicate barcodes cleanly before emitting ops', async () => {
    const executor = new NodeSqliteExecutor(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-pos-1');
      const ctx: CommandContext = {
        tenantId: 'ten-pilot',
        branchId: 'br-main',
        deviceId: 'dev-pos-1',
        actorUserId: 'usr-cashier',
        nowMs: 1_764_268_800_000,
      };

      // Quick-add product 1 with barcode
      await quickAddProduct(
        bus,
        {
          productId: 'prod-1',
          brandName: 'Panadol',
          regClass: 'OTC',
          units: [
            { level: 'strip', name: 'Strip', baseQty: 10, sellPriceUgx: 2500, splittable: true },
          ],
          barcodes: [{ code: '6161100999999', symbology: 'EAN13', unitLevel: 'strip' }],
        },
        ctx,
      );

      // Duplicate barcode MUST fail before creating product-2 (no orphan product row)
      await expect(
        quickAddProduct(
          bus,
          {
            productId: 'prod-2',
            brandName: 'Duplicate Barcode Item',
            regClass: 'OTC',
            units: [
              { level: 'strip', name: 'Strip', baseQty: 10, sellPriceUgx: 3000, splittable: true },
            ],
            barcodes: [{ code: '6161100999999', symbology: 'EAN13', unitLevel: 'strip' }],
          },
          { ...ctx, nowMs: (ctx.nowMs ?? 0) + 10 },
        ),
      ).rejects.toThrow(/already assigned/);

      const orphan = await db
        .selectFrom('products')
        .select('id')
        .where('id', '=', 'prod-2')
        .executeTakeFirst();
      expect(orphan).toBeUndefined();

      // Receive stock
      await bus.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-1',
            productId: 'prod-1',
            batchNo: 'B1',
            expiryDate: '2028-12-31',
            costPerBaseUnit: 150,
            receivedAt: '2026-11-27T07:00:00Z',
            qtyBase: 100,
            movementId: 'mov-rcv-1',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 20 },
      );

      // Open shift
      await bus.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'shift-1',
            userId: 'usr-cashier',
            openingFloatUgx: 50000,
            openedAt: '2026-11-27T08:00:00Z',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 30 },
      );

      // Complete 2 sales (one cash, one split cash+MoMo), then void sale 2
      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-1',
            number: 'RCP-POS1-000001',
            channel: 'retail',
            cashierId: 'usr-cashier',
            shiftId: 'shift-1',
            subtotalUgx: 5000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 5000,
            roundingUgx: 0,
            createdAt: '2026-11-27T08:15:00Z',
            lines: [
              {
                lineId: 'sl-1',
                movementId: 'mov-s1',
                productId: 'prod-1',
                batchId: 'batch-1',
                unitLevel: 'strip',
                qty: 2,
                qtyBase: 20,
                unitPriceUgx: 2500,
                discountUgx: 0,
                costBaseUgx: 150,
              },
            ],
            payments: [{ paymentId: 'pay-1', method: 'cash', amountUgx: 5000 }],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 40 },
      );

      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-2',
            number: 'RCP-POS1-000002',
            channel: 'retail',
            cashierId: 'usr-cashier',
            shiftId: 'shift-1',
            subtotalUgx: 2500,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 2500,
            roundingUgx: 0,
            createdAt: '2026-11-27T08:20:00Z',
            lines: [
              {
                lineId: 'sl-2',
                movementId: 'mov-s2',
                productId: 'prod-1',
                batchId: 'batch-1',
                unitLevel: 'strip',
                qty: 1,
                qtyBase: 10,
                unitPriceUgx: 2500,
                discountUgx: 0,
                costBaseUgx: 150,
              },
            ],
            payments: [{ paymentId: 'pay-2', method: 'momo_mtn', amountUgx: 2500, ref: 'M-1' }],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 50 },
      );

      await bus.dispatch(
        {
          type: 'sale.voided',
          payload: {
            voidId: 'void-1',
            originalSaleId: 'sale-2',
            reason: 'Wrong item scanned',
            voidedAt: '2026-11-27T08:21:00Z',
            lines: [
              {
                movementId: 'mov-v1',
                batchId: 'batch-1',
                productId: 'prod-1',
                qtyBase: 10,
              },
            ],
          },
        },
        { ...ctx, approverUserId: 'usr-manager', nowMs: (ctx.nowMs ?? 0) + 60 },
      );

      const zBeforeClose = await computeShiftZReport(db, 'shift-1');
      expect(zBeforeClose.completedSalesCount).toBe(1);
      expect(zBeforeClose.voidedSalesCount).toBe(1);
      expect(zBeforeClose.expectedCashUgx).toBe(55000);

      await bus.dispatch(
        {
          type: 'shift.closed',
          payload: {
            shiftId: 'shift-1',
            closedAt: '2026-11-27T17:00:00Z',
            countedCashUgx: 54500,
            expectedCashUgx: 55000,
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 70 },
      );

      const zClosed = await computeShiftZReport(db, 'shift-1');
      expect(zClosed.status).toBe('closed');
      expect(zClosed.cashVarianceUgx).toBe(-500);

      // Stock should be 100 - 20 - 10 + 10 = 80
      const level = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-1')
        .executeTakeFirstOrThrow();
      expect(level.qty_base).toBe(80);

      expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
      await rebuildProjections(db);
      expect((await computeShiftZReport(db, 'shift-1')).cashVarianceUgx).toBe(-500);
    } finally {
      await db.destroy();
    }
  });

  it('subtracts cash change in Z-report, cancels voided unallocated stock, blocks double-void, and generates monotonic receipt numbers', async () => {
    const executor = new NodeSqliteExecutor(':memory:');
    const db = createDawaDb<LedgerDatabase>(executor);
    try {
      await runLedgerMigrations(db);
      const bus = await CommandBus.open(db, 'dev-pos-2');
      const ctx: CommandContext = {
        tenantId: 'ten-pilot',
        branchId: 'br-main',
        deviceId: 'dev-pos-2',
        actorUserId: 'usr-cashier',
        nowMs: 1_764_268_800_000,
      };

      await quickAddProduct(
        bus,
        {
          productId: 'prod-z',
          brandName: 'Amoxyl',
          regClass: 'ClassB',
          units: [
            { level: 'strip', name: 'Strip', baseQty: 10, sellPriceUgx: 2500, splittable: true },
          ],
        },
        ctx,
      );

      await bus.dispatch(
        {
          type: 'shift.opened',
          payload: {
            shiftId: 'shift-z',
            userId: 'usr-cashier',
            openingFloatUgx: 50000,
            openedAt: '2026-11-27T08:00:00Z',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 10 },
      );

      // Sale 1: UGX 2,500 paid with a UGX 5,000 note (UGX 2,500 change given back)
      const rcp1 = await nextDocumentNumber(db, 'RCP', 'dev-pos-2');
      expect(rcp1).toBe('RCP-POS2-000001');

      await bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-change',
            number: rcp1,
            channel: 'retail',
            cashierId: 'usr-cashier',
            shiftId: 'shift-z',
            subtotalUgx: 2500,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 2500,
            roundingUgx: 0,
            createdAt: '2026-11-27T08:10:00Z',
            lines: [
              {
                lineId: 'sl-c1',
                movementId: 'mov-unalloc-1',
                productId: 'prod-z',
                batchId: null,
                unitLevel: 'strip',
                qty: 1,
                qtyBase: 10,
                unitPriceUgx: 2500,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: 'pay-c1', method: 'cash', amountUgx: 5000 }],
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 20 },
      );

      // Expected cash in drawer MUST be 50,000 + 2,500 = 52,500 (not 55,000!)
      const z = await computeShiftZReport(db, 'shift-z');
      expect(z.paymentsByMethod.cash).toBe(2500);
      expect(z.expectedCashUgx).toBe(52500);

      const rcp2 = await nextDocumentNumber(db, 'RCP', 'dev-pos-2');
      expect(rcp2).toBe('RCP-POS2-000002');

      // Void the unallocated negative-stock sale
      await bus.dispatch(
        {
          type: 'sale.voided',
          payload: {
            voidId: 'void-unalloc',
            originalSaleId: 'sale-change',
            reason: 'Customer cancelled',
            voidedAt: '2026-11-27T08:12:00Z',
            lines: [
              {
                movementId: 'mov-void-unalloc',
                originalMovementId: 'mov-unalloc-1',
                batchId: null,
                productId: 'prod-z',
                qtyBase: 10,
              },
            ],
          },
        },
        { ...ctx, approverUserId: 'usr-manager', nowMs: (ctx.nowMs ?? 0) + 30 },
      );

      // Double-void MUST be rejected
      await expect(
        bus.dispatch(
          {
            type: 'sale.voided',
            payload: {
              voidId: 'void-unalloc-2',
              originalSaleId: 'sale-change',
              reason: 'Duplicate void',
              voidedAt: '2026-11-27T08:13:00Z',
              lines: [],
            },
          },
          { ...ctx, nowMs: (ctx.nowMs ?? 0) + 40 },
        ),
      ).rejects.toThrow(/Cannot void sale/);

      // Receiving 30 base units on next GRN MUST NOT deduct the voided unallocated sale
      await bus.dispatch(
        {
          type: 'batch.received',
          payload: {
            batchId: 'batch-z-1',
            productId: 'prod-z',
            batchNo: 'Z01',
            expiryDate: '2028-12-31',
            costPerBaseUnit: 150,
            receivedAt: '2026-11-27T09:00:00Z',
            qtyBase: 30,
            movementId: 'mov-z-rcv',
          },
        },
        { ...ctx, nowMs: (ctx.nowMs ?? 0) + 50 },
      );

      const level = await db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'batch-z-1')
        .executeTakeFirstOrThrow();
      expect(level.qty_base).toBe(30);
    } finally {
      await db.destroy();
    }
  });
});

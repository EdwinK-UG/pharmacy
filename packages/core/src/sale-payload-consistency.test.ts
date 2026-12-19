/**
 * T16 / R1-S1: a retail sale, void or refund must agree with itself and with the catalogue before
 * the command bus writes it (the wholesale guard already checks all of this). These guards apply to
 * new local dispatches only: an op already in a ledger replays, and a synced op applies, as before.
 *
 * Made-up products and numbers only (the repository is public).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LedgerCommand } from './command-bus.js';
import type { LedgerOpPayloadMap, Op } from './ops.js';
import { applyOpToProjections } from './projections.js';
import { guardRetailSale, SaleValidationError } from './sale-guards.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  type TestHarness,
} from './test-harness.js';

type SalePayload = LedgerOpPayloadMap['sale.completed'];
type SaleLine = SalePayload['lines'][number];

let h: TestHarness;
beforeEach(async () => {
  h = await setupHarness();
  // TEST_UNITS: tablet (1 base unit, UGX 400) and box (100 base units, UGX 30,000).
  await addProduct(h, 'p1', { brandName: 'Sim Tabs 500' });
  await addProduct(h, 'p2', { brandName: 'Cough Mix 100ml' });
  for (const [batchId, productId] of [
    ['b1', 'p1'],
    ['b1x', 'p1'],
    ['b2', 'p2'],
  ] as const) {
    await receiveBatch(h, { batchId, productId, expiryDate: '2029-02-01', qtyBase: 1_000 });
  }
  await openTestShift(h, 'shift-1');
});
afterEach(() => h.close());

let n = 0;
function line(over: Partial<SaleLine> = {}): SaleLine {
  const id = String((n += 1));
  return {
    lineId: `ln-${id}`,
    productId: 'p1',
    batchId: 'b1',
    movementId: `mv-${id}`,
    unitLevel: 'tablet',
    qty: 1,
    qtyBase: 1,
    unitPriceUgx: 400,
    discountUgx: 0,
    costBaseUgx: 200,
    ...over,
  };
}

/** A sale whose totals are worked out from its lines unless `over` says otherwise. */
function sale(lines: SaleLine[], over: Partial<SalePayload> = {}): LedgerCommand<'sale.completed'> {
  const subtotal = lines.reduce((a, l) => a + l.qty * l.unitPriceUgx, 0);
  const discount = lines.reduce((a, l) => a + l.discountUgx, 0);
  const total = subtotal - discount;
  const saleId = over.saleId ?? `sale-${String((n += 1))}`;
  return {
    type: 'sale.completed',
    payload: {
      saleId,
      number: `RCP-${saleId}`,
      channel: 'retail',
      cashierId: 'usr-clerk',
      shiftId: 'shift-1',
      subtotalUgx: subtotal,
      discountUgx: discount,
      taxUgx: 0,
      totalUgx: total,
      roundingUgx: 0,
      createdAt: '2026-11-28T08:00:00.000Z',
      lines,
      payments: [{ paymentId: `pay-${saleId}`, method: 'cash', amountUgx: over.totalUgx ?? total }],
      ...over,
    },
  };
}

const dispatch = (cmd: LedgerCommand) => h.bus.dispatch(cmd, h.ctx());

async function level(batchId: string): Promise<number> {
  const row = await h.db
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', batchId)
    .executeTakeFirst();
  return row?.qty_base ?? 0;
}

async function refused(cmd: LedgerCommand, message: RegExp): Promise<void> {
  const err = await dispatch(cmd).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SaleValidationError);
  expect((err as Error).message).toMatch(message);
}

describe('R1-S1: a retail sale agrees with itself and the catalogue', () => {
  it('(a) lines worth UGX 4,000 recorded as a UGX 400 sale are refused', async () => {
    const lines = [line({ qty: 10, qtyBase: 10 })];
    await refused(sale(lines, { subtotalUgx: 400, totalUgx: 400 }), /lines add up to UGX 4,000/);
    expect(await level('b1')).toBe(1_000);
  });

  it('a sale discount that is not the sum of its line discounts is refused', async () => {
    const lines = [line({ qty: 2, qtyBase: 2, discountUgx: 100 })];
    await refused(sale(lines, { discountUgx: 300, totalUgx: 500 }), /discount/);
  });

  it("(b) a p1 line sold from p2's batch is refused", async () => {
    // Messages name the batch number and the product, not internal ids (review #163).
    await refused(
      sale([line({ batchId: 'b2' })]),
      /Line 1: batch B2 is not a batch of Sim Tabs 500/,
    );
    expect(await level('b2')).toBe(1_000);
    const b2 = await h.db
      .selectFrom('stock_levels')
      .select('product_id')
      .where('batch_id', '=', 'b2')
      .executeTakeFirstOrThrow();
    expect(b2.product_id).toBe('p2');
  });

  it('(c) 1 box (100 tablets) taking only 1 tablet from stock is refused', async () => {
    await refused(
      sale([line({ unitLevel: 'box', qty: 1, qtyBase: 1, unitPriceUgx: 9_000 })]),
      /1 box is 100 base units, not 1/,
    );
    // Adding the item again would build the same line, so the message says what fixes it.
    await refused(
      sale([line({ unitLevel: 'carton', qty: 1, qtyBase: 1 })]),
      /Sim Tabs 500 has no "carton" selling unit: set up its selling units in Products first/,
    );
    expect(await level('b1')).toBe(1_000);
  });

  it('selling more than a batch holds names the batch number and the product', async () => {
    // The guard as dispatch calls it for an actor without the negative-stock permission.
    const cmd = sale([line({ qty: 600, qtyBase: 600 }), line({ qty: 401, qtyBase: 401 })]);
    const err = await h.db
      .transaction()
      .execute((trx) => guardRetailSale(trx, cmd.payload, h.ctx().deviceId, false))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SaleValidationError);
    expect((err as Error).message).toMatch(
      /Batch B1 of Sim Tabs 500 has 1000 in stock but the sale takes 1001/,
    );
  });

  it('what the till sends is accepted: packs, discounts, FEFO over two batches, a no-stock line', async () => {
    await dispatch(
      sale([
        line({ unitLevel: 'box', qty: 2, qtyBase: 200, unitPriceUgx: 30_000, discountUgx: 1_000 }),
        line({ batchId: 'b1x', qty: 3, qtyBase: 3 }),
        line({ batchId: 'b1', qty: 5, qtyBase: 5 }),
        line({ productId: 'p2', batchId: null, qty: 4, qtyBase: 4 }),
      ]),
    );
    expect(await level('b1')).toBe(1_000 - 205);
    expect(await level('b1x')).toBe(1_000 - 3);
  });

  it('a sale already in a ledger still applies as before (the guard is for new dispatches)', async () => {
    const bad = sale([line({ batchId: 'b2', qty: 10, qtyBase: 1 })], { subtotalUgx: 400 });
    const op = {
      id: 'op-old-sale',
      tenantId: 'ten-pilot',
      branchId: 'br-main',
      deviceId: 'dev-old',
      seq: 1,
      hlc: '0001764288000000-0000-dev-old',
      actorUserId: 'usr-clerk',
      approverUserId: null,
      type: 'sale.completed',
      schemaVersion: 1,
      payload: { ...bad.payload, totalUgx: 400 },
      prevHash: '',
      hash: 'x',
    } satisfies Op<'sale.completed'>;
    await h.db.transaction().execute((trx) => applyOpToProjections(trx, op));
    expect(await level('b2')).toBe(999);
  });
});

describe('R1-S1: a void or refund puts back only what the sale took', () => {
  async function sold(): Promise<string> {
    const cmd = sale([
      line({ qty: 1, qtyBase: 1 }),
      line({ productId: 'p2', batchId: 'b2', qty: 2, qtyBase: 2 }),
    ]);
    await dispatch(cmd);
    return cmd.payload.saleId;
  }

  const reversal = (
    type: 'sale.voided' | 'sale.refunded',
    saleId: string,
    lines: Array<{ batchId: string; productId: string; qtyBase: number }>,
  ): LedgerCommand =>
    type === 'sale.voided'
      ? {
          type,
          payload: {
            voidId: `void-${saleId}`,
            originalSaleId: saleId,
            reason: 'Wrong item',
            voidedAt: '2026-11-28T09:00:00.000Z',
            shiftId: 'shift-1',
            lines: lines.map((l, i) => ({ movementId: `mv-v-${saleId}-${String(i)}`, ...l })),
          },
        }
      : {
          type,
          payload: {
            refundId: `ref-${saleId}`,
            originalSaleId: saleId,
            reason: 'Returned',
            createdAt: '2026-11-28T09:00:00.000Z',
            shiftId: 'shift-1',
            lines: lines.map((l, i) => ({ movementId: `mv-r-${saleId}-${String(i)}`, ...l })),
          },
        };

  for (const type of ['sale.voided', 'sale.refunded'] as const) {
    it(`(d) a ${type === 'sale.voided' ? 'void' : 'refund'} putting back 90 of a line that sold 1 is refused`, async () => {
      const saleId = await sold();
      await refused(
        reversal(type, saleId, [{ batchId: 'b1', productId: 'p1', qtyBase: 90 }]),
        /puts back 90 of Sim Tabs 500 from batch B1, but the sale took 1 of it/,
      );
      expect(await level('b1')).toBe(999);
    });

    it(`(e) a ${type === 'sale.voided' ? 'void' : 'refund'} into a batch the sale never touched is refused`, async () => {
      const saleId = await sold();
      await refused(
        reversal(type, saleId, [{ batchId: 'b1x', productId: 'p1', qtyBase: 1 }]),
        /puts back 1 of Sim Tabs 500 from batch B1X, but the sale took 0/,
      );
      await refused(
        reversal(type, saleId, [{ batchId: 'b1', productId: 'p2', qtyBase: 1 }]),
        /but the sale took 0/,
      );
      // Two lines that together put back more than the sale took from the batch.
      await refused(
        reversal(type, saleId, [
          { batchId: 'b2', productId: 'p2', qtyBase: 2 },
          { batchId: 'b2', productId: 'p2', qtyBase: 1 },
        ]),
        /puts back 3 of Cough Mix 100ml from batch B2, but the sale took 2/,
      );
      expect(await level('b1x')).toBe(1_000);
    });

    it(`a ${type === 'sale.voided' ? 'void' : 'refund'} of exactly what the sale took is accepted`, async () => {
      const saleId = await sold();
      await dispatch(
        reversal(type, saleId, [
          { batchId: 'b1', productId: 'p1', qtyBase: 1 },
          { batchId: 'b2', productId: 'p2', qtyBase: 2 },
        ]),
      );
      expect(await level('b1')).toBe(1_000);
      expect(await level('b2')).toBe(1_000);
    });
  }

  it('a no-stock void line must name its own sale line and put back no more than it sold', async () => {
    const cmd = sale([line({ productId: 'p2', batchId: null, qty: 4, qtyBase: 4 })]);
    await dispatch(cmd);
    const saleLine = cmd.payload.lines[0];
    if (!saleLine) throw new Error('no line');
    const voidCmd = (l: LedgerOpPayloadMap['sale.voided']['lines'][number]) =>
      ({
        type: 'sale.voided',
        payload: {
          voidId: `void-${cmd.payload.saleId}`,
          originalSaleId: cmd.payload.saleId,
          reason: 'Wrong item',
          voidedAt: '2026-11-28T09:00:00.000Z',
          shiftId: 'shift-1',
          lines: [l],
        },
      }) satisfies LedgerCommand<'sale.voided'>;
    await refused(
      voidCmd({ movementId: 'mv-nv-1', batchId: null, productId: 'p2', qtyBase: 4 }),
      /must name the sale line/,
    );
    await refused(
      voidCmd({
        movementId: 'mv-nv-2',
        originalMovementId: saleLine.movementId,
        batchId: null,
        productId: 'p2',
        qtyBase: 5,
      }),
      /puts back 5, but that line sold 4/,
    );
    await refused(
      voidCmd({
        movementId: 'mv-nv-3',
        originalMovementId: saleLine.movementId,
        batchId: null,
        productId: 'p1',
        qtyBase: 4,
      }),
      /A void line of Sim Tabs 500 points at the sale's Cough Mix 100ml line: it must be the same product/,
    );
    await refused(
      voidCmd({
        movementId: 'mv-nv-5',
        originalMovementId: 'mv-not-in-this-sale',
        batchId: null,
        productId: 'p2',
        qtyBase: 1,
      }),
      /A void line of Cough Mix 100ml does not match any item of this sale/,
    );
    await dispatch(
      voidCmd({
        movementId: 'mv-nv-4',
        originalMovementId: saleLine.movementId,
        batchId: null,
        productId: 'p2',
        qtyBase: 4,
      }),
    );
  });
});

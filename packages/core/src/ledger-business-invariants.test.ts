/**
 * T16 / R1-T5: `verifyLedgerIntegrity` proves the hash chain and that every stock level equals the
 * sum of its movements, which cannot see stock created by a bad reversal or a sale that does not
 * add up. It now also reports business invariants. They are REPORT-ONLY: a ledger written before
 * the guards (R1-S1) that breaks one still opens, sells and reports `valid` (show it, never block).
 *
 * The bad records here come from an older till through sync, which does not run the bus's guards.
 * Made-up products and numbers only (the repository is public).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LedgerCommand } from './command-bus.js';
import { computeOpHash, GENESIS_HASH } from './hash-chain.js';
import { formatHlc } from './hlc.js';
import type { LedgerOpType, Op } from './ops.js';
import { applyOpToProjections, verifyLedgerIntegrity } from './projections.js';
import {
  addProduct,
  openTestShift,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

let h: TestHarness;
beforeEach(async () => {
  h = await setupHarness();
  await addProduct(h, 'p1');
  await addProduct(h, 'p2');
  await receiveBatch(h, { batchId: 'b1', productId: 'p1', expiryDate: '2029-02-01', qtyBase: 100 });
  await receiveBatch(h, { batchId: 'b2', productId: 'p2', expiryDate: '2029-02-01', qtyBase: 100 });
  await openTestShift(h, 'shift-1');
});
afterEach(() => h.close());

/** Ops of an older till ('dev-old'), chained and hashed, written without today's guards. */
async function fromOlderTill(cmds: LedgerCommand[]): Promise<Op[]> {
  const out: Op[] = [];
  let prevHash = GENESIS_HASH;
  for (const [i, cmd] of cmds.entries()) {
    const at = TEST_NOW + 60_000 + i * 1_000;
    const base = {
      id: `op-old-${String(i + 1).padStart(4, '0')}`,
      tenantId: 'ten-pilot',
      branchId: 'br-main',
      deviceId: 'dev-old',
      seq: i + 1,
      hlc: formatHlc(at, 0, 'dev-old'),
      actorUserId: 'usr-clerk',
      approverUserId: null,
      type: cmd.type as LedgerOpType,
      payload: cmd.payload,
      schemaVersion: 1,
      prevHash,
    };
    const hash = await computeOpHash(base);
    out.push({ ...base, hash } as Op);
    prevHash = hash;
  }
  return out;
}

const line = (id: string, over: Record<string, unknown> = {}) => ({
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
});

function sale(
  saleId: string,
  lines: ReturnType<typeof line>[],
  subtotal?: number,
  shiftId: string | null = 'shift-1',
): LedgerCommand<'sale.completed'> {
  const worth = lines.reduce((a, l) => a + (l.qty as number) * (l.unitPriceUgx as number), 0);
  const total = subtotal ?? worth;
  return {
    type: 'sale.completed',
    payload: {
      saleId,
      number: `RCP-OLD-${saleId}`,
      channel: 'retail',
      cashierId: 'usr-clerk',
      shiftId,
      subtotalUgx: total,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: total,
      roundingUgx: 0,
      createdAt: new Date(TEST_NOW + 60_000).toISOString(),
      lines: lines as never,
      payments: [{ paymentId: `pay-${saleId}`, method: 'cash', amountUgx: total }],
    },
  };
}

describe('R1-T5: business invariants, reported but never blocking', () => {
  it('a clean ledger, a no-stock void covered by a delivery included, reports none', async () => {
    const ctx = () => h.ctx();
    await h.bus.dispatch(sale('s-ok', [line('ok1'), line('ok2', { qty: 2, qtyBase: 2 })]), ctx());
    await h.bus.dispatch(
      {
        type: 'sale.refunded',
        payload: {
          refundId: 'ref-ok',
          originalSaleId: 's-ok',
          reason: 'Returned',
          createdAt: new Date(TEST_NOW).toISOString(),
          shiftId: 'shift-1',
          lines: [{ movementId: 'mv-ref-ok', batchId: 'b1', productId: 'p1', qtyBase: 3 }],
        },
      },
      ctx(),
    );
    // Sold with no stock, a delivery covers it (stock is charged to b-new), then it is voided.
    await h.bus.dispatch(
      sale('s-neg', [line('neg', { productId: 'p2', batchId: null, qty: 4, qtyBase: 4 })]),
      ctx(),
    );
    await receiveBatch(h, {
      batchId: 'b-new',
      productId: 'p2',
      expiryDate: '2029-03-01',
      qtyBase: 10,
    });
    await h.bus.dispatch(
      {
        type: 'sale.voided',
        payload: {
          voidId: 'void-neg',
          originalSaleId: 's-neg',
          reason: 'Wrong item',
          voidedAt: new Date(TEST_NOW).toISOString(),
          shiftId: 'shift-1',
          lines: [
            {
              movementId: 'mv-void-neg',
              originalMovementId: 'mv-neg',
              batchId: null,
              productId: 'p2',
              qtyBase: 4,
            },
          ],
        },
      },
      ctx(),
    );
    const report = await verifyLedgerIntegrity(h.db);
    expect(report.valid).toBe(true);
    expect(report.businessWarnings).toEqual([]);
  });

  it('reports a sale that does not add up, stock taken from another product, and a void that put back more than was sold', async () => {
    const old = await fromOlderTill([
      // Lines worth UGX 4,000 recorded as a UGX 400 sale.
      sale('s-cheap', [line('c1', { qty: 10, qtyBase: 10 })], 400, null),
      // A p1 line taken from p2's batch.
      sale('s-wrong', [line('w1', { batchId: 'b2' })], undefined, null),
      // A sale of 1, voided with 90 put back.
      sale('s-one', [line('o1')], undefined, null),
      {
        type: 'sale.voided',
        payload: {
          voidId: 'void-90',
          originalSaleId: 's-one',
          reason: 'Wrong item',
          voidedAt: new Date(TEST_NOW + 90_000).toISOString(),
          shiftId: null,
          lines: [{ movementId: 'mv-void-90', batchId: 'b1', productId: 'p1', qtyBase: 90 }],
        },
      },
    ]);
    await h.bus.ingestRemoteOps(old, TEST_NOW + 120_000);

    const report = await verifyLedgerIntegrity(h.db);
    // Report-only: the chain and the stock levels are intact, so the ledger stays valid.
    expect(report.valid).toBe(true);
    expect(report.stockMismatches).toEqual([]);
    expect(report.businessWarnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'sale_subtotal', ref: 's-cheap' }),
        expect.objectContaining({ kind: 'movement_product', ref: 'mv-w1' }),
        expect.objectContaining({ kind: 'reversed_more_than_sold', ref: 's-one' }),
      ]),
    );
    expect(report.businessWarnings).toHaveLength(3);
    for (const w of report.businessWarnings) expect(w.detail.length).toBeGreaterThan(10);

    // The till still sells.
    await h.bus.dispatch(sale('s-after', [line('a1')]), h.ctx());
  });
});

// R2-P5: a stock level moves only by the movements an op actually inserted (RETURNING). Review #163
// asked for a direct test of that filter.
describe('R2-P5: stock moves once per movement, whatever is applied again', () => {
  const asOp = (cmd: LedgerCommand<'sale.completed'>, id: string): Op<'sale.completed'> => ({
    id,
    tenantId: 'ten-pilot',
    branchId: 'br-main',
    deviceId: 'dev-old',
    seq: 1,
    hlc: formatHlc(TEST_NOW + 60_000, 0, 'dev-old'),
    actorUserId: 'usr-clerk',
    approverUserId: null,
    type: 'sale.completed',
    schemaVersion: 1,
    payload: cmd.payload,
    prevHash: GENESIS_HASH,
    hash: 'x',
  });
  const apply = (op: Op) => h.db.transaction().execute((trx) => applyOpToProjections(trx, op));
  const levelOf = async (batchId: string) =>
    (
      await h.db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', batchId)
        .executeTakeFirstOrThrow()
    ).qty_base;

  it('applying the same sale op twice takes the stock once', async () => {
    const op = asOp(
      sale('s-twice', [
        line('t1', { qty: 3, qtyBase: 3 }),
        line('t2', { batchId: 'b2', productId: 'p2' }),
      ]),
      'op-twice',
    );
    await apply(op);
    await apply(op);
    expect(await levelOf('b1')).toBe(97);
    expect(await levelOf('b2')).toBe(99);
    expect((await verifyLedgerIntegrity(h.db)).stockMismatches).toEqual([]);
  });

  it('two lines of one op that share a movement id take the stock once', async () => {
    const op = asOp(
      sale('s-shared', [
        line('s1', { qty: 2, qtyBase: 2, movementId: 'mv-shared' }),
        line('s2', { qty: 3, qtyBase: 3, movementId: 'mv-shared' }),
      ]),
      'op-shared',
    );
    await apply(op);
    const moved = await h.db
      .selectFrom('stock_movements')
      .select('qty_base')
      .where('id', '=', 'mv-shared')
      .execute();
    expect(moved).toEqual([{ qty_base: -2 }]);
    expect(await levelOf('b1')).toBe(98);
    expect((await verifyLedgerIntegrity(h.db)).stockMismatches).toEqual([]);
  });
});

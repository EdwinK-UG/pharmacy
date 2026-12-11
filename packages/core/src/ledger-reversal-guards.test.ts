/**
 * T06 (whole-project review R1-M1, R1-M2, R1-M3, R1-T2, R1-T6): a sale reversed on two tills, a
 * refund of a sale with a no-stock line, and stock moves that skipped the approval and zero floor.
 *
 * Made-up products, people and numbers only (the repository is public).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import type { LedgerCommand } from './command-bus.js';
import { removeBatchStock } from './expiry-banner.js';
import type { LedgerOpPayloadMap, Op } from './ops.js';
import type { Role } from './permissions.js';
import { DEFAULT_ROLE_PERMISSIONS, requiredPermissions } from './permissions.js';
import {
  applyOpToProjections,
  listSyncConflicts,
  rebuildProjections,
  saleReversalConflictDetails,
} from './projections.js';
import { SaleValidationError } from './sale-guards.js';
import {
  allOps,
  firstDifference,
  newSimDevice,
  projectionSnapshot,
  simDispatch,
  type SimDevice,
} from './sync-sim.testkit.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

// ---------------------------------------------------------------------------------------------
// R1-M1: a void and a refund of the same sale on two tills
// ---------------------------------------------------------------------------------------------

const T0 = Date.UTC(2026, 10, 2, 7, 0, 0);

async function strictDispatch(d: SimDevice, cmd: LedgerCommand): Promise<Op> {
  const op = await simDispatch(d, cmd);
  if (!op) throw new Error(`${cmd.type} was refused on ${d.id}`);
  return op;
}

async function missing(to: SimDevice, from: SimDevice): Promise<Op[]> {
  const have = new Set((await allOps(to.db)).map((o) => o.id));
  return (await allOps(from.db)).filter((o) => !have.has(o.id));
}

async function syncBothWays(a: SimDevice, b: SimDevice): Promise<void> {
  await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
  await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
}

async function level(d: { db: TestHarness['db'] }, batchId: string): Promise<number> {
  const row = await d.db
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', batchId)
    .executeTakeFirst();
  return row?.qty_base ?? 0;
}

async function cashEvents(d: SimDevice) {
  return d.db
    .selectFrom('shift_cash_events')
    .select(['id', 'kind', 'shift_id', 'amount_ugx'])
    .orderBy('id')
    .execute();
}

/**
 * The review's probe: till A sells 10 tablets from b1 (100 received) for UGX 1,000 and the sale
 * reaches till B. Offline, one till refunds it and the other voids it; then they sync both ways.
 */
async function reversedOnTwoTills(
  first: 'refund' | 'void',
): Promise<{ a: SimDevice; b: SimDevice }> {
  const a = await newSimDevice('dev-a', T0);
  const b = await newSimDevice('dev-b', T0 + 7);
  a.shiftId = 'shift-a';
  b.shiftId = 'shift-b';
  await strictDispatch(a, {
    type: 'product.upserted',
    payload: { productId: 'p1', fields: { brandName: 'Sim Tabs 500', regClass: 'OTC' } },
  });
  // The sale is in tablets, a unit of the product (the till checks the unit since R1-S1).
  await strictDispatch(a, {
    type: 'product_unit.upserted',
    payload: {
      productId: 'p1',
      level: 'tab',
      name: 'Tablet',
      baseQty: 1,
      sellPriceUgx: 100,
      splittable: false,
    },
  });
  await strictDispatch(a, {
    type: 'batch.received',
    payload: {
      batchId: 'b1',
      productId: 'p1',
      batchNo: 'BN-1',
      expiryDate: '2029-06-30',
      costPerBaseUnit: 50,
      receivedAt: new Date(a.clockMs).toISOString(),
      qtyBase: 100,
      movementId: 'm-b1',
    },
  });
  for (const d of [a, b]) {
    await strictDispatch(d, {
      type: 'shift.opened',
      payload: {
        shiftId: d.shiftId,
        userId: 'usr-sim',
        openingFloatUgx: 0,
        openedAt: new Date(d.clockMs).toISOString(),
      },
    });
  }
  await strictDispatch(a, {
    type: 'sale.completed',
    payload: {
      saleId: 'sale-1',
      number: 'RCP-A-1',
      channel: 'retail',
      cashierId: 'usr-sim',
      shiftId: a.shiftId,
      subtotalUgx: 1_000,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: 1_000,
      roundingUgx: 0,
      createdAt: new Date(a.clockMs).toISOString(),
      lines: [
        {
          lineId: 'sale-1-l1',
          productId: 'p1',
          batchId: 'b1',
          movementId: 'sale-1-m1',
          unitLevel: 'tab',
          qty: 10,
          qtyBase: 10,
          unitPriceUgx: 100,
          discountUgx: 0,
          costBaseUgx: 50,
        },
      ],
      payments: [{ paymentId: 'sale-1-p', method: 'cash', amountUgx: 1_000 }],
    },
  });
  await syncBothWays(a, b);
  expect(await level(b, 'b1')).toBe(90);

  // Offline: A refunds, B voids. The one that happens first (in time) sorts first everywhere.
  a.clockMs += first === 'refund' ? 5_000 : 60_000;
  b.clockMs += first === 'refund' ? 60_000 : 5_000;
  await strictDispatch(a, {
    type: 'sale.refunded',
    payload: {
      refundId: 'ref-a',
      originalSaleId: 'sale-1',
      reason: 'Customer brought it back',
      createdAt: new Date(a.clockMs).toISOString(),
      shiftId: a.shiftId,
      lines: [{ movementId: 'mv-ref-a', batchId: 'b1', productId: 'p1', qtyBase: 10 }],
    },
  });
  await strictDispatch(b, {
    type: 'sale.voided',
    payload: {
      voidId: 'void-b',
      originalSaleId: 'sale-1',
      reason: 'Wrong item',
      voidedAt: new Date(b.clockMs).toISOString(),
      shiftId: b.shiftId,
      lines: [{ movementId: 'mv-void-b', batchId: 'b1', productId: 'p1', qtyBase: 10 }],
    },
  });
  await syncBothWays(a, b);
  return { a, b };
}

describe('R1-M1: the same sale reversed on two tills is reversed once', () => {
  for (const first of ['refund', 'void'] as const) {
    it(`${first} first: stock comes back once, cash leaves once, the second is a conflict`, async () => {
      const { a, b } = await reversedOnTwoTills(first);
      try {
        expect(
          firstDifference(await projectionSnapshot(a.db), await projectionSnapshot(b.db)),
        ).toBe(null);
        for (const d of [a, b]) {
          // 100 received, 10 sold, 10 back once: never 110.
          expect(await level(d, 'b1')).toBe(100);
          const sale = await d.db
            .selectFrom('sales')
            .select('status')
            .where('id', '=', 'sale-1')
            .executeTakeFirstOrThrow();
          expect(sale.status).toBe(first === 'refund' ? 'refunded' : 'voided');
          // Only the first reversal paid cash out of a drawer in the books.
          expect(await cashEvents(d)).toEqual(
            first === 'refund'
              ? [{ id: 'ref-a', kind: 'sale_refund', shift_id: 'shift-a', amount_ugx: 1_000 }]
              : [{ id: 'void-b', kind: 'sale_void', shift_id: 'shift-b', amount_ugx: 1_000 }],
          );
          const returned = await d.db
            .selectFrom('stock_movements')
            .select('id')
            .where('type', '=', 'refund')
            .execute();
          expect(returned.map((m) => m.id)).toEqual([
            first === 'refund' ? 'mv-ref-a' : 'mv-void-b',
          ]);
          // The owner is told which till paid out cash the books do not count.
          const open = await listSyncConflicts(d.db);
          expect(open).toMatchObject([
            {
              kind: 'sale_reversal',
              code: 'sale-1',
              winner_id: first === 'refund' ? 'ref-a' : 'void-b',
              loser_id: first === 'refund' ? 'void-b' : 'ref-a',
              device_id: first === 'refund' ? 'dev-b' : 'dev-a',
            },
          ]);
          const [conflict] = open;
          if (!conflict) throw new Error('no conflict');
          expect(await saleReversalConflictDetails(d.db, conflict)).toEqual({
            saleNumber: 'RCP-A-1',
            first: first === 'refund' ? 'refund' : 'void',
            second: first === 'refund' ? 'void' : 'refund',
            uncountedCashUgx: 1_000,
          });
          const before = await projectionSnapshot(d.db);
          await rebuildProjections(d.db);
          expect(firstDifference(before, await projectionSnapshot(d.db))).toBeNull();
        }
      } finally {
        await Promise.all([a.db.destroy(), b.db.destroy()]);
      }
    });
  }

  it('applying the winning reversal again changes nothing and records no conflict', async () => {
    const { a, b } = await reversedOnTwoTills('refund');
    try {
      const refund = (await allOps(a.db)).find((o) => o.type === 'sale.refunded');
      if (!refund) throw new Error('no refund op');
      const before = await projectionSnapshot(a.db);
      await a.db.transaction().execute((trx) => applyOpToProjections(trx, refund));
      expect(firstDifference(before, await projectionSnapshot(a.db))).toBeNull();
      expect((await listSyncConflicts(a.db)).map((c) => c.loser_id)).toEqual(['void-b']);
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// R1-M2: a refund of a sale that has a no-stock line
// ---------------------------------------------------------------------------------------------

async function openShift(h: TestHarness, shiftId = 'shift-1'): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId,
        userId: 'usr-clerk',
        openingFloatUgx: 0,
        openedAt: '2026-11-28T06:00:00.000Z',
      },
    },
    h.ctx(),
  );
}

/** p1 x10 from b1 and p2 x5 sold with no stock on the system, UGX 1,500 cash. */
async function mixedSale(h: TestHarness, saleId = 'sale-mix'): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId,
        number: `RCP-${saleId}`,
        channel: 'retail',
        cashierId: 'usr-clerk',
        shiftId: 'shift-1',
        subtotalUgx: 1_500,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: 1_500,
        roundingUgx: 0,
        createdAt: '2026-11-28T08:00:00.000Z',
        lines: [
          {
            lineId: `${saleId}-l1`,
            productId: 'p1',
            batchId: 'b1',
            movementId: `${saleId}-m1`,
            unitLevel: 'tablet',
            qty: 10,
            qtyBase: 10,
            unitPriceUgx: 100,
            discountUgx: 0,
            costBaseUgx: 50,
          },
          {
            lineId: `${saleId}-l2`,
            productId: 'p2',
            batchId: null,
            movementId: `${saleId}-m2`,
            unitLevel: 'tablet',
            qty: 5,
            qtyBase: 5,
            unitPriceUgx: 100,
            discountUgx: 0,
            costBaseUgx: 50,
          },
        ],
        payments: [{ paymentId: `${saleId}-p`, method: 'cash', amountUgx: 1_500 }],
      },
    },
    h.ctx(),
  );
}

function refundBatchedOnly(saleId = 'sale-mix'): LedgerCommand<'sale.refunded'> {
  // What the till sends: the batched lines only (a refund line must name a batch).
  return {
    type: 'sale.refunded',
    payload: {
      refundId: `ref-${saleId}`,
      originalSaleId: saleId,
      reason: 'Customer brought it back',
      createdAt: '2026-11-28T09:00:00.000Z',
      shiftId: 'shift-1',
      lines: [{ movementId: `mv-ref-${saleId}`, batchId: 'b1', productId: 'p1', qtyBase: 10 }],
    },
  };
}

describe('R1-M2: a sale with a no-stock line is reversed with Void, not Refund', () => {
  let h: TestHarness;
  beforeEach(async () => {
    h = await setupHarness();
    await addProduct(h, 'p1');
    await addProduct(h, 'p2');
    await receiveBatch(h, {
      batchId: 'b1',
      productId: 'p1',
      batchNo: 'B1',
      expiryDate: '2029-02-01',
      qtyBase: 100,
      costPerBaseUnit: 50,
    });
    await openShift(h);
  });
  afterEach(() => h.close());

  it('refuses the refund and leaves stock, cash and the no-stock row as they were', async () => {
    await mixedSale(h);
    const err = await h.bus.dispatch(refundBatchedOnly(), h.ctx()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SaleValidationError);
    expect((err as Error).message).toMatch(/Void/);
    const sale = await h.db
      .selectFrom('sales')
      .select('status')
      .where('id', '=', 'sale-mix')
      .executeTakeFirstOrThrow();
    expect(sale.status).toBe('completed');
    expect(await level(h, 'b1')).toBe(90);
    expect(await h.db.selectFrom('shift_cash_events').selectAll().execute()).toEqual([]);
    const open = await h.db
      .selectFrom('unallocated_stock_movements')
      .select(['id', 'qty_base'])
      .where('reconciled_batch_id', 'is', null)
      .execute();
    expect(open).toEqual([{ id: 'sale-mix-m2', qty_base: -5 }]);
  });

  it('still refuses once a delivery has covered the no-stock line', async () => {
    await mixedSale(h);
    await receiveBatch(h, {
      batchId: 'b2',
      productId: 'p2',
      batchNo: 'B2',
      expiryDate: '2029-02-01',
      qtyBase: 20,
      costPerBaseUnit: 50,
    });
    expect(await level(h, 'b2')).toBe(15);
    await expect(h.bus.dispatch(refundBatchedOnly(), h.ctx())).rejects.toThrow(/Void/);
  });

  it('Void reverses the whole sale, so the next delivery of p2 is not charged for it', async () => {
    await mixedSale(h);
    await h.bus.dispatch(
      {
        type: 'sale.voided',
        payload: {
          voidId: 'void-mix',
          originalSaleId: 'sale-mix',
          reason: 'Customer brought it back',
          voidedAt: '2026-11-28T09:00:00.000Z',
          shiftId: 'shift-1',
          lines: [
            { movementId: 'mv-void-1', batchId: 'b1', productId: 'p1', qtyBase: 10 },
            {
              movementId: 'mv-void-2',
              originalMovementId: 'sale-mix-m2',
              batchId: null,
              productId: 'p2',
              qtyBase: 5,
            },
          ],
        },
      },
      h.ctx(),
    );
    await receiveBatch(h, {
      batchId: 'b2',
      productId: 'p2',
      batchNo: 'B2',
      expiryDate: '2029-02-01',
      qtyBase: 20,
      costPerBaseUnit: 50,
    });
    expect(await level(h, 'b1')).toBe(100);
    expect(await level(h, 'b2')).toBe(20);
  });

  it('a sale with only batched lines is refunded as before', async () => {
    await h.bus.dispatch(
      {
        type: 'sale.completed',
        payload: {
          saleId: 'sale-ok',
          number: 'RCP-ok',
          channel: 'retail',
          cashierId: 'usr-clerk',
          shiftId: 'shift-1',
          subtotalUgx: 1_000,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 1_000,
          roundingUgx: 0,
          createdAt: '2026-11-28T08:00:00.000Z',
          lines: [
            {
              lineId: 'sale-ok-l1',
              productId: 'p1',
              batchId: 'b1',
              movementId: 'sale-ok-m1',
              unitLevel: 'tablet',
              qty: 10,
              qtyBase: 10,
              unitPriceUgx: 100,
              discountUgx: 0,
              costBaseUgx: 50,
            },
          ],
          payments: [{ paymentId: 'sale-ok-p', method: 'cash', amountUgx: 1_000 }],
        },
      },
      h.ctx(),
    );
    await h.bus.dispatch(refundBatchedOnly('sale-ok'), h.ctx());
    expect(await level(h, 'b1')).toBe(100);
  });
});

// ---------------------------------------------------------------------------------------------
// R1-M3: stock moves other than 'adjust'
// ---------------------------------------------------------------------------------------------

const owner = 'owner-fixture';
const clerk = 'clerk-fixture';
const manager = 'manager-fixture';
const cashier = 'cashier-fixture';

describe('R1-M3: every stock move entered by hand keeps the zero floor and the approval', () => {
  let h: TestHarness;
  let n = 0;
  beforeEach(async () => {
    h = await setupHarness();
    await addProduct(h, 'p1');
    // 100 tablets at UGX 500 each: UGX 50,000 at cost in the batch. Received before any user
    // exists (bootstrap), like the rest of the fixture.
    for (const [batchId, qtyBase] of [
      ['b1', 100],
      ['b2', 40],
      ['b-big', 1_000],
    ] as const) {
      await receiveBatch(h, {
        batchId,
        productId: 'p1',
        expiryDate: '2029-02-01',
        qtyBase,
        costPerBaseUnit: 500,
      });
    }
    const fast = { N: 2 ** 10, r: 8, p: 1 };
    for (const [userId, role] of [
      [owner, 'owner'],
      [clerk, 'stock_clerk'],
      [manager, 'pharmacist'],
      [cashier, 'cashier'],
    ] as const satisfies ReadonlyArray<readonly [string, Role]>) {
      const payload = await buildUserCreatedPayload(
        {
          userId,
          displayName: userId,
          role,
          pin: '1248',
          password: role === 'owner' || role === 'pharmacist' ? 'fixture-only-password' : null,
          createdAt: new Date(TEST_NOW).toISOString(),
        },
        { pin: fast, password: fast },
      );
      await h.bus.dispatch({ type: 'user.created', payload }, h.ctx({ actorUserId: owner }));
    }
  });
  afterEach(() => h.close());

  const move = (
    movementType: LedgerOpPayloadMap['stock.moved']['movementType'],
    qtyBase: number,
    actorUserId = clerk,
    approverUserId?: string,
  ) =>
    h.bus.dispatch(
      {
        type: 'stock.moved',
        payload: {
          movementId: `mv-${String((n += 1))}`,
          batchId: 'b1',
          productId: 'p1',
          qtyBase,
          movementType,
          reason: 'Test move',
        },
      },
      h.ctx({ actorUserId, ...(approverUserId ? { approverUserId } : {}) }),
    );

  it("'adjust' (unchanged): emptying the batch needs approval and below zero is refused", async () => {
    await expect(move('adjust', -100)).rejects.toMatchObject({ code: 'approval_required' });
    await expect(move('adjust', -101, clerk, manager)).rejects.toThrow(/below zero/);
    await move('adjust', -2);
    expect(await level(h, 'b1')).toBe(98);
  });

  for (const type of ['receive', 'sale', 'refund', 'transfer_in', 'transfer_out'] as const) {
    it(`refuses '${type}' typed in by hand, even for the owner`, async () => {
      await expect(
        move(type, type.endsWith('in') || type === 'receive' ? 100_000 : -1_000),
      ).rejects.toThrow(/cannot be entered by hand/);
      await expect(
        move(type, type === 'receive' || type === 'refund' ? 5 : -5, owner),
      ).rejects.toThrow(/cannot be entered by hand/);
      expect(await level(h, 'b1')).toBe(100);
    });
  }

  for (const type of ['return_supplier', 'expire_writeoff', 'damage', 'dispose'] as const) {
    it(`'${type}' needs the write-off permission, takes stock out only, and never below zero`, async () => {
      expect(
        requiredPermissions('stock.moved', { movementType: type }).map((r) => r.permission),
      ).toEqual(['stock.writeoff']);
      // A stock clerk may only request a write-off or a return to the supplier.
      await expect(move(type, -1)).rejects.toMatchObject({
        code: 'approval_required',
        approvalPermission: 'stock.writeoff',
      });
      await expect(move(type, 5, owner)).rejects.toThrow(/takes stock out/);
      await expect(move(type, -50_000, clerk, manager)).rejects.toThrow(/below zero/);
      await expect(move(type, -101, owner)).rejects.toThrow(/below zero/);
      await move(type, -1, clerk, manager);
      expect(await level(h, 'b1')).toBe(99);
    });
  }

  it('the approval rule (over UGX 50,000 at cost, or emptying a batch) holds when the owner lets a clerk write off', async () => {
    await h.bus.dispatch(
      {
        type: 'role.permissions_set',
        payload: {
          role: 'stock_clerk',
          allow: [
            'catalogue.edit',
            'stock.receive',
            'stock.adjust',
            'stock.writeoff',
            'alerts.use',
          ],
          request: ['stock.release'],
        },
      },
      h.ctx({ actorUserId: owner }),
    );
    // Small: no approval.
    await move('damage', -1);
    // Empties the batch (99 → 0): an owner or pharmacist approves.
    await expect(move('return_supplier', -99)).rejects.toMatchObject({
      code: 'approval_required',
      approvalRoles: ['owner', 'pharmacist'],
    });
    await expect(move('dispose', -99, clerk, cashier)).rejects.toMatchObject({
      code: 'approval_required',
    });
    expect(await level(h, 'b1')).toBe(99);
    await move('dispose', -99, clerk, manager);
    expect(await level(h, 'b1')).toBe(0);
  });

  it('over UGX 50,000 at cost needs approval without emptying the batch', async () => {
    await h.bus.dispatch(
      {
        type: 'role.permissions_set',
        payload: {
          role: 'stock_clerk',
          allow: [
            'catalogue.edit',
            'stock.receive',
            'stock.adjust',
            'stock.writeoff',
            'alerts.use',
          ],
          request: ['stock.release'],
        },
      },
      h.ctx({ actorUserId: owner }),
    );
    const big = (approverUserId?: string) =>
      h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: `mv-big-${String((n += 1))}`,
            batchId: 'b-big',
            productId: 'p1',
            qtyBase: -101, // UGX 50,500 at cost
            movementType: 'expire_writeoff',
            reason: 'Expired',
          },
        },
        h.ctx({ actorUserId: clerk, ...(approverUserId ? { approverUserId } : {}) }),
      );
    await expect(big()).rejects.toMatchObject({ code: 'approval_required' });
    await big(owner);
    expect(await level(h, 'b-big')).toBe(899);
  });

  it('a large write-off is approved only by someone who may write off stock', async () => {
    // The owner lets the clerk write off, and keeps write-offs from pharmacists (who can still
    // adjust stock). Default roles are not affected: a pharmacist may write off by default.
    await h.bus.dispatch(
      {
        type: 'role.permissions_set',
        payload: {
          role: 'stock_clerk',
          allow: [
            'catalogue.edit',
            'stock.receive',
            'stock.adjust',
            'stock.writeoff',
            'alerts.use',
          ],
          request: ['stock.release'],
        },
      },
      h.ctx({ actorUserId: owner }),
    );
    await h.bus.dispatch(
      {
        type: 'role.permissions_set',
        payload: {
          role: 'pharmacist',
          allow: DEFAULT_ROLE_PERMISSIONS.pharmacist.allow.filter((p) => p !== 'stock.writeoff'),
          request: [...DEFAULT_ROLE_PERMISSIONS.pharmacist.request],
        },
      },
      h.ctx({ actorUserId: owner }),
    );
    const big = (movementType: 'expire_writeoff' | 'adjust', approverUserId?: string) =>
      h.bus.dispatch(
        {
          type: 'stock.moved',
          payload: {
            movementId: `mv-wo-${String((n += 1))}`,
            batchId: 'b-big',
            productId: 'p1',
            qtyBase: -101, // UGX 50,500 at cost
            movementType,
            reason: 'Expired',
          },
        },
        h.ctx({ actorUserId: clerk, ...(approverUserId ? { approverUserId } : {}) }),
      );
    await expect(big('expire_writeoff', manager)).rejects.toMatchObject({
      code: 'approval_required',
      approvalPermission: 'stock.writeoff',
    });
    expect(await level(h, 'b-big')).toBe(1_000);
    await big('expire_writeoff', owner);
    expect(await level(h, 'b-big')).toBe(899);
    // A large adjustment is still approved with the adjust permission.
    await big('adjust', manager);
    expect(await level(h, 'b-big')).toBe(798);
  });

  it('the expiry flow still takes a whole batch out (owner, or a clerk with an approver)', async () => {
    const ctx = (actorUserId: string, approverUserId?: string) =>
      h.ctx({ actorUserId, ...(approverUserId ? { approverUserId } : {}) });
    await removeBatchStock(h.db, h.bus, ctx(owner), {
      batchId: 'b1',
      movementType: 'return_supplier',
      movementId: 'mv-exp-1',
      reason: 'Near expiry: returned to the supplier',
    });
    expect(await level(h, 'b1')).toBe(0);
    await expect(
      removeBatchStock(h.db, h.bus, ctx(clerk), {
        batchId: 'b2',
        movementType: 'expire_writeoff',
        movementId: 'mv-exp-2',
        reason: 'Expired stock: written off',
      }),
    ).rejects.toMatchObject({ code: 'approval_required' });
    await removeBatchStock(h.db, h.bus, ctx(clerk, manager), {
      batchId: 'b2',
      movementType: 'expire_writeoff',
      movementId: 'mv-exp-3',
      reason: 'Expired stock: written off',
    });
    expect(await level(h, 'b2')).toBe(0);
  });

  it('a synced or replayed move of any type still applies (the guard is for new local moves only)', async () => {
    // An op an older till could have written before this guard existed: the projection is
    // unchanged, so such a ledger replays and such an op syncs exactly as before.
    const op = {
      id: 'op-old-transfer',
      tenantId: 'ten-pilot',
      branchId: 'br-main',
      deviceId: 'dev-old',
      seq: 1,
      hlc: '0001764288000000-0000-dev-old',
      actorUserId: owner,
      approverUserId: null,
      type: 'stock.moved',
      schemaVersion: 1,
      payload: {
        movementId: 'mv-old-transfer',
        batchId: 'b1',
        productId: 'p1',
        qtyBase: -3,
        movementType: 'transfer_out',
        reason: 'Sent to the branch',
      },
      prevHash: '',
      hash: 'x',
    } satisfies Op<'stock.moved'>;
    await h.db.transaction().execute((trx) => applyOpToProjections(trx, op));
    expect(await level(h, 'b1')).toBe(97);
  });
});

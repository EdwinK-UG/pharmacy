/**
 * Test-only: the concrete conflict scenarios of ADR-025, as named functions. sync-conflicts.test.ts
 * runs each one; sync-controls.test.ts runs them all again with one footprint weakened and expects
 * at least one to fail (the negative controls, automated).
 *
 * The concrete conflicts behind ADR-025's order rules, one test each. Each delivers ops in an order
 * that differs from the canonical (hlc, id) order and checks the result equals a rebuild.
 *
 * Negative controls, checked by hand when the footprints in sync-order.ts were written (ADR-025
 * lists them): weakening a footprint that a test here relies on (an `rw` to `add`, a `need` to
 * `add`, or dropping a key) makes that test fail.
 */
import { expect } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import type { Op } from './ops.js';
import type { Footprint } from './sync-order.js';
import { listSyncConflicts, rebuildProjections } from './projections.js';
import {
  allOps,
  firstDifference,
  newSimDevice,
  projectionSnapshot,
  simDispatch,
  type SimDevice,
} from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 10, 2, 7, 0, 0);

async function product(d: SimDevice, id = 'prod-x'): Promise<void> {
  await simDispatch(d, {
    type: 'product.upserted',
    payload: { productId: id, fields: { brandName: 'Sim Paracetamol 500', regClass: 'OTC' } },
  });
  // The unit the scenarios sell in (the bus checks qty x unit size = qtyBase since R1-S1).
  await simDispatch(d, {
    type: 'product_unit.upserted',
    payload: {
      productId: id,
      level: 'tab',
      name: 'Tablet',
      baseQty: 1,
      sellPriceUgx: 500,
      splittable: false,
    },
  });
}

async function shift(d: SimDevice): Promise<void> {
  await simDispatch(d, {
    type: 'shift.opened',
    payload: {
      shiftId: d.shiftId,
      userId: 'usr-sim',
      openingFloatUgx: 0,
      openedAt: new Date(d.clockMs).toISOString(),
    },
  });
}

async function receive(d: SimDevice, batchId: string, qty: number, productId = 'prod-x') {
  return simDispatch(d, {
    type: 'batch.received',
    payload: {
      batchId,
      productId,
      batchNo: `BN-${batchId}`,
      expiryDate: '2029-06-30',
      costPerBaseUnit: 100,
      receivedAt: new Date(d.clockMs).toISOString(),
      qtyBase: qty,
      movementId: `m-${batchId}`,
    },
  });
}

async function sell(
  d: SimDevice,
  saleId: string,
  qty: number,
  batchId: string | null,
  number = `RCP-${saleId}`,
) {
  return simDispatch(d, {
    type: 'sale.completed',
    payload: {
      saleId,
      number,
      channel: 'retail',
      cashierId: 'usr-sim',
      shiftId: d.shiftId,
      subtotalUgx: qty * 500,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: qty * 500,
      roundingUgx: 0,
      createdAt: new Date(d.clockMs).toISOString(),
      lines: [
        {
          lineId: `${saleId}-l1`,
          productId: 'prod-x',
          batchId,
          movementId: `${saleId}-m1`,
          unitLevel: 'tab',
          qty,
          qtyBase: qty,
          unitPriceUgx: 500,
          discountUgx: 0,
          costBaseUgx: 100,
        },
      ],
      payments: [{ paymentId: `${saleId}-p`, method: 'cash', amountUgx: qty * 500 }],
    },
  });
}

async function grn(
  d: SimDevice,
  grnId: string,
  batchId: string,
  qty: number,
  cost: number,
  invoiceNo: string,
) {
  return simDispatch(d, {
    type: 'grn.posted',
    payload: {
      grnId,
      grnNo: `GRN-${grnId}`,
      supplierId: 'sup-1',
      invoiceNo,
      invoiceDate: '2026-11-02',
      subtotalUgx: qty * cost,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: qty * cost,
      payableId: `pay-${grnId}`,
      verifiedBy: 'usr-sim',
      postedAt: new Date(d.clockMs).toISOString(),
      lines: [
        {
          lineId: `${grnId}-l1`,
          movementId: `${grnId}-m1`,
          batchId,
          productId: 'prod-x',
          description: 'Sim Paracetamol 500 tabs',
          invoicedQty: qty,
          receivedQty: qty,
          freeQty: 0,
          unitLevel: 'tab',
          unitBaseQty: 1,
          qtyBaseReceived: qty,
          unitCostUgx: cost,
          costPerBaseUnitUgx: cost,
          lineTotalUgx: qty * cost,
          batchNo: 'BN-SHARED',
          expiryDate: '2029-06-30',
          verified: true,
        },
      ],
    },
  });
}

/** Ops of `from` that `to` lacks, in `from`'s stored order. */
async function missing(to: SimDevice, from: SimDevice): Promise<Op[]> {
  const have = new Set((await allOps(to.db)).map((o) => o.id));
  return (await allOps(from.db)).filter((o) => !have.has(o.id));
}

async function expectEqualsRebuild(d: SimDevice): Promise<void> {
  const before = await projectionSnapshot(d.db);
  await rebuildProjections(d.db);
  expect(firstDifference(before, await projectionSnapshot(d.db))).toBeNull();
}

/**
 * `sale-1` (5 from `b1`, 50 received, UGX 2,500 cash) was reversed on two devices at once: it is
 * reversed exactly once (stock back once, cash out once) and the second reversal is a conflict.
 */
async function expectReversedOnce(
  d: SimDevice,
  want: {
    status: 'voided' | 'refunded';
    stockBack: string;
    cash: { id: string; kind: 'sale_void' | 'sale_refund'; shift_id: string };
    loser: string;
  },
): Promise<void> {
  const sale = await d.db
    .selectFrom('sales')
    .select('status')
    .where('id', '=', 'sale-1')
    .executeTakeFirst();
  expect(sale?.status).toBe(want.status);
  const lvl = await d.db
    .selectFrom('stock_levels')
    .select('qty_base')
    .where('batch_id', '=', 'b1')
    .executeTakeFirst();
  expect(lvl?.qty_base).toBe(50);
  const back = await d.db
    .selectFrom('stock_movements')
    .select('id')
    .where('type', '=', 'refund')
    .execute();
  expect(back.map((m) => m.id)).toEqual([want.stockBack]);
  const cash = await d.db
    .selectFrom('shift_cash_events')
    .select(['id', 'kind', 'shift_id', 'amount_ugx'])
    .execute();
  expect(cash).toEqual([{ ...want.cash, amount_ugx: 2_500 }]);
  const clash = await listSyncConflicts(d.db);
  expect(clash.map((c) => [c.kind, c.code, c.winner_id, c.loser_id])).toEqual([
    ['sale_reversal', 'sale-1', want.cash.id, want.loser],
  ]);
}

async function setup(n: number): Promise<SimDevice[]> {
  const ds: SimDevice[] = [];
  for (let i = 0; i < n; i += 1) ds.push(await newSimDevice(`dev${String(i)}`, T0 + i * 7));
  return ds;
}

/** The footprint table the scenarios' ingests use (the controls swap in a weakened one). */
let footprintOverride: ((op: Op) => Footprint | 'global') | undefined;

export function setScenarioFootprint(f: ((op: Op) => Footprint | 'global') | undefined): void {
  footprintOverride = f;
}

function simIngest(d: SimDevice, ops: readonly Op[], nowMs: number) {
  return d.bus.ingestRemoteOps(
    ops,
    nowMs,
    footprintOverride ? { footprint: footprintOverride } : {},
  );
}

export const SCENARIOS: Array<[string, () => Promise<void>]> = [];
const it = (name: string, fn: () => Promise<void>): void => {
  SCENARIOS.push([name, fn]);
};

it('a no-stock sale and two concurrent deliveries: the earlier delivery covers it everywhere', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    await product(pc);
    await shift(pc);
    await sell(pc, 'sale-neg', 4, null); // sold with no stock on record
    for (const d of [phone, tab]) await simIngest(d, await missing(d, pc), d.clockMs);
    // Phone and tablet each receive a delivery while offline (phone first in time).
    phone.clockMs += 10_000;
    await receive(phone, 'b-phone', 10);
    tab.clockMs += 20_000;
    await receive(tab, 'b-tab', 10);
    // The PC hears from the tablet first, then the phone (the later-arriving one sorts first).
    await simIngest(pc, await missing(pc, tab), pc.clockMs);
    const res = await simIngest(pc, await missing(pc, phone), pc.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(pc);
    const charged = await pc.db
      .selectFrom('stock_movements')
      .select(['batch_id', 'qty_base'])
      .where('ref_type', '=', 'negative_reconcile')
      .execute();
    expect(charged).toEqual([{ batch_id: 'b-phone', qty_base: -4 }]);
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

for (const refundFirst of [false, true]) {
  it(`the same sale voided on one device and refunded on another (${refundFirst ? 'refund' : 'void'} first): one outcome everywhere`, async () => {
    const [pc, phone] = await setup(2);
    if (!pc || !phone) throw new Error('setup');
    try {
      await product(pc);
      await receive(pc, 'b1', 50);
      await shift(pc);
      await sell(pc, 'sale-1', 5, 'b1');
      await simIngest(phone, await missing(phone, pc), phone.clockMs);
      phone.shiftId = 'shift-phone';
      await shift(phone);
      // Both reverse the same sale while offline.
      pc.clockMs += refundFirst ? 60_000 : 5_000;
      phone.clockMs += refundFirst ? 5_000 : 60_000;
      expect(
        await simDispatch(pc, {
          type: 'sale.voided',
          payload: {
            voidId: 'void-pc',
            originalSaleId: 'sale-1',
            reason: 'Wrong item',
            voidedAt: new Date(pc.clockMs).toISOString(),
            shiftId: pc.shiftId,
            lines: [{ movementId: 'mv-void', batchId: 'b1', productId: 'prod-x', qtyBase: 5 }],
          },
        }),
      ).not.toBeNull();
      expect(
        await simDispatch(phone, {
          type: 'sale.refunded',
          payload: {
            refundId: 'ref-phone',
            originalSaleId: 'sale-1',
            reason: 'Customer returned it',
            createdAt: new Date(phone.clockMs).toISOString(),
            shiftId: phone.shiftId,
            lines: [{ movementId: 'mv-ref', batchId: 'b1', productId: 'prod-x', qtyBase: 5 }],
          },
        }),
      ).not.toBeNull();
      await simIngest(pc, await missing(pc, phone), pc.clockMs);
      await simIngest(phone, await missing(phone, pc), phone.clockMs);
      expect(
        firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
      ).toBeNull();
      await expectEqualsRebuild(phone);
      await expectEqualsRebuild(pc);
      // Either reversal applies only to a completed sale: the earlier one (in (hlc, id) order) is the
      // reversal everywhere, and the later one is recorded as a conflict for the owner (R1-M1).
      await expectReversedOnce(phone, {
        status: refundFirst ? 'refunded' : 'voided',
        stockBack: refundFirst ? 'mv-ref' : 'mv-void',
        cash: refundFirst
          ? { id: 'ref-phone', kind: 'sale_refund', shift_id: 'shift-phone' }
          : { id: 'void-pc', kind: 'sale_void', shift_id: pc.shiftId },
        loser: refundFirst ? 'void-pc' : 'ref-phone',
      });
    } finally {
      await Promise.all([pc, phone].map((d) => d.db.destroy()));
    }
  });
}

it('a void that arrives before the sale it voids (delivered by another device first)', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    await product(pc);
    await receive(pc, 'b1', 50);
    for (const d of [phone, tab]) await simIngest(d, await missing(d, pc), d.clockMs);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    await sell(phone, 'sale-p', 3, 'b1');
    await simIngest(tab, await missing(tab, phone), tab.clockMs);
    tab.shiftId = 'shift-tab';
    await shift(tab);
    await simDispatch(tab, {
      type: 'sale.voided',
      payload: {
        voidId: 'void-tab',
        originalSaleId: 'sale-p',
        reason: 'Wrong item',
        voidedAt: new Date(tab.clockMs).toISOString(),
        shiftId: tab.shiftId,
        lines: [{ movementId: 'mv-void-tab', batchId: 'b1', productId: 'prod-x', qtyBase: 3 }],
      },
    });
    // The PC gets the tablet's chain (its shift and the void) before the phone's (the sale).
    const tabOwn = (await missing(pc, tab)).filter((o) => o.deviceId === 'dev2');
    await simIngest(pc, tabOwn, pc.clockMs);
    const res = await simIngest(pc, await missing(pc, phone), pc.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(pc);
    const sale = await pc.db
      .selectFrom('sales')
      .select('status')
      .where('id', '=', 'sale-p')
      .executeTakeFirst();
    expect(sale?.status).toBe('voided');
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

it('a shift closed and a product removed, delivered before the ops that create them', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    phone.shiftId = 'shift-phone';
    await shift(phone);
    await product(phone, 'prod-new');
    await simIngest(tab, await missing(tab, phone), tab.clockMs);
    // A product with no history is removed (not discontinued).
    expect(
      await simDispatch(tab, {
        type: 'product.removed',
        payload: { productId: 'prod-new', reason: 'Added by mistake' },
      }),
    ).not.toBeNull();
    const closed = await simDispatch(phone, {
      type: 'shift.closed',
      payload: {
        shiftId: 'shift-phone',
        closedAt: new Date(phone.clockMs + 1_000).toISOString(),
        countedCashUgx: 0,
        expectedCashUgx: 0,
      },
    });
    expect(closed).not.toBeNull();
    // The PC gets the tablet's removal first, then the phone's chain.
    const tabOwn = (await missing(pc, tab)).filter((o) => o.deviceId === 'dev2');
    await simIngest(pc, tabOwn, pc.clockMs);
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await expectEqualsRebuild(pc);
    const p = await pc.db
      .selectFrom('products')
      .select('lifecycle')
      .where('id', '=', 'prod-new')
      .executeTakeFirst();
    expect(p?.lifecycle).toBe('removed');
    const s = await pc.db
      .selectFrom('shifts')
      .select('status')
      .where('id', '=', 'shift-phone')
      .executeTakeFirst();
    expect(s?.status).toBe('closed');
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

it('oversell across devices is allowed and shows as negative stock everywhere', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc);
    await receive(pc, 'b1', 5);
    await shift(pc);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    expect(await sell(pc, 'sale-pc', 4, 'b1')).not.toBeNull();
    expect(await sell(phone, 'sale-ph', 3, 'b1')).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    for (const d of [pc, phone]) {
      const lvl = await d.db
        .selectFrom('stock_levels')
        .select('qty_base')
        .where('batch_id', '=', 'b1')
        .executeTakeFirst();
      expect(lvl?.qty_base).toBe(-2);
    }
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('a product discontinued on one device reaches a third before the product itself', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    await product(phone, 'prod-old');
    await receive(phone, 'b-old', 3, 'prod-old'); // history, so it is discontinued, not removed
    await simIngest(tab, await missing(tab, phone), tab.clockMs);
    expect(
      await simDispatch(tab, {
        type: 'product.discontinued',
        payload: { productId: 'prod-old', reason: 'Supplier stopped it' },
      }),
    ).not.toBeNull();
    const tabOwn = (await missing(pc, tab)).filter((o) => o.deviceId === 'dev2');
    await simIngest(pc, tabOwn, pc.clockMs);
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await expectEqualsRebuild(pc);
    const p = await pc.db
      .selectFrom('products')
      .select('lifecycle')
      .where('id', '=', 'prod-old')
      .executeTakeFirst();
    expect(p?.lifecycle).toBe('discontinued');
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

it('the same sale refunded on two devices at once: the earlier refund wins everywhere', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc);
    await receive(pc, 'b1', 50);
    await shift(pc);
    await sell(pc, 'sale-1', 5, 'b1');
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    const refund = (d: SimDevice, id: string) =>
      simDispatch(d, {
        type: 'sale.refunded',
        payload: {
          refundId: id,
          originalSaleId: 'sale-1',
          reason: 'Customer returned it',
          createdAt: new Date(d.clockMs).toISOString(),
          shiftId: d.shiftId,
          lines: [{ movementId: `mv-${id}`, batchId: 'b1', productId: 'prod-x', qtyBase: 5 }],
        },
      });
    phone.clockMs += 5_000;
    expect(await refund(phone, 'ref-phone')).not.toBeNull();
    pc.clockMs += 60_000;
    expect(await refund(pc, 'ref-pc')).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
    await expectEqualsRebuild(pc);
    // Only the phone's (earlier) refund put stock back and paid cash out in the books.
    await expectReversedOnce(pc, {
      status: 'refunded',
      stockBack: 'mv-ref-phone',
      cash: { id: 'ref-phone', kind: 'sale_refund', shift_id: 'shift-phone' },
      loser: 'ref-pc',
    });
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('the same sale voided on two devices at once: the earlier void wins everywhere', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc);
    await receive(pc, 'b1', 50);
    await shift(pc);
    await sell(pc, 'sale-1', 5, 'b1');
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    const voidIt = (d: SimDevice, id: string) =>
      simDispatch(d, {
        type: 'sale.voided',
        payload: {
          voidId: id,
          originalSaleId: 'sale-1',
          reason: 'Wrong item',
          voidedAt: new Date(d.clockMs).toISOString(),
          shiftId: d.shiftId,
          lines: [{ movementId: `mv-${id}`, batchId: 'b1', productId: 'prod-x', qtyBase: 5 }],
        },
      });
    pc.clockMs += 5_000;
    expect(await voidIt(pc, 'void-pc')).not.toBeNull();
    phone.clockMs += 60_000;
    expect(await voidIt(phone, 'void-phone')).not.toBeNull();
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
    await expectEqualsRebuild(phone);
    await expectReversedOnce(phone, {
      status: 'voided',
      stockBack: 'mv-void-pc',
      cash: { id: 'void-pc', kind: 'sale_void', shift_id: pc.shiftId },
      loser: 'void-phone',
    });
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

const barcode = (d: SimDevice, barcodeId: string, productId: string, code: string) =>
  simDispatch(d, {
    type: 'product_barcode.upserted',
    payload: { barcodeId, productId, code, symbology: 'EAN13', unitLevel: 'tab' },
  });

it('a barcode moved to another code while another device claimed the old one (review #84 MUST)', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc, 'prod-1');
    await product(pc, 'prod-2');
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    // Offline from here. PC claims 6001 for bc-pc; the phone claims 6001 for bc-ph (later HLC);
    // then the PC moves bc-pc to 6002, freeing 6001.
    pc.clockMs += 5_000;
    expect(await barcode(pc, 'bc-pc', 'prod-1', '6001000000001')).not.toBeNull();
    phone.clockMs += 20_000;
    expect(await barcode(phone, 'bc-ph', 'prod-2', '6001000000001')).not.toBeNull();
    pc.clockMs += 40_000;
    expect(await barcode(pc, 'bc-pc', 'prod-1', '6001000000002')).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    for (const d of [pc, phone]) await expectEqualsRebuild(d);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('a shelf renamed while another device took its old code (review #84 MUST, shelf)', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    const shelf = (d: SimDevice, id: string, code: string) =>
      simDispatch(d, {
        type: 'location.upserted',
        payload: { locationId: id, fields: { code, name: `Shelf ${id}` } },
      });
    pc.clockMs += 1_000;
    expect(await shelf(pc, 'loc-ph', 'B9')).not.toBeNull();
    // The phone (offline from here) names a shelf A1 at t=10 s; the PC created A1 at t=5 s
    // and renames it to B1 at t=40 s, freeing A1.
    phone.clockMs += 10_000;
    pc.clockMs += 4_000;
    expect(await shelf(pc, 'loc-pc', 'A1')).not.toBeNull();
    expect(await shelf(phone, 'loc-new', 'A1')).not.toBeNull();
    pc.clockMs += 40_000;
    expect(await shelf(pc, 'loc-pc', 'B1')).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    for (const d of [pc, phone]) await expectEqualsRebuild(d);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('a product removed on a third device frees a barcode another claimed meanwhile (review #84 MUST)', async () => {
  const [phone, tab, pc] = await setup(3);
  if (!phone || !tab || !pc) throw new Error('setup');
  try {
    await product(phone, 'prod-p');
    await product(phone, 'prod-q');
    for (const d of [tab, pc]) await simIngest(d, await missing(d, phone), d.clockMs);
    // t1: the phone gives P the code. t2: the PC (not knowing) gives Q the same code.
    // t3: the tablet (not knowing P has a barcode) removes P, which frees the code.
    phone.clockMs = T0 + 100_000;
    pc.clockMs = T0 + 200_000;
    tab.clockMs = T0 + 300_000;
    expect(await barcode(phone, 'bc-p', 'prod-p', '6001000000077')).not.toBeNull();
    expect(await barcode(pc, 'bc-q', 'prod-q', '6001000000077')).not.toBeNull();
    expect(
      await simDispatch(tab, {
        type: 'product.removed',
        payload: { productId: 'prod-p', reason: 'Added by mistake' },
      }),
    ).not.toBeNull();
    // The phone hears from the tablet first, then the PC's claim arrives late.
    await simIngest(
      phone,
      (await missing(phone, tab)).filter((o) => o.deviceId === tab.id),
      phone.clockMs,
    );
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    await expectEqualsRebuild(phone);
    for (const [to, from] of [
      [pc, phone],
      [tab, phone],
      [phone, tab],
      [pc, tab],
      [tab, pc],
    ] as const) {
      await simIngest(to, await missing(to, from), to.clockMs);
    }
    for (const d of [pc, tab]) {
      expect(
        firstDifference(await projectionSnapshot(phone.db), await projectionSnapshot(d.db)),
      ).toBeNull();
    }
    const rows = await phone.db.selectFrom('product_barcodes').select('id').execute();
    expect(rows).toEqual([]);
  } finally {
    await Promise.all([phone, tab, pc].map((d) => d.db.destroy()));
  }
});
it('a refund into a batch and a delivery that adds to it: the cost average is the same everywhere', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc);
    expect(
      await simDispatch(pc, {
        type: 'supplier.upserted',
        payload: { supplierId: 'sup-1', fields: { name: 'Sim Supplies Ltd' } },
      }),
    ).not.toBeNull();
    expect(await grn(pc, 'g1', 'b1', 10, 100, 'INV-1')).not.toBeNull();
    await shift(pc);
    expect(await sell(pc, 'sale-1', 4, 'b1')).not.toBeNull();
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    phone.clockMs += 5_000;
    expect(
      await simDispatch(phone, {
        type: 'sale.refunded',
        payload: {
          refundId: 'ref-1',
          originalSaleId: 'sale-1',
          reason: 'Returned unopened',
          createdAt: new Date(phone.clockMs).toISOString(),
          shiftId: phone.shiftId,
          lines: [{ movementId: 'mv-ref-1', batchId: 'b1', productId: 'prod-x', qtyBase: 4 }],
        },
      }),
    ).not.toBeNull();
    pc.clockMs += 60_000;
    expect(await grn(pc, 'g2', 'b1', 10, 200, 'INV-2')).not.toBeNull();
    const res = await simIngest(pc, await missing(pc, phone), pc.clockMs);
    expect(res.replayed).toBe(true);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
    await expectEqualsRebuild(pc);
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('one barcode given to two products on two devices: no error, the first claim keeps it', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc, 'prod-1');
    await product(pc, 'prod-2');
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    const code = '6009876543210';
    phone.clockMs += 1_000;
    expect(
      await simDispatch(phone, {
        type: 'product_barcode.upserted',
        payload: {
          barcodeId: 'bc-ph',
          productId: 'prod-1',
          code,
          symbology: 'EAN13',
          unitLevel: 'tab',
        },
      }),
    ).not.toBeNull();
    pc.clockMs += 30_000;
    expect(
      await simDispatch(pc, {
        type: 'product_barcode.upserted',
        payload: {
          barcodeId: 'bc-pc',
          productId: 'prod-2',
          code,
          symbology: 'EAN13',
          unitLevel: 'tab',
        },
      }),
    ).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    for (const d of [pc, phone]) {
      const rows = await d.db
        .selectFrom('product_barcodes')
        .select(['id', 'product_id'])
        .where('code', '=', code)
        .execute();
      expect(rows).toEqual([{ id: 'bc-ph', product_id: 'prod-1' }]);
      // The owner is told: the PC's product lost the code.
      const clash = await listSyncConflicts(d.db);
      expect(clash.map((c) => [c.kind, c.code, c.winner_id, c.loser_id])).toEqual([
        ['barcode_code', code, 'bc-ph', 'bc-pc'],
      ]);
      await expectEqualsRebuild(d);
    }
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('two shelves given one code on two devices: no error, the first keeps it', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    const shelf = (d: SimDevice, id: string) =>
      simDispatch(d, {
        type: 'location.upserted',
        payload: { locationId: id, fields: { code: 'A1', name: `Shelf ${id}` } },
      });
    phone.clockMs += 1_000;
    expect(await shelf(phone, 'loc-ph')).not.toBeNull();
    pc.clockMs += 30_000;
    expect(await shelf(pc, 'loc-pc')).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    for (const d of [pc, phone]) {
      const a1 = await d.db.selectFrom('locations').select('id').where('code', '=', 'A1').execute();
      expect(a1).toEqual([{ id: 'loc-ph' }]);
      expect((await listSyncConflicts(d.db)).map((c) => [c.kind, c.winner_id, c.loser_id])).toEqual(
        [['shelf_code', 'loc-ph', 'loc-pc']],
      );
      await expectEqualsRebuild(d);
    }
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('a barcode added on one device while another removes the product: removed wins everywhere', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc, 'prod-typo');
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    phone.clockMs += 1_000;
    expect(
      await simDispatch(phone, {
        type: 'product_barcode.upserted',
        payload: {
          barcodeId: 'bc-typo',
          productId: 'prod-typo',
          code: '6001111111116',
          symbology: 'EAN13',
          unitLevel: 'tab',
        },
      }),
    ).not.toBeNull();
    pc.clockMs += 30_000;
    expect(
      await simDispatch(pc, {
        type: 'product.removed',
        payload: { productId: 'prod-typo', reason: 'Added by mistake' },
      }),
    ).not.toBeNull();
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    for (const d of [pc, phone]) {
      const left = await d.db.selectFrom('product_barcodes').select('id').execute();
      expect(left).toEqual([]);
      await expectEqualsRebuild(d);
    }
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

const raise = (d: SimDevice, tier: number, change: 'new' | 'escalated') =>
  simDispatch(d, {
    type: 'alert.raised',
    payload: {
      alertId: `al-${d.id}-${String(tier)}`,
      dedupeKey: 'low_stock:prod-x',
      kind: 'low_stock',
      change,
      severity: tier > 1 ? 'critical' : 'warning',
      tier,
      productId: 'prod-x',
      batchId: null,
      title: 'Low stock',
      body: `Tier ${String(tier)}`,
      data: {},
      raisedAt: new Date(d.clockMs).toISOString(),
    },
  });

it('an alert resolved on one device while another escalated it: one status everywhere', async () => {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  try {
    await product(pc);
    expect(await raise(pc, 1, 'new')).not.toBeNull();
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    // Offline: the PC escalates at t=20 s, the phone resolves at t=60 s.
    pc.clockMs += 20_000;
    expect(await raise(pc, 2, 'escalated')).not.toBeNull();
    phone.clockMs += 60_000;
    expect(
      await simDispatch(phone, {
        type: 'alert.resolved',
        payload: {
          dedupeKey: 'low_stock:prod-x',
          resolvedAt: new Date(phone.clockMs).toISOString(),
        },
      }),
    ).not.toBeNull();
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    for (const d of [pc, phone]) await expectEqualsRebuild(d);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
    ).toBeNull();
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('a wholesale payment that arrives before the invoice it pays (another device relayed it first)', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    await product(pc);
    await simDispatch(pc, {
      type: 'product_unit.upserted',
      payload: {
        productId: 'prod-x',
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 700,
        splittable: false,
      },
    });
    await receive(pc, 'b1', 50);
    await simDispatch(pc, {
      type: 'customer.upserted',
      payload: { customerId: 'cus-ws', fields: { name: 'Sim Clinic', creditLimitUgx: null } },
    });
    for (const d of [phone, tab]) await simIngest(d, await missing(d, pc), d.clockMs);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    phone.clockMs += 10_000;
    expect(
      await simDispatch(phone, {
        type: 'wholesale.invoice_issued',
        payload: {
          documentId: 'doc-1',
          saleId: 'ws-1',
          number: 'INV-1',
          deliveryNoteNo: 'DN-1',
          customerId: 'cus-ws',
          customerName: 'Sim Clinic',
          cashierId: 'usr-sim',
          shiftId: phone.shiftId,
          subtotalUgx: 1400,
          discountUgx: 0,
          taxUgx: 0,
          totalUgx: 1400,
          createdAt: new Date(phone.clockMs).toISOString(),
          lines: [
            {
              lineId: 'wl-1',
              productId: 'prod-x',
              batchId: 'b1',
              batchNo: 'BN-b1',
              expiryDate: '2029-06-30',
              movementId: 'wm-1',
              unitLevel: 'tab',
              qty: 2,
              qtyBase: 2,
              unitPriceUgx: 700,
              discountUgx: 0,
              costBaseUgx: 100,
            },
          ],
          payments: [],
          creditUgx: 1400,
          dueDate: '2026-12-31',
        },
      }),
    ).not.toBeNull();
    await simIngest(tab, await missing(tab, phone), tab.clockMs);
    tab.clockMs = phone.clockMs + 20_000;
    expect(
      await simDispatch(tab, {
        type: 'wholesale.payment_received',
        payload: {
          paymentId: 'wp-1',
          customerId: 'cus-ws',
          method: 'momo_mtn',
          amountUgx: 1400,
          receivedAt: new Date(tab.clockMs).toISOString(),
          allocations: [{ documentId: 'doc-1', amountUgx: 1400 }],
        },
      }),
    ).not.toBeNull();
    // The PC gets the tablet's payment before the phone's invoice.
    await simIngest(
      pc,
      (await missing(pc, tab)).filter((o) => o.deviceId === 'dev2'),
      pc.clockMs,
    );
    const res = await simIngest(pc, await missing(pc, phone), pc.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(pc);
    const doc = await pc.db
      .selectFrom('sales_documents')
      .select('paid_ugx')
      .where('id', '=', 'doc-1')
      .executeTakeFirstOrThrow();
    expect(doc.paid_ugx).toBe(1400); // the payment is never lost
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

/**
 * Two desks take back the same goods of one invoice line while offline (ADR-031, option B): the
 * goods of both returns stay in quarantine (they physically came back), only the first return in
 * (hlc, id) order credits money, and the later one is a `wholesale_return` conflict.
 */
for (const onAccount of [false, true]) {
  it(`the same invoice line returned on two desks (${onAccount ? 'invoice on account' : 'paid, cash back'}): goods kept, the later return's money skipped`, async () => {
    const [pc, phone] = await setup(2);
    if (!pc || !phone) throw new Error('setup');
    try {
      await product(pc);
      await simDispatch(pc, {
        type: 'product_unit.upserted',
        payload: {
          productId: 'prod-x',
          level: 'tab',
          name: 'Tablet',
          baseQty: 1,
          sellPriceUgx: 700,
          splittable: false,
        },
      });
      await receive(pc, 'b1', 50);
      await simDispatch(pc, {
        type: 'customer.upserted',
        payload: { customerId: 'cus-ws', fields: { name: 'Sim Clinic', creditLimitUgx: null } },
      });
      await shift(pc);
      expect(
        await simDispatch(pc, {
          type: 'wholesale.invoice_issued',
          payload: {
            documentId: 'doc-1',
            saleId: 'ws-1',
            number: 'INV-1',
            deliveryNoteNo: 'DN-1',
            customerId: 'cus-ws',
            customerName: 'Sim Clinic',
            cashierId: 'usr-sim',
            shiftId: pc.shiftId,
            subtotalUgx: 1400,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 1400,
            createdAt: new Date(pc.clockMs).toISOString(),
            lines: [
              {
                lineId: 'wl-1',
                productId: 'prod-x',
                batchId: 'b1',
                batchNo: 'BN-b1',
                expiryDate: '2029-06-30',
                movementId: 'wm-1',
                unitLevel: 'tab',
                qty: 2,
                qtyBase: 2,
                unitPriceUgx: 700,
                discountUgx: 0,
                costBaseUgx: 100,
              },
            ],
            payments: onAccount ? [] : [{ paymentId: 'wp-1', method: 'cash', amountUgx: 1400 }],
            creditUgx: onAccount ? 1400 : 0,
            dueDate: onAccount ? '2026-12-31' : null,
          },
        }),
      ).not.toBeNull();
      await simIngest(phone, await missing(phone, pc), phone.clockMs);
      phone.shiftId = 'shift-phone';
      await shift(phone);
      // Offline, each desk takes both tablets back (the PC first in time).
      const takeBack = (d: SimDevice, id: string) =>
        simDispatch(d, {
          type: 'wholesale.return_posted',
          payload: {
            creditNoteId: id,
            number: `CN-${id}`,
            originalDocumentId: 'doc-1',
            customerId: 'cus-ws',
            reason: 'Damaged in transit',
            createdAt: new Date(d.clockMs).toISOString(),
            // A paid invoice owes nothing: the credit is paid back. On account it reduces the debt.
            cashRefundUgx: onAccount ? 0 : 1400,
            excessHandling: 'pay_back',
            shiftId: d.shiftId,
            lines: [
              {
                lineId: `${id}-l1`,
                originalLineId: 'wl-1',
                quarantineBatchId: `q-${id}`,
                movementId: `qm-${id}`,
                unitLevel: 'tab',
                qty: 2,
                qtyBase: 2,
                creditUgx: 1400,
              },
            ],
          },
        });
      pc.clockMs += 5_000;
      expect(await takeBack(pc, 'cn-pc')).not.toBeNull();
      phone.clockMs += 60_000;
      expect(await takeBack(phone, 'cn-phone')).not.toBeNull();
      await simIngest(phone, await missing(phone, pc), phone.clockMs);
      await simIngest(pc, await missing(pc, phone), pc.clockMs);
      expect(
        firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
      ).toBeNull();
      await expectEqualsRebuild(phone);
      await expectEqualsRebuild(pc);

      const d = phone;
      // Stock: both desks' goods are in quarantine (they came back); the sold batch is unchanged.
      const levels = await d.db
        .selectFrom('stock_levels')
        .select(['batch_id', 'qty_base'])
        .where('batch_id', 'in', ['b1', 'q-cn-pc', 'q-cn-phone'])
        .orderBy('batch_id')
        .execute();
      expect(levels).toEqual([
        { batch_id: 'b1', qty_base: 48 },
        { batch_id: 'q-cn-pc', qty_base: 2 },
        { batch_id: 'q-cn-phone', qty_base: 2 },
      ]);
      // Credit: only the first return credits money; both credit notes keep their numbers.
      const notes = await d.db
        .selectFrom('sales_documents')
        .select(['id', 'number', 'total_ugx'])
        .where('kind', '=', 'credit_note')
        .orderBy('id')
        .execute();
      expect(notes).toEqual([
        { id: 'cn-pc', number: 'CN-cn-pc', total_ugx: 1400 },
        { id: 'cn-phone', number: 'CN-cn-phone', total_ugx: 0 },
      ]);
      const lines = await d.db
        .selectFrom('credit_note_lines')
        .select(['document_id', 'qty_base', 'line_total'])
        .orderBy('document_id')
        .execute();
      expect(lines).toEqual([
        { document_id: 'cn-pc', qty_base: 2, line_total: 1400 },
        { document_id: 'cn-phone', qty_base: 2, line_total: 0 },
      ]);
      const invoice = await d.db
        .selectFrom('sales_documents')
        .select(['credited_ugx', 'status'])
        .where('id', '=', 'doc-1')
        .executeTakeFirstOrThrow();
      expect(invoice).toEqual({ credited_ugx: onAccount ? 1400 : 0, status: 'paid' });
      const ledger = await d.db
        .selectFrom('customer_ledger')
        .select(['doc_id', 'kind', 'debit', 'credit'])
        .where('kind', 'in', ['credit_note', 'refund'])
        .orderBy('id')
        .execute();
      expect(ledger).toEqual([
        { doc_id: 'cn-pc', kind: 'credit_note', debit: 0, credit: 1400 },
        ...(onAccount ? [] : [{ doc_id: 'cn-pc', kind: 'refund', debit: 1400, credit: 0 }]),
      ]);
      // Cash: paid out of a drawer once in the books.
      const cash = await d.db
        .selectFrom('wholesale_cash_refunds')
        .select(['credit_note_id', 'shift_id', 'amount_ugx'])
        .execute();
      expect(cash).toEqual(
        onAccount ? [] : [{ credit_note_id: 'cn-pc', shift_id: pc.shiftId, amount_ugx: 1400 }],
      );
      // The owner is told, on every device.
      const clash = await listSyncConflicts(d.db);
      expect(clash.map((c) => [c.kind, c.code, c.winner_id, c.loser_id, c.device_id])).toEqual([
        ['wholesale_return', 'doc-1', 'cn-pc', 'cn-phone', 'dev1'],
      ]);
    } finally {
      await Promise.all([pc, phone].map((d) => d.db.destroy()));
    }
  });
}

it('two devices queue the same message (one dedupe key): the earlier one is kept everywhere', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    const queue = (d: SimDevice, id: string) =>
      simDispatch(d, {
        type: 'outbox.queued',
        payload: {
          outboxId: id,
          userId: 'usr-sim',
          channel: 'sms',
          toAddress: '+256700000000',
          kind: 'alert',
          dedupeKey: 'alert:low_stock:prod-x:sms',
          alertIds: ['al-1'],
          notBefore: new Date(d.clockMs).toISOString(),
          createdAt: new Date(d.clockMs).toISOString(),
        },
      });
    phone.clockMs += 10_000;
    expect(await queue(phone, 'ob-phone')).not.toBeNull();
    tab.clockMs += 20_000;
    expect(await queue(tab, 'ob-tab')).not.toBeNull();
    await simIngest(pc, await missing(pc, tab), pc.clockMs);
    const res = await simIngest(pc, await missing(pc, phone), pc.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(pc);
    const kept = await pc.db.selectFrom('notification_outbox').select('id').execute();
    expect(kept).toEqual([{ id: 'ob-phone' }]);
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

for (const twice of [false, true]) {
  it(`a pharmacist's duty ended on another device${twice ? ' twice' : ''}, arriving before its start`, async () => {
    const [pc, phone, tab] = await setup(3);
    if (!pc || !phone || !tab) throw new Error('setup');
    try {
      const ends = new Map<SimDevice, string>();
      const end = (d: SimDevice) => {
        ends.set(d, new Date(d.clockMs).toISOString());
        return simDispatch(d, {
          type: 'duty.ended',
          payload: { dutyId: 'duty-1', endedAt: ends.get(d) as string },
        });
      };
      const fast = { N: 2 ** 10, r: 8, p: 1 };
      // An owner (the first user), who adds the pharmacist and switches duty tracking on.
      for (const [userId, role] of [
        ['usr-owner', 'owner'],
        ['usr-pharm', 'pharmacist'],
      ] as const) {
        expect(
          await simDispatch(pc, {
            type: 'user.created',
            payload: await buildUserCreatedPayload(
              {
                userId,
                displayName: `Sim ${role}`,
                role,
                pin: '1234',
                password: 'password-123',
                createdAt: new Date(pc.clockMs).toISOString(),
              },
              { pin: fast, password: fast },
            ),
          }),
        ).not.toBeNull();
        pc.actorUserId = 'usr-owner';
      }
      expect(
        await simDispatch(pc, {
          type: 'setting.changed',
          payload: { key: 'compliance.pharmacistOnDuty', value: 'warn' },
        }),
      ).not.toBeNull();
      for (const d of [pc, phone, tab]) d.actorUserId = 'usr-pharm';
      for (const d of [phone, tab]) await simIngest(d, await missing(d, pc), d.clockMs);
      phone.clockMs += 10_000;
      await simDispatch(phone, {
        type: 'duty.started',
        payload: {
          dutyId: 'duty-1',
          userId: 'usr-pharm',
          startedAt: new Date(phone.clockMs).toISOString(),
        },
      });
      await simIngest(tab, await missing(tab, phone), tab.clockMs);
      if (twice) {
        await simIngest(pc, await missing(pc, phone), pc.clockMs);
        pc.clockMs = phone.clockMs + 30_000;
        expect(await end(pc)).not.toBeNull();
      }
      tab.clockMs = phone.clockMs + 60_000;
      expect(await end(tab)).not.toBeNull();
      const target = twice ? phone : pc;
      // The other device hears of the tablet's end before the start (or before the PC's end).
      await simIngest(
        target,
        (await missing(target, tab)).filter((o) => o.deviceId === 'dev2'),
        target.clockMs,
      );
      for (const from of [phone, pc]) {
        if (from !== target) await simIngest(target, await missing(target, from), target.clockMs);
      }
      await expectEqualsRebuild(target);
      const row = await target.db
        .selectFrom('duty_sessions')
        .select('ended_at')
        .where('id', '=', 'duty-1')
        .executeTakeFirstOrThrow();
      expect(row.ended_at).toBe(ends.get(twice ? pc : tab)); // the earlier end wins
    } finally {
      await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
    }
  });
}

it('a patient edit that arrives before the patient was created (another device relayed it first)', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    expect(
      await simDispatch(pc, {
        type: 'patient.upserted',
        payload: {
          patientId: 'pat-1',
          createdAt: new Date(pc.clockMs).toISOString(),
          fields: { name: 'Sim Patient Auma', phone: '+256700000002' },
        },
      }),
    ).not.toBeNull();
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    phone.clockMs += 30_000;
    expect(
      await simDispatch(phone, {
        type: 'patient.upserted',
        payload: { patientId: 'pat-1', fields: { address: 'Sim Road 2' } },
      }),
    ).not.toBeNull();
    // The tablet hears from the phone before the PC.
    await simIngest(
      tab,
      (await missing(tab, phone)).filter((o) => o.deviceId === 'dev1'),
      tab.clockMs,
    );
    const res = await simIngest(tab, await missing(tab, pc), tab.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(tab);
    const row = await tab.db
      .selectFrom('patients')
      .select(['name', 'address', 'created_by'])
      .where('id', '=', 'pat-1')
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ name: 'Sim Patient Auma', address: 'Sim Road 2', created_by: 'usr-sim' });
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

/**
 * Two devices with an owner and a dispenser (made-up), and `prod-x` (class `cls`, pack `tab` at
 * UGX 500) on both. The PC acts as the owner, the phone as the dispenser.
 */
async function ownerAndDispenser(cls: 'OTC' | 'Unclassified'): Promise<[SimDevice, SimDevice]> {
  const [pc, phone] = await setup(2);
  if (!pc || !phone) throw new Error('setup');
  const fast = { N: 2 ** 10, r: 8, p: 1 };
  for (const [userId, role] of [
    ['usr-owner', 'owner'],
    ['usr-disp', 'dispenser'],
  ] as const) {
    expect(
      await simDispatch(pc, {
        type: 'user.created',
        payload: await buildUserCreatedPayload(
          {
            userId,
            displayName: `Sim ${role}`,
            role,
            pin: '1234',
            password: role === 'owner' ? 'password-123' : null,
            createdAt: new Date(pc.clockMs).toISOString(),
          },
          { pin: fast, password: fast },
        ),
      }),
    ).not.toBeNull();
    pc.actorUserId = 'usr-owner';
  }
  await product(pc);
  if (cls !== 'OTC') {
    await simDispatch(pc, {
      type: 'product.upserted',
      payload: { productId: 'prod-x', fields: { regClass: cls } },
    });
  }
  await simIngest(phone, await missing(phone, pc), phone.clockMs);
  phone.actorUserId = 'usr-disp';
  return [pc, phone];
}

/** The not-applied changes listed on a device, as [op type, author]. */
async function notPermitted(d: SimDevice): Promise<string[][]> {
  return (await listSyncConflicts(d.db))
    .filter((c) => c.kind === 'not_permitted')
    .map((c) => [c.code, c.winner_id]);
}

it("a class given on one device, and another device's class change that arrives first", async () => {
  const [pc, phone] = await ownerAndDispenser('Unclassified');
  try {
    // The owner sets the class first; the dispenser, not seeing it yet, gives the medicine a class.
    pc.clockMs += 10_000;
    expect(
      await simDispatch(pc, {
        type: 'product.upserted',
        payload: { productId: 'prod-x', fields: { regClass: 'ClassB' } },
      }),
    ).not.toBeNull();
    phone.clockMs += 60_000;
    expect(
      await simDispatch(phone, {
        type: 'product.upserted',
        payload: { productId: 'prod-x', fields: { regClass: 'OTC' } },
      }),
    ).not.toBeNull();
    // The phone hears of the owner's earlier change after its own.
    const res = await simIngest(phone, await missing(phone, pc), phone.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(phone);
    const row = await phone.db
      .selectFrom('products')
      .select('reg_class')
      .where('id', '=', 'prod-x')
      .executeTakeFirstOrThrow();
    expect(row.reg_class).toBe('ClassB');
    expect(await notPermitted(phone)).toEqual([['product.upserted', 'usr-disp']]);
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('a pack priced on one device, and the same pack priced on another that arrives first', async () => {
  const [pc, phone] = await ownerAndDispenser('OTC');
  try {
    const strip = (price: number) => ({
      type: 'product_unit.upserted' as const,
      payload: {
        productId: 'prod-x',
        level: 'strip',
        name: 'Strip',
        baseQty: 10,
        sellPriceUgx: price,
        splittable: true,
      },
    });
    // The owner adds the strip first; the dispenser, not seeing it yet, adds it at another price.
    pc.clockMs += 10_000;
    expect(await simDispatch(pc, strip(5_000))).not.toBeNull();
    phone.clockMs += 60_000;
    expect(await simDispatch(phone, strip(4_500))).not.toBeNull();
    const res = await simIngest(phone, await missing(phone, pc), phone.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(phone);
    const row = await phone.db
      .selectFrom('product_units')
      .select('sell_price')
      .where('product_id', '=', 'prod-x')
      .where('level', '=', 'strip')
      .executeTakeFirstOrThrow();
    expect(row.sell_price).toBe(5_000);
    expect(await notPermitted(phone)).toEqual([['product_unit.upserted', 'usr-disp']]);
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it("a barcode moved on one device, and another device's class change that arrives late", async () => {
  const [pc, phone] = await ownerAndDispenser('OTC');
  try {
    const tag = (productId: string) => ({
      type: 'product_barcode.upserted' as const,
      payload: {
        barcodeId: 'bc-1',
        productId,
        code: '6001234567890',
        symbology: 'EAN13' as const,
        unitLevel: 'tab',
      },
    });
    await simDispatch(pc, {
      type: 'product.upserted',
      payload: { productId: 'prod-y', fields: { brandName: 'Sim Ibuprofen 200', regClass: 'OTC' } },
    });
    expect(await simDispatch(pc, tag('prod-x'))).not.toBeNull();
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    // The owner makes prod-y prescription-only; the dispenser, not seeing it yet, moves the barcode
    // from prod-x to prod-y (both over the counter on the phone).
    pc.clockMs += 10_000;
    expect(
      await simDispatch(pc, {
        type: 'product.upserted',
        payload: { productId: 'prod-y', fields: { regClass: 'ClassB' } },
      }),
    ).not.toBeNull();
    phone.clockMs += 60_000;
    expect(await simDispatch(phone, tag('prod-y'))).not.toBeNull();
    const res = await simIngest(phone, await missing(phone, pc), phone.clockMs);
    expect(res.replayed).toBe(true);
    await expectEqualsRebuild(phone);
    const row = await phone.db
      .selectFrom('product_barcodes')
      .select('product_id')
      .where('id', '=', 'bc-1')
      .executeTakeFirstOrThrow();
    expect(row.product_id).toBe('prod-x');
    expect(await notPermitted(phone)).toEqual([['product_barcode.upserted', 'usr-disp']]);
  } finally {
    await Promise.all([pc, phone].map((d) => d.db.destroy()));
  }
});

it('one receipt number on sales from two devices: the earlier sale keeps it everywhere', async () => {
  const [pc, phone, tab] = await setup(3);
  if (!pc || !phone || !tab) throw new Error('setup');
  try {
    await product(pc);
    await receive(pc, 'b1', 50);
    await simIngest(phone, await missing(phone, pc), phone.clockMs);
    await simIngest(tab, await missing(tab, pc), tab.clockMs);
    await shift(pc);
    phone.shiftId = 'shift-phone';
    await shift(phone);
    phone.clockMs += 5_000;
    expect(await sell(phone, 'sale-phone', 2, 'b1', 'RCP-SIM-000001')).not.toBeNull();
    pc.clockMs += 60_000;
    expect(await sell(pc, 'sale-pc', 3, 'b1', 'RCP-SIM-000001')).not.toBeNull();
    // The tablet hears from the PC first, then gets the phone's earlier sale.
    await simIngest(tab, await missing(tab, pc), tab.clockMs);
    expect((await simIngest(tab, await missing(tab, phone), tab.clockMs)).replayed).toBe(true);
    await simIngest(pc, await missing(pc, phone), pc.clockMs);
    await expectEqualsRebuild(tab);
    await expectEqualsRebuild(pc);
    expect(
      firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(tab.db)),
    ).toBeNull();
    const sales = await tab.db.selectFrom('sales').select(['id', 'number']).orderBy('id').execute();
    expect(sales).toEqual([
      { id: 'sale-pc', number: 'RCP-SIM-000001 (sale-pc)' },
      { id: 'sale-phone', number: 'RCP-SIM-000001' },
    ]);
    // Both sales count: stock went out for each.
    const lvl = await tab.db
      .selectFrom('stock_levels')
      .select('qty_base')
      .where('batch_id', '=', 'b1')
      .executeTakeFirst();
    expect(lvl?.qty_base).toBe(45);
    const clash = await listSyncConflicts(tab.db);
    expect(clash.map((c) => [c.kind, c.code, c.winner_id, c.loser_id])).toEqual([
      ['sale_number', 'RCP-SIM-000001', 'sale-phone', 'sale-pc'],
    ]);
  } finally {
    await Promise.all([pc, phone, tab].map((d) => d.db.destroy()));
  }
});

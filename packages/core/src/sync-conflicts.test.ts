/**
 * The concrete conflicts behind ADR-024's order rules, one test each. Each delivers ops in an order
 * that differs from the canonical (hlc, id) order and checks the result equals a rebuild.
 *
 * Negative controls, checked by hand when the footprints in sync-order.ts were written (ADR-024
 * lists them): weakening a footprint that a test here relies on (an `rw` to `add`, a `need` to
 * `add`, or dropping a key) makes that test fail.
 */
import { describe, expect, it } from 'vitest';
import type { Op } from './ops.js';
import { rebuildProjections } from './projections.js';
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

async function sell(d: SimDevice, saleId: string, qty: number, batchId: string | null) {
  return simDispatch(d, {
    type: 'sale.completed',
    payload: {
      saleId,
      number: `RCP-${saleId}`,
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

async function setup(n: number): Promise<SimDevice[]> {
  const ds: SimDevice[] = [];
  for (let i = 0; i < n; i += 1) ds.push(await newSimDevice(`dev${String(i)}`, T0 + i * 7));
  return ds;
}

describe('sync conflicts converge (ADR-024)', () => {
  it('a no-stock sale and two concurrent deliveries: the earlier delivery covers it everywhere', async () => {
    const [pc, phone, tab] = await setup(3);
    if (!pc || !phone || !tab) throw new Error('setup');
    try {
      await product(pc);
      await shift(pc);
      await sell(pc, 'sale-neg', 4, null); // sold with no stock on record
      for (const d of [phone, tab]) await d.bus.ingestRemoteOps(await missing(d, pc), d.clockMs);
      // Phone and tablet each receive a delivery while offline (phone first in time).
      phone.clockMs += 10_000;
      await receive(phone, 'b-phone', 10);
      tab.clockMs += 20_000;
      await receive(tab, 'b-tab', 10);
      // The PC hears from the tablet first, then the phone (the later-arriving one sorts first).
      await pc.bus.ingestRemoteOps(await missing(pc, tab), pc.clockMs);
      const res = await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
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
        await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
        await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
        await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
        expect(
          firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
        ).toBeNull();
        await expectEqualsRebuild(phone);
        await expectEqualsRebuild(pc);
        const sale = await phone.db
          .selectFrom('sales')
          .select('status')
          .where('id', '=', 'sale-1')
          .executeTakeFirst();
        // Today's rule: a refund only applies to a completed sale, a void applies after a refund too.
        expect(sale?.status).toBe('voided');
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
      for (const d of [phone, tab]) await d.bus.ingestRemoteOps(await missing(d, pc), d.clockMs);
      phone.shiftId = 'shift-phone';
      await shift(phone);
      await sell(phone, 'sale-p', 3, 'b1');
      await tab.bus.ingestRemoteOps(await missing(tab, phone), tab.clockMs);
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
      await pc.bus.ingestRemoteOps(tabOwn, pc.clockMs);
      const res = await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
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
      await tab.bus.ingestRemoteOps(await missing(tab, phone), tab.clockMs);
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
      await pc.bus.ingestRemoteOps(tabOwn, pc.clockMs);
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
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
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
      phone.shiftId = 'shift-phone';
      await shift(phone);
      expect(await sell(pc, 'sale-pc', 4, 'b1')).not.toBeNull();
      expect(await sell(phone, 'sale-ph', 3, 'b1')).not.toBeNull();
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
      await tab.bus.ingestRemoteOps(await missing(tab, phone), tab.clockMs);
      expect(
        await simDispatch(tab, {
          type: 'product.discontinued',
          payload: { productId: 'prod-old', reason: 'Supplier stopped it' },
        }),
      ).not.toBeNull();
      const tabOwn = (await missing(pc, tab)).filter((o) => o.deviceId === 'dev2');
      await pc.bus.ingestRemoteOps(tabOwn, pc.clockMs);
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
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
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
      expect(
        firstDifference(await projectionSnapshot(pc.db), await projectionSnapshot(phone.db)),
      ).toBeNull();
      await expectEqualsRebuild(pc);
      // Only the phone's (earlier) refund put stock back.
      const back = await pc.db
        .selectFrom('stock_movements')
        .select('id')
        .where('ref_type', '=', 'sale_refund')
        .execute();
      expect(back.map((m) => m.id)).toEqual(['mv-ref-phone']);
    } finally {
      await Promise.all([pc, phone].map((d) => d.db.destroy()));
    }
  });
});

describe('document numbers across devices (ADR-024)', () => {
  it('two devices whose ids end alike get separate receipt series once they have synced', async () => {
    const { nextDocumentNumber } = await import('./pos-rules.js');
    const a = await newSimDevice('dev-web-aaaa1234', T0);
    const b = await newSimDevice('dev-web-bbbb1234', T0 + 3);
    try {
      await product(a);
      expect(await nextDocumentNumber(a.db, 'RCP', a.id)).toBe('RCP-1234-000001');
      await product(b, 'prod-y');
      await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
      await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
      expect(await nextDocumentNumber(a.db, 'RCP', a.id)).toBe('RCP-AAAA1234-000001');
      expect(await nextDocumentNumber(b.db, 'RCP', b.id)).toBe('RCP-BBBB1234-000001');
    } finally {
      await Promise.all([a.db.destroy(), b.db.destroy()]);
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
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
      const res = await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      expect(res.replayed).toBe(true);
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
      for (const d of [pc, phone]) {
        const rows = await d.db
          .selectFrom('product_barcodes')
          .select(['id', 'product_id'])
          .where('code', '=', code)
          .execute();
        expect(rows).toEqual([{ id: 'bc-ph', product_id: 'prod-1' }]);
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
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
      for (const d of [pc, phone]) {
        const a1 = await d.db
          .selectFrom('locations')
          .select('id')
          .where('code', '=', 'A1')
          .execute();
        expect(a1).toEqual([{ id: 'loc-ph' }]);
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
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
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
      await pc.bus.ingestRemoteOps(await missing(pc, phone), pc.clockMs);
      await phone.bus.ingestRemoteOps(await missing(phone, pc), phone.clockMs);
      for (const d of [pc, phone]) {
        const left = await d.db.selectFrom('product_barcodes').select('id').execute();
        expect(left).toEqual([]);
        await expectEqualsRebuild(d);
      }
    } finally {
      await Promise.all([pc, phone].map((d) => d.db.destroy()));
    }
  });
});

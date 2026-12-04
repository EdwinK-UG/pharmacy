/**
 * Test-only: the randomised multi-device simulation behind sync-convergence.test.ts and the
 * negative controls (sync-controls.test.ts).
 *
 * Convergence under sync (ADR-025): devices that write concurrently while offline and then
 * exchange ops in ANY order (each device's own chain in order) end with identical projections,
 * equal to a rebuild from the ops in (hlc, id) order. Randomised with a fixed seed list, so a
 * failure names the seed that reproduces it.
 */
import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { expect } from 'vitest';
import type { Op } from './ops.js';
import { rebuildProjections, verifyLedgerIntegrity } from './projections.js';
import {
  allOps,
  firstDifference,
  newSimDevice,
  pick,
  projectionSnapshot,
  rng,
  simDispatch,
  type SimDevice,
} from './sync-sim.testkit.js';

const START_MS = Date.UTC(2026, 10, 1, 6, 0, 0);
const PRODUCTS = ['prod-a', 'prod-b', 'prod-c'];

async function seedCatalogue(d: SimDevice): Promise<void> {
  await simDispatch(d, {
    type: 'customer.upserted',
    payload: { customerId: 'cus-ws', fields: { name: 'Sim Clinic', creditLimitUgx: null } },
  });
  await simDispatch(d, {
    type: 'batch.received',
    payload: {
      batchId: 'b-near',
      productId: 'prod-a',
      batchNo: 'BN-NEAR',
      expiryDate: '2026-12-20',
      costPerBaseUnit: 120,
      receivedAt: new Date(d.clockMs).toISOString(),
      qtyBase: 40,
      movementId: 'm-near',
    },
  });
  await simDispatch(d, {
    type: 'price_list.upserted',
    payload: { priceListId: 'pl-sim', fields: { name: 'Sim wholesale', kind: 'wholesale' } },
  });
  await simDispatch(d, {
    type: 'supplier.upserted',
    payload: { supplierId: 'sup-sim', fields: { name: 'Sim Supplies Ltd' } },
  });
  for (const p of PRODUCTS) {
    await simDispatch(d, {
      type: 'product.upserted',
      payload: { productId: p, fields: { brandName: `Sim ${p}`, regClass: 'OTC' } },
    });
    await simDispatch(d, {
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
  }
}

async function openShift(d: SimDevice): Promise<void> {
  d.seqCounter += 1;
  d.shiftId = `shift-${d.id}-${String(d.seqCounter)}`;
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

/** One random business action on device `d` (a guard may refuse it, which is fine). */
type Profile = 'mixed' | 'counter' | 'skewed' | 'day' | 'patients';

/**
 * `counter`: a normal day at the till: sales from known batches, price and product edits, stock
 * adjustments, batch status. Every one of these is order-free, so it exercises the in-place path.
 * `mixed`: everything, including no-stock sales, voids, refunds, deliveries and product removal.
 */
async function randomAction(d: SimDevice, r: () => number, profile: Profile): Promise<void> {
  const n = () => {
    d.seqCounter += 1;
    return `${d.id}-${String(d.seqCounter)}`;
  };
  const productId = pick(r, PRODUCTS);
  const at = () => new Date(d.clockMs).toISOString();
  if (profile === 'day') {
    // A trading day (review #84): mostly sales from batches, every device's alert cycle, now and
    // then a delivery, a wholesale invoice, a price change, a no-stock sale or a void.
    const k = r();
    if (k < 0.12) return everydayAction(d, r, n, productId, at);
    if (k < 0.14) return rareAction(d, r, n, productId, at);
  } else if (profile === 'patients' && r() < 0.35) {
    await patientAction(d, r, n, at);
    return;
  } else if (profile !== 'counter' && r() < 0.2) {
    await rareAction(d, r, n, productId, at);
    return;
  }
  const roll =
    profile === 'day'
      ? pick(
          r,
          [0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.35, 0.05, 0.12, 0.25, 0.64, 0.735],
        )
      : profile !== 'counter'
        ? r()
        : pick(r, [0.05, 0.12, 0.35, 0.45, 0.55, 0.735, 0.76, 0.8, 0.82, 0.87]);
  if (roll < 0.1) {
    await simDispatch(d, {
      type: 'product.upserted',
      payload: {
        productId,
        fields:
          r() < 0.5
            ? { brandName: `Sim ${productId} ${n()}` }
            : { dosageForm: pick(r, ['tablet', 'capsule', 'syrup']), vatCode: pick(r, ['A', 'B']) },
      },
    });
  } else if (roll < 0.17) {
    await simDispatch(d, {
      type: 'product_unit.upserted',
      payload: {
        productId,
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 100 * Math.floor(1 + r() * 20),
        splittable: false,
      },
    });
  } else if (roll < 0.3) {
    const id = n();
    await simDispatch(d, {
      type: 'batch.received',
      payload: {
        batchId: `b-${id}`,
        productId,
        batchNo: `BN-${id}`,
        expiryDate: pick(r, ['2028-01-31', '2028-06-30', '2029-03-31']),
        costPerBaseUnit: 100 + Math.floor(r() * 300),
        receivedAt: at(),
        qtyBase: 5 + Math.floor(r() * 40),
        movementId: `m-rcv-${id}`,
      },
    });
  } else if (roll < 0.6) {
    // A sale: from a batch this device knows, or with no batch (the negative-stock path, Q06).
    const batches = await d.db
      .selectFrom('batches')
      .select(['id', 'product_id'])
      .where('product_id', '=', productId)
      .execute();
    if (profile === 'counter' && batches.length === 0) return;
    const useBatch =
      batches.length > 0 && (profile === 'counter' || r() < (profile === 'day' ? 0.95 : 0.6));
    const qty = 1 + Math.floor(r() * 8);
    const price = 500;
    const id = n();
    await simDispatch(d, {
      type: 'sale.completed',
      payload: {
        saleId: `s-${id}`,
        number: `RCP-${d.id}-${id}`,
        channel: 'retail',
        cashierId: 'usr-sim',
        shiftId: d.shiftId,
        subtotalUgx: qty * price,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: qty * price,
        roundingUgx: 0,
        createdAt: at(),
        lines: [
          {
            lineId: `sl-${id}`,
            productId,
            batchId: useBatch ? pick(r, batches).id : null,
            movementId: `m-sale-${id}`,
            unitLevel: 'tab',
            qty,
            qtyBase: qty,
            unitPriceUgx: price,
            discountUgx: 0,
            costBaseUgx: 150,
          },
        ],
        payments: [{ paymentId: `p-${id}`, method: 'cash', amountUgx: qty * price }],
      },
    });
  } else if (roll < 0.68) {
    // Void one of this device's own completed sales.
    const sales = await d.db
      .selectFrom('sales')
      .select(['id'])
      .where('status', '=', 'completed')
      .execute();
    if (sales.length === 0) return;
    const sale = pick(r, sales);
    const lines = await d.db
      .selectFrom('sale_lines')
      .select(['product_id', 'batch_id', 'qty_base', 'movement_id'])
      .where('sale_id', '=', sale.id)
      .execute();
    const id = n();
    await simDispatch(d, {
      type: 'sale.voided',
      payload: {
        voidId: `v-${id}`,
        originalSaleId: sale.id,
        reason: 'Wrong item',
        voidedAt: at(),
        shiftId: d.shiftId,
        lines: lines.map((l, i) => ({
          movementId: `m-void-${id}-${String(i)}`,
          ...(l.movement_id ? { originalMovementId: l.movement_id } : {}),
          batchId: l.batch_id,
          productId: l.product_id,
          qtyBase: l.qty_base,
        })),
      },
    });
  } else if (roll < 0.71) {
    // Refund a sale this device sees (lines with a batch only, as the till does).
    const sales = await d.db
      .selectFrom('sales')
      .select(['id'])
      .where('status', '=', 'completed')
      .execute();
    if (sales.length === 0) return;
    const sale = pick(r, sales);
    const lines = await d.db
      .selectFrom('sale_lines')
      .select(['product_id', 'batch_id', 'qty_base'])
      .where('sale_id', '=', sale.id)
      .where('batch_id', 'is not', null)
      .execute();
    if (lines.length === 0) return;
    const id = n();
    await simDispatch(d, {
      type: 'sale.refunded',
      payload: {
        refundId: `rf-${id}`,
        originalSaleId: sale.id,
        reason: 'Returned unopened',
        createdAt: at(),
        shiftId: d.shiftId,
        lines: lines.map((l, i) => ({
          movementId: `m-ref-${id}-${String(i)}`,
          batchId: l.batch_id as string,
          productId: l.product_id,
          qtyBase: l.qty_base,
        })),
      },
    });
  } else if (roll < 0.73) {
    // Barcodes compete: a few rows, any product, codes from one small shared pool, and rows are
    // re-pointed (which frees their old code).
    await simDispatch(d, {
      type: 'product_barcode.upserted',
      payload: {
        barcodeId: pick(r, ['bc-1', 'bc-2', 'bc-3']),
        productId,
        code: pick(r, ['6001000000001', '6001000000002', '6001000000003']),
        symbology: 'EAN13',
        unitLevel: 'tab',
      },
    });
  } else if (roll < 0.74) {
    const batches = await d.db.selectFrom('batches').select(['id', 'product_id']).execute();
    if (batches.length === 0) return;
    const b = pick(r, batches);
    await simDispatch(d, {
      type: 'stock.moved',
      payload: {
        movementId: `m-adj-${n()}`,
        batchId: b.id,
        productId: b.product_id,
        qtyBase: r() < 0.5 ? -1 : 2,
        movementType: 'adjust',
        reason: 'Count correction',
      },
    });
  } else if (roll < 0.79) {
    const batches = await d.db.selectFrom('batches').select(['id']).execute();
    if (batches.length === 0) return;
    await simDispatch(d, {
      type: 'batch.status_changed',
      payload: {
        batchId: pick(r, batches).id,
        status: pick(r, ['available', 'quarantined']),
        reason: 'Check',
      },
    });
  } else if (roll < 0.85) {
    await simDispatch(d, {
      type: 'customer.upserted',
      payload: {
        customerId: pick(r, ['cus-1', 'cus-2']),
        createdAt: at(),
        fields:
          r() < 0.5
            ? { name: `Sim Clinic ${n()}` }
            : { phone: `0700${String(Math.floor(r() * 1e6)).padStart(6, '0')}` },
      },
    });
  } else if (roll < 0.9) {
    await simDispatch(d, {
      type: 'setting.changed',
      payload: { key: 'security.autoLockMinutes', value: 1 + Math.floor(r() * 30) },
    });
  } else if (roll < 0.94) {
    const k = r();
    await simDispatch(d, {
      type: k < 0.45 ? 'product.discontinued' : k < 0.9 ? 'product.reactivated' : 'product.removed',
      payload: { productId, reason: 'Supplier change' },
    });
  } else {
    // Close the shift and open a new one.
    await simDispatch(d, {
      type: 'shift.closed',
      payload: {
        shiftId: d.shiftId,
        closedAt: at(),
        countedCashUgx: 0,
        expectedCashUgx: 0,
      },
    });
    await openShift(d);
  }
}

/**
 * What every device writes in a normal day besides sales (review #84: these were all `global`):
 * alerts raised on each device's own cycle (same keys), resolved, dismissed and read; expiry
 * answers; backups; price lists; wholesale invoices on account and payments against them.
 */
async function everydayAction(
  d: SimDevice,
  r: () => number,
  n: () => string,
  productId: string,
  at: () => string,
): Promise<void> {
  const k = r();
  const dedupeKey = pick(r, ['low_stock:prod-a', 'low_stock:prod-b', 'expiry:b-x']);
  if (k < 0.3) {
    const tier = pick(r, [1, 1, 2, 3]);
    await simDispatch(d, {
      type: 'alert.raised',
      payload: {
        alertId: `al-${n()}`,
        dedupeKey,
        kind: 'low_stock',
        change: r() < 0.15 ? 'downgraded' : tier > 1 ? 'escalated' : 'new',
        severity: tier > 2 ? 'critical' : 'warning',
        tier,
        productId,
        batchId: null,
        title: 'Low stock',
        body: `Tier ${String(tier)}`,
        data: { onHand: Math.floor(r() * 10) },
        raisedAt: at(),
      },
    });
  } else if (k < 0.4) {
    await simDispatch(d, {
      type: r() < 0.5 ? 'alert.resolved' : 'alert.dismissed',
      payload: { dedupeKey, resolvedAt: at(), dismissedAt: at(), userId: 'usr-sim' } as never,
    });
  } else if (k < 0.5) {
    const ids = await d.db.selectFrom('alerts').select('id').execute();
    if (ids.length === 0) return;
    await simDispatch(d, {
      type: 'alert.read',
      payload: { alertIds: [pick(r, ids).id], userId: 'usr-sim', readAt: at() },
    });
  } else if (k < 0.6) {
    await simDispatch(d, {
      type: 'expiry.acknowledged',
      payload: {
        batchId: 'b-near',
        tier: pick(r, ['watch', 'soon', 'urgent']),
        action: 'leave_on_shelf',
        acknowledgedAt: at(),
      } as never,
    });
  } else if (k < 0.68) {
    await simDispatch(d, {
      type: 'backup.completed',
      payload: {
        backupId: `bk-${n()}`,
        destination: pick(r, ['file', 'gdrive']),
        at: at(),
        bytes: 1000,
        opCount: 10,
        contentDigest: `sha256:${'a'.repeat(64)}`,
      },
    });
  } else if (k < 0.76) {
    await simDispatch(d, {
      type: 'price_list_item.set',
      payload: {
        priceListId: 'pl-sim',
        productId,
        unitLevel: 'tab',
        minQty: pick(r, [1, 10]),
        priceUgx: r() < 0.2 ? null : 100 * (3 + Math.floor(r() * 5)),
      },
    });
  } else if (k < 0.9) {
    const batches = await d.db
      .selectFrom('batches')
      .select(['id', 'product_id', 'batch_no', 'expiry_date'])
      .execute();
    if (batches.length === 0) return;
    const b = pick(r, batches);
    const id = n();
    const qty = 1 + Math.floor(r() * 3);
    await simDispatch(d, {
      type: 'wholesale.invoice_issued',
      payload: {
        documentId: `doc-${id}`,
        saleId: `ws-${id}`,
        number: `INV-${id}`,
        deliveryNoteNo: `DN-${id}`,
        customerId: 'cus-ws',
        customerName: 'Sim Clinic',
        cashierId: 'usr-sim',
        shiftId: d.shiftId,
        subtotalUgx: qty * 700,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: qty * 700,
        createdAt: at(),
        lines: [
          {
            lineId: `wl-${id}`,
            productId: b.product_id,
            batchId: b.id,
            batchNo: b.batch_no,
            expiryDate: b.expiry_date,
            movementId: `wm-${id}`,
            unitLevel: 'tab',
            qty,
            qtyBase: qty,
            unitPriceUgx: 700,
            discountUgx: 0,
            costBaseUgx: 150,
          },
        ],
        payments: [],
        creditUgx: qty * 700,
        dueDate: '2026-12-31',
      },
    });
  } else {
    const docs = await d.db
      .selectFrom('sales_documents')
      .select(['id', 'total_ugx'])
      .where('customer_id', '=', 'cus-ws')
      .execute();
    if (docs.length === 0) return;
    const doc = pick(r, docs);
    await simDispatch(d, {
      type: 'wholesale.payment_received',
      payload: {
        paymentId: `wp-${n()}`,
        customerId: 'cus-ws',
        method: 'momo_mtn',
        amountUgx: 700,
        receivedAt: at(),
        allocations: [{ documentId: doc.id, amountUgx: 700 }],
      },
    });
  }
}

/** Shelves with codes from a shared pool (renames free codes), and goods received notes. */
const PATIENTS = ['pat-1', 'pat-2', 'pat-3'] as const;

/**
 * `patients`: records created and edited on several devices, consent given and withdrawn, contacts,
 * and erasures (ADR-024): the ops whose projections a checkpoint must never bring back.
 */
async function patientAction(
  d: SimDevice,
  r: () => number,
  n: () => string,
  at: () => string,
): Promise<void> {
  const patientId = pick(r, PATIENTS);
  const k = r();
  if (k < 0.4) {
    await simDispatch(d, {
      type: 'patient.upserted',
      payload: {
        patientId,
        createdAt: at(),
        fields:
          r() < 0.5
            ? { name: `Sim Patient ${n()}`, phone: '+256700000003' }
            : r() < 0.5
              ? { address: `Sim Road ${n()}` }
              : { allergiesText: `Sim allergy ${n()}` }, // refused without records consent
      },
    });
  } else if (k < 0.65) {
    await simDispatch(d, {
      type: 'patient.consent_recorded',
      payload: {
        patientId,
        kind: pick(r, ['records', 'contact'] as const),
        granted: r() < 0.6,
        how: 'verbal',
        recordedAt: at(),
      },
    });
  } else if (k < 0.85) {
    await simDispatch(d, {
      type: 'patient.contacted',
      payload: { patientId, channel: 'sms', templateId: 'general', at: at() },
    });
  } else {
    await simDispatch(d, {
      type: 'patient.erased',
      payload: { patientId, erasedAt: at(), basis: 'patient_request', scrubbedOps: {} },
    });
  }
}

async function rareAction(
  d: SimDevice,
  r: () => number,
  n: () => string,
  productId: string,
  at: () => string,
): Promise<void> {
  const k = r();
  if (k < 0.3) {
    await everydayAction(d, r, n, productId, at);
    return;
  }
  if (k < 0.5) {
    await simDispatch(d, {
      type: 'product_barcode.upserted',
      payload: {
        barcodeId: pick(r, ['bc-1', 'bc-2', 'bc-3', 'bc-4']),
        productId,
        code: pick(r, ['6001000000001', '6001000000002', '6001000000003']),
        symbology: 'EAN13',
        unitLevel: 'tab',
      },
    });
    return;
  }
  if (k < 0.75) {
    await simDispatch(d, {
      type: 'location.upserted',
      payload: {
        locationId: pick(r, ['loc-1', 'loc-2', 'loc-3']),
        fields: { code: pick(r, ['A1', 'A2', 'B1']), name: `Shelf ${n()}` },
      },
    });
    return;
  }
  // A GRN: a new batch, or more of a batch an earlier GRN made (the cost is then averaged).
  const earlier = await d.db
    .selectFrom('batches')
    .select(['id', 'product_id', 'batch_no', 'expiry_date'])
    .where('id', 'like', 'gb-%')
    .execute();
  const reuse = earlier.length > 0 && r() < 0.4 ? pick(r, earlier) : null;
  const id = n();
  const qty = 5 + Math.floor(r() * 20);
  const cost = 100 + Math.floor(r() * 200);
  await simDispatch(d, {
    type: 'grn.posted',
    payload: {
      grnId: `g-${id}`,
      grnNo: `GRN-${id}`,
      supplierId: 'sup-sim',
      invoiceNo: `INV-${id}`,
      invoiceDate: '2026-11-01',
      subtotalUgx: qty * cost,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: qty * cost,
      payableId: `pay-${id}`,
      verifiedBy: 'usr-sim',
      postedAt: at(),
      lines: [
        {
          lineId: `gl-${id}`,
          movementId: `gm-${id}`,
          batchId: reuse?.id ?? `gb-${id}`,
          productId: reuse?.product_id ?? productId,
          description: 'Sim line',
          invoicedQty: qty,
          receivedQty: qty,
          freeQty: 0,
          unitLevel: 'tab',
          unitBaseQty: 1,
          qtyBaseReceived: qty,
          unitCostUgx: cost,
          costPerBaseUnitUgx: cost,
          lineTotalUgx: qty * cost,
          batchNo: reuse?.batch_no ?? `GBN-${id}`,
          expiryDate: reuse?.expiry_date ?? '2028-09-30',
          verified: true,
          ...(r() < 0.3 ? { newSellPriceUgx: 100 * (5 + Math.floor(r() * 10)) } : {}),
        },
      ],
    },
  });
}

/**
 * Delivers to `to` the ops of every other device it does not have, as a relay might: a random
 * interleaving of the senders' chains (each chain in its own order), in random-sized batches.
 */
async function deliver(
  to: SimDevice,
  from: readonly SimDevice[],
  r: () => number,
  apply: (d: SimDevice, ops: Op[]) => Promise<void>,
): Promise<void> {
  // Gather what the senders hold, per ORIGIN device (a sender forwards ops it got from others
  // too), and deliver each origin's chain contiguously from where `to` stands, as a relay does.
  const mine = await allOps(to.db);
  const heads = new Map<string, number>();
  for (const o of mine) heads.set(o.deviceId, Math.max(heads.get(o.deviceId) ?? 0, o.seq));
  const byOrigin = new Map<string, Map<number, Op>>();
  for (const f of from) {
    if (f === to) continue;
    for (const o of await allOps(f.db)) {
      let m = byOrigin.get(o.deviceId);
      if (!m) byOrigin.set(o.deviceId, (m = new Map()));
      m.set(o.seq, o);
    }
  }
  const queues: Op[][] = [];
  for (const [origin, m] of byOrigin) {
    const q: Op[] = [];
    for (let seq = (heads.get(origin) ?? 0) + 1; m.has(seq); seq += 1) q.push(m.get(seq) as Op);
    queues.push(q);
  }
  const stream: Op[] = [];
  while (queues.some((q) => q.length > 0)) {
    const q = pick(
      r,
      queues.filter((x) => x.length > 0),
    );
    const op = q.shift();
    if (op) stream.push(op);
  }
  while (stream.length > 0) {
    const batch = stream.splice(0, 1 + Math.floor(r() * 12));
    await apply(to, batch);
  }
}

/** Op types written over the runs (`SIM_TYPES=1` prints them). */
export const typeCounts = new Map<string, number>();

export async function runScenario(
  seed: number,
  deviceCount: number,
  profile: Profile,
  apply: (d: SimDevice, ops: Op[]) => Promise<void>,
): Promise<{ devices: SimDevice[]; snapshots: Record<string, string[]>[] }> {
  const r = rng(seed);
  const devices: SimDevice[] = [];
  for (let i = 0; i < deviceCount; i += 1) {
    // Clocks a little apart, as real PCs and phones are.
    // `skewed`: one clock hours behind, one minutes or hours ahead (review #84: clocks are wrong in
    // real pharmacies). Otherwise within 2 minutes, as real PCs and phones are.
    const offset =
      profile === 'skewed'
        ? pick(r, [-3 * 3600_000, -20 * 60_000, 0, 7 * 60_000, 2 * 3600_000, 11 * 3600_000])
        : Math.floor(r() * 120_000);
    devices.push(await newSimDevice(`dev${String(i)}`, START_MS + offset));
  }
  const first = devices[0];
  if (!first) throw new Error('no devices');
  await seedCatalogue(first);
  if (profile === 'counter' || profile === 'day') {
    // Stock to sell from, received before anyone goes offline.
    for (const p of PRODUCTS) {
      await simDispatch(first, {
        type: 'batch.received',
        payload: {
          batchId: `b-seed-${p}`,
          productId: p,
          batchNo: `BN-${p}`,
          expiryDate: '2029-01-31',
          costPerBaseUnit: 150,
          receivedAt: new Date(first.clockMs).toISOString(),
          qtyBase: 500,
          movementId: `m-seed-${p}`,
        },
      });
    }
  }
  for (const d of devices.slice(1)) await deliver(d, [first], r, apply);
  for (const d of devices) await openShift(d);

  for (let step = 0; step < (profile === 'day' ? 300 : 120); step += 1) {
    const d = pick(r, devices);
    if (r() < 0.12) {
      // This device comes online and catches up with some of the others.
      await deliver(
        d,
        devices.filter(() => r() < 0.7),
        r,
        apply,
      );
    } else {
      await randomAction(d, r, profile);
    }
  }
  // Everyone online: two full rounds so every op reaches every device.
  for (let round = 0; round < 2; round += 1) {
    for (const d of devices) await deliver(d, devices, r, apply);
  }
  if (process.env['SIM_TYPES']) {
    const rows = await devices[0]?.db
      .selectFrom('ops')
      .select(['type', (eb) => eb.fn.countAll<number>().as('n')])
      .groupBy('type')
      .execute();
    for (const t of rows ?? []) typeCounts.set(t.type, (typeCounts.get(t.type) ?? 0) + Number(t.n));
  }
  const snapshots: Record<string, string[]>[] = [];
  for (const d of devices) snapshots.push(await projectionSnapshot(d.db));
  return { devices, snapshots };
}

export async function expectConverged(
  seed: number,
  devices: SimDevice[],
  snaps: Record<string, string[]>[],
) {
  const [a, ...rest] = snaps;
  if (!a) throw new Error('no snapshots');
  rest.forEach((s, i) => {
    const diff = firstDifference(a, s);
    expect(diff, `seed ${String(seed)}: dev0 vs dev${String(i + 1)}`).toBeNull();
  });
  const d0 = devices[0] as SimDevice;
  const db: Kysely<LedgerDatabase> = d0.db;
  expect((await verifyLedgerIntegrity(db)).valid).toBe(true);
  await rebuildProjections(db);
  const diff = firstDifference(a, await projectionSnapshot(db));
  expect(diff, `seed ${String(seed)}: incremental vs rebuild`).toBeNull();
}

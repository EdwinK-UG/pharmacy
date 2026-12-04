/**
 * Convergence under sync (ADR-024): devices that write concurrently while offline and then
 * exchange ops in ANY order (each device's own chain in order) end with identical projections,
 * equal to a rebuild from the ops in (hlc, id) order. Randomised with a fixed seed list, so a
 * failure names the seed that reproduces it.
 */
import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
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
type Profile = 'mixed' | 'counter';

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
  const roll =
    profile === 'mixed'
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
    const useBatch = batches.length > 0 && (profile === 'counter' || r() < 0.6);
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
    await simDispatch(d, {
      type: 'product_barcode.upserted',
      payload: {
        barcodeId: `bc-${productId}`,
        productId,
        code: `6001234${String(PRODUCTS.indexOf(productId))}${String(Math.floor(r() * 3))}`,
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
    devices.push(await newSimDevice(`dev${String(i)}`, START_MS + Math.floor(r() * 120_000)));
  }
  const first = devices[0];
  if (!first) throw new Error('no devices');
  await seedCatalogue(first);
  if (profile === 'counter') {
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

  for (let step = 0; step < 120; step += 1) {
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
  const snapshots: Record<string, string[]>[] = [];
  for (const d of devices) snapshots.push(await projectionSnapshot(d.db));
  return { devices, snapshots };
}

async function expectConverged(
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

/** How often each ingest path ran, over the whole randomised suite (both must be exercised). */
const stats = { lateInPlace: 0, replays: 0, inOrder: 0 };

const SEEDS = process.env.SIM_SEED
  ? [Number(process.env.SIM_SEED)]
  : Array.from({ length: 20 }, (_, i) => 1000 + i * 7919);

describe('sync convergence (ADR-024)', () => {
  for (const [deviceCount, profile] of [
    [2, 'mixed'],
    [3, 'mixed'],
    [2, 'counter'],
    [3, 'counter'],
  ] as const) {
    for (const seed of SEEDS) {
      it(`${String(deviceCount)} devices, ${profile}, seed ${String(seed)}: all converge to the rebuild`, async () => {
        const { devices, snapshots } = await runScenario(
          seed,
          deviceCount,
          profile,
          async (d, ops) => {
            const res = await d.bus.ingestRemoteOps(ops, d.clockMs);
            if (res.replayed) stats.replays += 1;
            else if (res.late > 0) stats.lateInPlace += 1;
            else if (res.inserted > 0) stats.inOrder += 1;
          },
        );
        try {
          if (process.env.SIM_DEBUG) {
            for (const d of devices) {
              const ops = await allOps(d.db);
              const rel = ops.filter((o) =>
                JSON.stringify(o.payload).includes(process.env.SIM_DEBUG as string),
              );
              console.log(d.id, rel.map((o) => `${o.hlc} ${o.id} ${o.type}`).join('\n'));
              console.log(
                d.id,
                JSON.stringify(
                  await d.db
                    .selectFrom('sales')
                    .select(['id', 'status'])
                    .where('id', '=', process.env.SIM_DEBUG as string)
                    .execute(),
                ),
              );
            }
          }
          await expectConverged(seed, devices, snapshots);
        } finally {
          await Promise.all(devices.map((d) => d.db.destroy()));
        }
      }, 30_000);
    }
  }

  it('exercised every ingest path: in order, late ops in place, and replays', () => {
    if (process.env.SIM_SEED) return;
    console.log(`sync paths: ${JSON.stringify(stats)}`);
    expect(stats.inOrder).toBeGreaterThan(0);
    expect(stats.lateInPlace).toBeGreaterThan(0);
    expect(stats.replays).toBeGreaterThan(0);
  });
});

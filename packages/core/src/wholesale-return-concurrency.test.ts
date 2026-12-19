/**
 * T48 / ADR-031: the same goods of a wholesale invoice taken back on two desks while offline. The
 * goods of both returns stay in quarantine; only the first return (in (hlc, id) order) credits
 * money; the later one is a `wholesale_return` conflict. One desk alone never gets there: the
 * command bus refuses an over-return, so single-desk ledgers replay exactly as before.
 *
 * Made-up products, customers and numbers only (the repository is public).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { LedgerCommand } from './command-bus.js';
import type { LedgerOpPayloadMap, Op } from './ops.js';
import {
  applyOpToProjections,
  listSyncConflicts,
  rebuildProjections,
  wholesaleReturnConflictDetails,
} from './projections.js';
import {
  allOps,
  firstDifference,
  newSimDevice,
  projectionSnapshot,
  simCtx,
  type SimDevice,
} from './sync-sim.testkit.js';

const T0 = Date.UTC(2026, 10, 2, 7, 0, 0);
const devices: SimDevice[] = [];
afterEach(async () => {
  await Promise.all(devices.splice(0).map((d) => d.db.destroy()));
});

async function device(id: string, clockMs: number): Promise<SimDevice> {
  const d = await newSimDevice(id, clockMs);
  d.shiftId = `shift-${id}`;
  devices.push(d);
  return d;
}

/** Runs a command and fails the test if a guard refuses it. */
async function run(d: SimDevice, cmd: LedgerCommand, advanceMs = 1_000): Promise<Op> {
  d.clockMs += advanceMs;
  return d.bus.dispatch(cmd, simCtx(d));
}

async function missing(to: SimDevice, from: SimDevice): Promise<Op[]> {
  const have = new Set((await allOps(to.db)).map((o) => o.id));
  return (await allOps(from.db)).filter((o) => !have.has(o.id));
}

async function syncBothWays(a: SimDevice, b: SimDevice): Promise<void> {
  await a.bus.ingestRemoteOps(await missing(a, b), a.clockMs);
  await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
}

async function expectEqualsRebuild(d: SimDevice): Promise<void> {
  const before = await projectionSnapshot(d.db);
  await rebuildProjections(d.db);
  expect(firstDifference(before, await projectionSnapshot(d.db))).toBeNull();
}

/**
 * Two products (p1 x2 and p2 x3, UGX 700 each) sold on invoice INV-1 to a clinic, paid in cash
 * (UGX 3,500), with a shift open on the desk.
 */
async function invoiceOnDesk(d: SimDevice): Promise<void> {
  for (const productId of ['p1', 'p2']) {
    await run(d, {
      type: 'product.upserted',
      payload: { productId, fields: { brandName: `Sim ${productId}`, regClass: 'OTC' } },
    });
    await run(d, {
      type: 'product_unit.upserted',
      payload: {
        productId,
        level: 'tab',
        name: 'Tablet',
        baseQty: 1,
        sellPriceUgx: 700,
        splittable: false,
      },
    });
    await run(d, {
      type: 'batch.received',
      payload: {
        batchId: `b-${productId}`,
        productId,
        batchNo: `BN-${productId}`,
        expiryDate: '2029-06-30',
        costPerBaseUnit: 100,
        receivedAt: new Date(d.clockMs).toISOString(),
        qtyBase: 50,
        movementId: `m-b-${productId}`,
      },
    });
  }
  await run(d, {
    type: 'customer.upserted',
    payload: { customerId: 'cus-1', fields: { name: 'Sim Clinic', creditLimitUgx: null } },
  });
  await openShift(d);
  const line = (n: string, productId: string, qty: number) => ({
    lineId: `wl-${n}`,
    productId,
    batchId: `b-${productId}`,
    batchNo: `BN-${productId}`,
    expiryDate: '2029-06-30',
    movementId: `wm-${n}`,
    unitLevel: 'tab',
    qty,
    qtyBase: qty,
    unitPriceUgx: 700,
    discountUgx: 0,
    costBaseUgx: 100,
  });
  await run(d, {
    type: 'wholesale.invoice_issued',
    payload: {
      documentId: 'doc-1',
      saleId: 'ws-1',
      number: 'INV-1',
      deliveryNoteNo: 'DN-1',
      customerId: 'cus-1',
      customerName: 'Sim Clinic',
      cashierId: 'usr-sim',
      shiftId: d.shiftId,
      subtotalUgx: 3500,
      discountUgx: 0,
      taxUgx: 0,
      totalUgx: 3500,
      createdAt: new Date(d.clockMs).toISOString(),
      lines: [line('1', 'p1', 2), line('2', 'p2', 3)],
      payments: [{ paymentId: 'wp-1', method: 'cash', amountUgx: 3500 }],
      creditUgx: 0,
      dueDate: null,
    },
  });
}

async function openShift(d: SimDevice): Promise<void> {
  await run(d, {
    type: 'shift.opened',
    payload: {
      shiftId: d.shiftId,
      userId: 'usr-sim',
      openingFloatUgx: 0,
      openedAt: new Date(d.clockMs).toISOString(),
    },
  });
}

/** A paid invoice owes nothing, so the whole credit is paid back in cash from the desk's shift. */
function takeBack(
  d: SimDevice,
  id: string,
  lines: Array<[originalLineId: string, qty: number]>,
): LedgerCommand<'wholesale.return_posted'> {
  const credit = lines.reduce((a, [, qty]) => a + qty * 700, 0);
  return {
    type: 'wholesale.return_posted',
    payload: {
      creditNoteId: id,
      number: `CN-${id}`,
      originalDocumentId: 'doc-1',
      customerId: 'cus-1',
      reason: 'Damaged in transit',
      createdAt: new Date(d.clockMs).toISOString(),
      cashRefundUgx: credit,
      excessHandling: 'pay_back',
      refundMethod: 'cash',
      shiftId: d.shiftId,
      lines: lines.map(([originalLineId, qty], i) => ({
        lineId: `${id}-l${String(i)}`,
        originalLineId,
        quarantineBatchId: `q-${id}-${String(i)}`,
        movementId: `qm-${id}-${String(i)}`,
        unitLevel: 'tab',
        qty,
        qtyBase: qty,
        creditUgx: qty * 700,
      })),
    },
  };
}

async function moneyOf(d: SimDevice) {
  return {
    notes: await d.db
      .selectFrom('sales_documents')
      .select(['id', 'total_ugx'])
      .where('kind', '=', 'credit_note')
      .orderBy('id')
      .execute(),
    cash: await d.db
      .selectFrom('wholesale_cash_refunds')
      .select(['credit_note_id', 'amount_ugx'])
      .orderBy('credit_note_id')
      .execute(),
    ledger: await d.db
      .selectFrom('customer_ledger')
      .select(['doc_id', 'kind', 'debit', 'credit'])
      .where('kind', 'in', ['credit_note', 'refund'])
      .orderBy('id')
      .execute(),
  };
}

describe('one desk: the bus refuses an over-return, so replay is unchanged', () => {
  it('taking the same goods back twice is refused; partial returns up to what was sold all credit', async () => {
    const d = await device('desk', T0);
    await invoiceOnDesk(d);
    await run(d, takeBack(d, 'cn-1', [['wl-1', 1]]));
    await run(d, takeBack(d, 'cn-2', [['wl-1', 1]]));
    // Both tablets of line 1 are back: a third return of line 1 is refused, here and now.
    await expect(run(d, takeBack(d, 'cn-3', [['wl-1', 1]]))).rejects.toThrow(/returnable/);
    await expect(
      run(
        d,
        takeBack(d, 'cn-3', [
          ['wl-2', 3],
          ['wl-2', 1],
        ]),
      ),
    ).rejects.toThrow(/returnable/);
    expect(await moneyOf(d)).toEqual({
      notes: [
        { id: 'cn-1', total_ugx: 700 },
        { id: 'cn-2', total_ugx: 700 },
      ],
      cash: [
        { credit_note_id: 'cn-1', amount_ugx: 700 },
        { credit_note_id: 'cn-2', amount_ugx: 700 },
      ],
      ledger: [
        { doc_id: 'cn-1', kind: 'credit_note', debit: 0, credit: 700 },
        { doc_id: 'cn-1', kind: 'refund', debit: 700, credit: 0 },
        { doc_id: 'cn-2', kind: 'credit_note', debit: 0, credit: 700 },
        { doc_id: 'cn-2', kind: 'refund', debit: 700, credit: 0 },
      ],
    });
    expect(await listSyncConflicts(d.db)).toEqual([]);
    await expectEqualsRebuild(d);
    expect(await listSyncConflicts(d.db)).toEqual([]);
  });
});

describe('two desks (ADR-031, option B)', () => {
  async function twoDesks() {
    const a = await device('desk-a', T0);
    const b = await device('desk-b', T0 + 7);
    await invoiceOnDesk(a);
    await b.bus.ingestRemoteOps(await missing(b, a), b.clockMs);
    await openShift(b);
    return { a, b };
  }

  it('a later return that goes over on one line keeps all its goods but none of its money', async () => {
    const { a, b } = await twoDesks();
    // Offline: desk A takes back both tablets of line 1; desk B, later, takes back line 1 again
    // and two tablets of line 2 (which on its own would have been fine).
    await run(a, takeBack(a, 'cn-a', [['wl-1', 2]]), 5_000);
    await run(
      b,
      takeBack(b, 'cn-b', [
        ['wl-1', 2],
        ['wl-2', 2],
      ]),
      60_000,
    );
    await syncBothWays(a, b);
    expect(firstDifference(await projectionSnapshot(a.db), await projectionSnapshot(b.db))).toBe(
      null,
    );
    await expectEqualsRebuild(a);

    for (const d of [a, b]) {
      // Goods: everything that came back is in quarantine.
      const quarantined = await d.db
        .selectFrom('stock_levels')
        .select(['batch_id', 'qty_base'])
        .where('batch_id', 'like', 'q-%')
        .orderBy('batch_id')
        .execute();
      expect(quarantined).toEqual([
        { batch_id: 'q-cn-a-0', qty_base: 2 },
        { batch_id: 'q-cn-b-0', qty_base: 2 },
        { batch_id: 'q-cn-b-1', qty_base: 2 },
      ]);
      // Money: the whole later return is skipped, so nothing is credited beyond what was sold.
      expect(await moneyOf(d)).toEqual({
        notes: [
          { id: 'cn-a', total_ugx: 1400 },
          { id: 'cn-b', total_ugx: 0 },
        ],
        cash: [{ credit_note_id: 'cn-a', amount_ugx: 1400 }],
        ledger: [
          { doc_id: 'cn-a', kind: 'credit_note', debit: 0, credit: 1400 },
          { doc_id: 'cn-a', kind: 'refund', debit: 1400, credit: 0 },
        ],
      });
      const open = await listSyncConflicts(d.db);
      expect(open).toMatchObject([
        {
          kind: 'wholesale_return',
          code: 'doc-1',
          winner_id: 'cn-a',
          loser_id: 'cn-b',
          device_id: 'desk-b',
        },
      ]);
      const [conflict] = open;
      if (!conflict) throw new Error('no conflict');
      expect(await wholesaleReturnConflictDetails(d.db, conflict)).toEqual({
        invoiceNumber: 'INV-1',
        firstCreditNoteNumber: 'CN-cn-a',
        laterCreditNoteNumber: 'CN-cn-b',
        paidBackUgx: 2800,
        paidBackBy: 'cash',
        notCreditedUgx: 2800,
        firstCounts: true,
      });
    }
  });

  it('after a synced partial return, the clash names the return it clashed with (review #162)', async () => {
    const { a, b } = await twoDesks();
    // Line 2 sold 3 tablets. Desk A takes one back, and both desks see it.
    await run(a, takeBack(a, 'cn-x', [['wl-2', 1]]), 5_000);
    await syncBothWays(a, b);
    // Then, offline, both desks take back the other two.
    await run(a, takeBack(a, 'cn-y', [['wl-2', 2]]), 5_000);
    await run(b, takeBack(b, 'cn-z', [['wl-2', 2]]), 60_000);
    await syncBothWays(a, b);
    await expectEqualsRebuild(a);
    await expectEqualsRebuild(b);
    for (const d of [a, b]) {
      // cn-y and cn-z clashed; cn-x was never offline against either, and cn-y counts too.
      const open = await listSyncConflicts(d.db);
      expect(open).toMatchObject([
        { kind: 'wholesale_return', code: 'doc-1', winner_id: 'cn-y', loser_id: 'cn-z' },
      ]);
      expect((await moneyOf(d)).notes).toEqual([
        { id: 'cn-x', total_ugx: 700 },
        { id: 'cn-y', total_ugx: 1400 },
        { id: 'cn-z', total_ugx: 0 },
      ]);
      const [conflict] = open;
      if (!conflict) throw new Error('no conflict');
      expect(await wholesaleReturnConflictDetails(d.db, conflict)).toMatchObject({
        firstCreditNoteNumber: 'CN-cn-y',
        laterCreditNoteNumber: 'CN-cn-z',
      });
    }
  });

  it('three returns split across lines: a clash with a return that does not count says neither counts (review #162)', async () => {
    const { a, b } = await twoDesks();
    // Offline: desk A takes back both tablets of line 1; desk B, later, takes back line 1 again
    // and two tablets of line 2; desk A, later still, takes back two tablets of line 2.
    await run(a, takeBack(a, 'cn-a', [['wl-1', 2]]), 5_000);
    await run(
      b,
      takeBack(b, 'cn-b', [
        ['wl-1', 2],
        ['wl-2', 2],
      ]),
      60_000,
    );
    await run(a, takeBack(a, 'cn-c', [['wl-2', 2]]), 120_000);
    await syncBothWays(a, b);
    await expectEqualsRebuild(a);
    await expectEqualsRebuild(b);
    for (const d of [a, b]) {
      // cn-b goes over on line 1. cn-c goes over on line 2, because cn-b's goods count as taken
      // back; but cn-b itself does not count, so neither of that pair does.
      // Newest first.
      const open = await listSyncConflicts(d.db);
      expect(open).toMatchObject([
        { kind: 'wholesale_return', code: 'doc-1', winner_id: 'cn-b', loser_id: 'cn-c' },
        { kind: 'wholesale_return', code: 'doc-1', winner_id: 'cn-a', loser_id: 'cn-b' },
      ]);
      expect((await moneyOf(d)).notes).toEqual([
        { id: 'cn-a', total_ugx: 1400 },
        { id: 'cn-b', total_ugx: 0 },
        { id: 'cn-c', total_ugx: 0 },
      ]);
      const [later, first] = open;
      if (!first || !later) throw new Error('two conflicts expected');
      expect(await wholesaleReturnConflictDetails(d.db, first)).toMatchObject({
        firstCreditNoteNumber: 'CN-cn-a',
        laterCreditNoteNumber: 'CN-cn-b',
        firstCounts: true,
      });
      expect(await wholesaleReturnConflictDetails(d.db, later)).toMatchObject({
        firstCreditNoteNumber: 'CN-cn-b',
        laterCreditNoteNumber: 'CN-cn-c',
        firstCounts: false,
      });
    }
  });

  it('three desks returning the same goods: each later clash names the return that counts (review #162)', async () => {
    const { a, b } = await twoDesks();
    const c = await device('desk-c', T0 + 11);
    await c.bus.ingestRemoteOps(await missing(c, a), c.clockMs);
    await openShift(c);
    await run(a, takeBack(a, 'cn-a', [['wl-1', 2]]), 5_000);
    await run(b, takeBack(b, 'cn-b', [['wl-1', 2]]), 60_000);
    await run(c, takeBack(c, 'cn-c', [['wl-1', 2]]), 120_000);
    await syncBothWays(a, b);
    await syncBothWays(b, c);
    await syncBothWays(a, b);
    for (const d of [a, b, c]) {
      await expectEqualsRebuild(d);
      // cn-c's earlier returns on line 1 are cn-a and cn-b; cn-b does not count, so cn-c names
      // cn-a (the loser filter).
      const open = await listSyncConflicts(d.db);
      expect(open).toMatchObject([
        { winner_id: 'cn-a', loser_id: 'cn-c' },
        { winner_id: 'cn-a', loser_id: 'cn-b' },
      ]);
      for (const conflict of open) {
        expect(await wholesaleReturnConflictDetails(d.db, conflict)).toMatchObject({
          firstCreditNoteNumber: 'CN-cn-a',
          firstCounts: true,
        });
      }
      expect((await moneyOf(d)).notes).toEqual([
        { id: 'cn-a', total_ugx: 1400 },
        { id: 'cn-b', total_ugx: 0 },
        { id: 'cn-c', total_ugx: 0 },
      ]);
    }
  });

  it('returns of different lines on two desks do not clash', async () => {
    const { a, b } = await twoDesks();
    await run(a, takeBack(a, 'cn-a', [['wl-1', 2]]), 5_000);
    await run(b, takeBack(b, 'cn-b', [['wl-2', 3]]), 60_000);
    await syncBothWays(a, b);
    expect(await listSyncConflicts(b.db)).toEqual([]);
    expect((await moneyOf(b)).notes).toEqual([
      { id: 'cn-a', total_ugx: 1400 },
      { id: 'cn-b', total_ugx: 2100 },
    ]);
  });

  it('applying the later return again changes nothing', async () => {
    const { a, b } = await twoDesks();
    await run(a, takeBack(a, 'cn-a', [['wl-1', 2]]), 5_000);
    await run(b, takeBack(b, 'cn-b', [['wl-1', 1]]), 60_000);
    await syncBothWays(a, b);
    const later = (await allOps(a.db)).find(
      (o) =>
        o.type === 'wholesale.return_posted' &&
        (o.payload as LedgerOpPayloadMap['wholesale.return_posted']).creditNoteId === 'cn-b',
    );
    if (!later) throw new Error('no later return');
    const before = await projectionSnapshot(a.db);
    await a.db.transaction().execute((trx) => applyOpToProjections(trx, later));
    expect(firstDifference(before, await projectionSnapshot(a.db))).toBeNull();
    // And the first one, applied again, still credits (its own rows are not counted against it).
    const first = (await allOps(a.db)).find(
      (o) =>
        o.type === 'wholesale.return_posted' &&
        (o.payload as LedgerOpPayloadMap['wholesale.return_posted']).creditNoteId === 'cn-a',
    );
    if (!first) throw new Error('no first return');
    await a.db.transaction().execute((trx) => applyOpToProjections(trx, first));
    expect(firstDifference(before, await projectionSnapshot(a.db))).toBeNull();
  });
});

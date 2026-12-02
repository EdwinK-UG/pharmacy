import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import { buildUserCreatedPayload } from './auth.js';
import { PermissionDeniedError } from './authorization.js';
import {
  finishOpeningSection,
  listOpeningEntries,
  listOpeningSections,
  OpeningCountError,
  productCountState,
  recordOpeningCount,
  replaceOpeningCount,
  voidOpeningCount,
} from './opening-count.js';
import { rebuildProjections } from './projections.js';
import {
  addProduct,
  receiveBatch,
  setupHarness,
  TEST_NOW,
  type TestHarness,
} from './test-harness.js';

/**
 * Pilot onboarding P1: the opening stock count. Stock stays derived from movements; the count is
 * ops; selling keeps working; a rebuild gives identical projections.
 */

/** The harness clock is a year behind the dates these tests use; counting refuses a time in the future. */
const NOW_2026 = Date.parse('2026-11-28T12:00:00.000Z');
const ctxOf = (h: TestHarness, extra: Parameters<TestHarness['ctx']>[0] = {}) =>
  h.ctx({ nowMs: NOW_2026, ...extra });

const FAST = { N: 2 ** 10, r: 8, p: 1 };

async function snapshot(h: TestHarness) {
  const q = async (t: string) =>
    (await sql.raw(`SELECT * FROM ${t} ORDER BY 1, 2`).execute(h.db)).rows;
  return {
    levels: await q('stock_levels'),
    movements: await q('stock_movements'),
    batches: await q('batches'),
    unallocated: await q('unallocated_stock_movements'),
    entries: await q('opening_count_entries'),
    sections: await q('opening_count_sections'),
  };
}

async function expectRebuildParity(h: TestHarness): Promise<void> {
  const before = await snapshot(h);
  await rebuildProjections(h.db);
  expect(await snapshot(h)).toEqual(before);
}

const onHand = async (h: TestHarness, productId: string): Promise<number> =>
  Number(
    (
      await h.db
        .selectFrom('stock_levels')
        .select((eb) => eb.fn.sum<number>('qty_base').as('q'))
        .where('product_id', '=', productId)
        .executeTakeFirst()
    )?.q ?? 0,
  );

async function openShift(h: TestHarness): Promise<void> {
  await h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-1',
        userId: 'usr-clerk',
        openingFloatUgx: 0,
        openedAt: '2026-11-28T06:00:00.000Z',
      },
    },
    ctxOf(h),
  );
}

let n = 0;
/** A retail sale of `qty` base units with NO stock on the system (the till's negative-stock path). */
async function sellNoStock(h: TestHarness, productId: string, qty: number, createdAt: string) {
  const id = `s${String((n += 1))}`;
  const total = qty * 400;
  await h.bus.dispatch(
    {
      type: 'sale.completed',
      payload: {
        saleId: `sale-${id}`,
        number: `RCP-T1-${id}`,
        channel: 'retail',
        cashierId: 'usr-clerk',
        shiftId: 'shift-1',
        subtotalUgx: total,
        discountUgx: 0,
        taxUgx: 0,
        totalUgx: total,
        roundingUgx: 0,
        createdAt,
        lines: [
          {
            lineId: `ln-${id}`,
            productId,
            batchId: null,
            movementId: `mov-${id}`,
            unitLevel: 'tablet',
            qty,
            qtyBase: qty,
            unitPriceUgx: 400,
            discountUgx: 0,
            costBaseUgx: 0,
          },
        ],
        payments: [{ paymentId: `pay-${id}`, method: 'cash', amountUgx: total }],
      },
    },
    ctxOf(h),
  );
}

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1', { brandName: 'Amoxyl' });
  await addProduct(h, 'p2', { brandName: 'Zinc' });
  await openShift(h);
  return h;
}

const base = {
  sectionId: 'sec-1',
  sectionLabel: 'Shelf A',
  productId: 'p1',
  unitLevel: 'box' as const,
};

describe('opening stock count: ops, projections, rebuild parity', () => {
  it('turns counted lines into a batch and an opening movement, in any unit, and rebuilds identically', async () => {
    const h = await setup();
    try {
      // 2 boxes of 100 + 30 loose tablets of the same product, different batches and expiry.
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 2, expiryDate: '2028-06-30', batchNo: 'AB123', costPerUnitUgx: 20_000 },
        ctxOf(h),
      );
      const b = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitLevel: 'tablet', unitQty: 30, expiryDate: '2027-01-31', batchNo: 'AB100' },
        ctxOf(h),
      );
      expect(await onHand(h, 'p1')).toBe(230);

      const batch = await h.db
        .selectFrom('batches')
        .selectAll()
        .where('id', '=', a.batchId)
        .executeTakeFirstOrThrow();
      expect(batch).toMatchObject({
        batch_no: 'AB123',
        expiry_date: '2028-06-30',
        cost_per_base_unit: 200, // 20,000 per box of 100, integer UGX
        supplier_id: null,
        status: 'available',
        batch_auto: 0,
      });
      const mv = await h.db
        .selectFrom('stock_movements')
        .selectAll()
        .where('batch_id', '=', b.batchId)
        .execute();
      expect(mv).toHaveLength(1);
      expect(mv[0]).toMatchObject({
        qty_base: 30,
        type: 'receive',
        ref_type: 'opening_count',
        ref_id: 'sec-1',
      });

      const entries = await listOpeningEntries(h.db, 'sec-1');
      expect(entries.map((e) => [e.unitQty, e.unitLevel, e.qtyBase])).toEqual(
        expect.arrayContaining([
          [2, 'box', 200],
          [30, 'tablet', 30],
        ]),
      );
      expect(await listOpeningSections(h.db)).toMatchObject([
        { id: 'sec-1', label: 'Shelf A', finishedAt: null, lines: 2, products: 1 },
      ]);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('keeps stock derived: a stock level can only change through a movement', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30', batchNo: 'X1' },
        ctxOf(h),
      );
      const levelBefore = await h.db
        .selectFrom('stock_levels')
        .selectAll()
        .where('batch_id', '=', a.batchId)
        .executeTakeFirstOrThrow();
      const sum = await h.db
        .selectFrom('stock_movements')
        .select((eb) => eb.fn.sum<number>('qty_base').as('q'))
        .where('batch_id', '=', a.batchId)
        .executeTakeFirstOrThrow();
      expect(Number(sum.q)).toBe(levelBefore.qty_base);
    } finally {
      h.close();
    }
  });

  it('needs an expiry, a real date and a unit the product has', async () => {
    const h = await setup();
    try {
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          { ...base, unitQty: 1, expiryDate: '', batchNo: 'X' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/Expiry date is required/);
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          { ...base, unitQty: 1, expiryDate: '2027-02-31', batchNo: 'X' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/not a real expiry date/);
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          { ...base, unitLevel: 'carton', unitQty: 1, expiryDate: '2027-02-28', batchNo: 'X' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/no "carton" unit/);
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          { ...base, unitQty: 0, expiryDate: '2027-02-28', batchNo: 'X' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/whole number above zero/);
      expect(await onHand(h, 'p1')).toBe(0);
    } finally {
      h.close();
    }
  });

  it('refuses a forged line whose base quantity does not match its unit', async () => {
    const h = await setup();
    try {
      await expect(
        h.bus.dispatch(
          {
            type: 'opening_stock.counted',
            payload: {
              entryId: 'oc-x',
              sectionId: 'sec-1',
              productId: 'p1',
              batchId: 'b-x',
              movementId: 'm-x',
              batchNo: 'X',
              expiryDate: '2028-01-31',
              costPerBaseUnit: 0,
              qtyBase: 5,
              unitLevel: 'box',
              unitQty: 1,
              countedAt: '2026-11-28T09:00:00.000Z',
            },
          },
          ctxOf(h),
        ),
      ).rejects.toThrow(/is not 5 base units/);
    } finally {
      h.close();
    }
  });

  it('warns what is already on the system before a product is counted twice', async () => {
    const h = await setup();
    try {
      await receiveBatch(h, {
        batchId: 'b-rcv',
        productId: 'p1',
        expiryDate: '2028-12-31',
        qtyBase: 40,
      });
      await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30', batchNo: 'X1' },
        ctxOf(h),
      );
      const state = await productCountState(h.db, 'p1');
      expect(state.onHandBase).toBe(140);
      expect(state.counted).toMatchObject([
        { sectionLabel: 'Shelf A', unitQty: 1, unitLevel: 'box' },
      ]);
    } finally {
      h.close();
    }
  });
});

describe('opening stock count: sections, edit and delete', () => {
  it('takes a line back, corrects one, and finishes the section; a finished section is closed', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 3, expiryDate: '2028-06-30', batchNo: 'A' },
        ctxOf(h),
      );
      const b = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, productId: 'p2', unitQty: 1, expiryDate: '2028-06-30', batchNo: 'B' },
        ctxOf(h),
      );
      expect(await onHand(h, 'p1')).toBe(300);

      await voidOpeningCount(h.bus, b.entryId, 'Counted twice', ctxOf(h));
      expect(await onHand(h, 'p2')).toBe(0);
      expect((await listOpeningEntries(h.db, 'sec-1')).map((e) => e.id)).toEqual([a.entryId]);
      expect(await listOpeningEntries(h.db, 'sec-1', true)).toHaveLength(2);

      const fixed = await replaceOpeningCount(
        h.bus,
        h.db,
        a.entryId,
        { ...base, unitQty: 2, expiryDate: '2028-06-30', batchNo: 'A' },
        ctxOf(h),
      );
      expect(await onHand(h, 'p1')).toBe(200);
      expect((await listOpeningEntries(h.db, 'sec-1')).map((e) => e.id)).toEqual([fixed.entryId]);
      await expect(voidOpeningCount(h.bus, a.entryId, null, ctxOf(h))).rejects.toThrow(
        /already taken back/,
      );

      await finishOpeningSection(h.bus, 'sec-1', ctxOf(h));
      expect((await listOpeningSections(h.db))[0]?.finishedAt).not.toBeNull();
      await expect(finishOpeningSection(h.bus, 'sec-1', ctxOf(h))).rejects.toThrow(
        /already finished/,
      );
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          { ...base, unitQty: 1, expiryDate: '2028-06-30', batchNo: 'C' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/section is finished/);
      await expect(voidOpeningCount(h.bus, fixed.entryId, null, ctxOf(h))).rejects.toThrow(
        /section is finished/,
      );
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('cannot finish an empty section', async () => {
    const h = await setup();
    try {
      await expect(finishOpeningSection(h.bus, 'nope', ctxOf(h))).rejects.toThrow(
        OpeningCountError,
      );
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30', batchNo: 'A' },
        ctxOf(h),
      );
      await voidOpeningCount(h.bus, a.entryId, null, ctxOf(h));
      await expect(finishOpeningSection(h.bus, 'sec-1', ctxOf(h))).rejects.toThrow(
        /Nothing is counted/,
      );
    } finally {
      h.close();
    }
  });

  it('cannot take a line back once some of its batch was sold', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitLevel: 'tablet', unitQty: 50, expiryDate: '2028-06-30', batchNo: 'A' },
        ctxOf(h),
      );
      const id = 'sale-after';
      await h.bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: id,
            number: 'RCP-T1-after',
            channel: 'retail',
            cashierId: 'usr-clerk',
            shiftId: 'shift-1',
            subtotalUgx: 4000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 4000,
            roundingUgx: 0,
            createdAt: '2026-11-28T10:00:00.000Z',
            lines: [
              {
                lineId: 'ln-a',
                productId: 'p1',
                batchId: a.batchId,
                movementId: 'mov-a',
                unitLevel: 'tablet',
                qty: 10,
                qtyBase: 10,
                unitPriceUgx: 400,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: 'pay-a', method: 'cash', amountUgx: 4000 }],
          },
        },
        ctxOf(h),
      );
      await expect(voidOpeningCount(h.bus, a.entryId, null, ctxOf(h))).rejects.toThrow(
        /10 unit\(s\).*sold after/,
      );
      expect(await onHand(h, 'p1')).toBe(40);
    } finally {
      h.close();
    }
  });
});

describe('opening stock count: selling during onboarding', () => {
  it('settles a no-stock sale made BEFORE the count with no movement (the shelf already excludes it)', async () => {
    const h = await setup();
    try {
      await sellNoStock(h, 'p1', 3, '2026-11-28T08:00:00.000Z'); // sold before anyone counted
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        {
          ...base,
          unitLevel: 'tablet',
          unitQty: 50,
          expiryDate: '2028-06-30',
          batchNo: 'A',
          countedAtIso: '2026-11-28T09:00:00.000Z',
        },
        ctxOf(h),
      );
      // The shelf showed 50 AFTER the 3 left it: the system holds 50, not 47.
      expect(await onHand(h, 'p1')).toBe(50);
      const open = await h.db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('reconciled_batch_id', 'is', null)
        .execute();
      expect(open).toHaveLength(0);
      const [entry] = await listOpeningEntries(h.db, 'sec-1');
      expect(entry).toMatchObject({ id: a.entryId, absorbedBase: 3, reconciledBase: 0 });
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('charges a no-stock sale made AFTER the item was counted but before it was saved (it was still on the shelf)', async () => {
    const h = await setup();
    try {
      await sellNoStock(h, 'p1', 3, '2026-11-28T08:00:00.000Z'); // before the count
      await sellNoStock(h, 'p1', 2, '2026-11-28T10:00:00.000Z'); // after the shelf was read, before saving
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        {
          ...base,
          unitLevel: 'tablet',
          unitQty: 50,
          expiryDate: '2028-06-30',
          batchNo: 'A',
          countedAtIso: '2026-11-28T09:00:00.000Z',
        },
        ctxOf(h),
      );
      expect(await onHand(h, 'p1')).toBe(48);
      const [entry] = await listOpeningEntries(h.db, 'sec-1');
      expect(entry).toMatchObject({ absorbedBase: 3, reconciledBase: 2 });
      const reconciles = await h.db
        .selectFrom('stock_movements')
        .selectAll()
        .where('batch_id', '=', a.batchId)
        .where('ref_type', '=', 'negative_reconcile')
        .execute();
      expect(reconciles.map((m) => m.qty_base)).toEqual([-2]);
      expect(
        await h.db
          .selectFrom('unallocated_stock_movements')
          .select('id')
          .where('reconciled_batch_id', 'is', null)
          .execute(),
      ).toHaveLength(0);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('never drives a counted batch below zero when more was charged than the shelf held', async () => {
    const h = await setup();
    try {
      await sellNoStock(h, 'p1', 8, '2026-11-28T10:00:00.000Z');
      await recordOpeningCount(
        h.bus,
        h.db,
        {
          ...base,
          unitLevel: 'tablet',
          unitQty: 5,
          expiryDate: '2028-06-30',
          batchNo: 'A',
          countedAtIso: '2026-11-28T09:00:00.000Z',
        },
        ctxOf(h),
      );
      expect(await onHand(h, 'p1')).toBe(0);
      // 3 units are still owed: they stay open and a later batch (a delivery or another shelf) takes them.
      const open = await h.db
        .selectFrom('unallocated_stock_movements')
        .selectAll()
        .where('reconciled_batch_id', 'is', null)
        .execute();
      expect(open.map((r) => r.qty_base)).toEqual([-3]);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('keeps selling a counted product normally (FEFO batch, stock goes down)', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitLevel: 'tablet', unitQty: 20, expiryDate: '2028-06-30', batchNo: 'A' },
        ctxOf(h),
      );
      await h.bus.dispatch(
        {
          type: 'sale.completed',
          payload: {
            saleId: 'sale-n',
            number: 'RCP-T1-n',
            channel: 'retail',
            cashierId: 'usr-clerk',
            shiftId: 'shift-1',
            subtotalUgx: 2000,
            discountUgx: 0,
            taxUgx: 0,
            totalUgx: 2000,
            roundingUgx: 0,
            createdAt: '2026-11-28T11:00:00.000Z',
            lines: [
              {
                lineId: 'ln-n',
                productId: 'p1',
                batchId: a.batchId,
                movementId: 'mov-n',
                unitLevel: 'tablet',
                qty: 5,
                qtyBase: 5,
                unitPriceUgx: 400,
                discountUgx: 0,
                costBaseUgx: 0,
              },
            ],
            payments: [{ paymentId: 'pay-n', method: 'cash', amountUgx: 2000 }],
          },
        },
        ctxOf(h),
      );
      expect(await onHand(h, 'p1')).toBe(15);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });
});

describe('opening stock count: no batch on the pack, and roles', () => {
  it('makes a flagged automatic batch id when the owner allows it, and refuses when switched off', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30' },
        ctxOf(h),
      );
      const b = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30', batchNo: '  ' },
        ctxOf(h),
      );
      expect(a.batchAuto).toBe(true);
      expect(a.batchNo).toMatch(/^NB-OPEN-\d{8}-1$/);
      expect(b.batchNo).toMatch(/^NB-OPEN-\d{8}-2$/);
      const row = await h.db
        .selectFrom('batches')
        .select('batch_auto')
        .where('id', '=', a.batchId)
        .executeTakeFirstOrThrow();
      expect(row.batch_auto).toBe(1);
      expect((await listOpeningEntries(h.db, 'sec-1')).filter((e) => e.batchAuto)).toHaveLength(2);

      await h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'receiving.autoBatchId', value: false } as never,
        },
        ctxOf(h),
      );
      await expect(
        recordOpeningCount(
          h.bus,
          h.db,
          { ...base, unitQty: 1, expiryDate: '2028-06-30' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/Enter the batch number/);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('lets a stock clerk and the owner count, and refuses a cashier', async () => {
    const h = await setup();
    try {
      const mk = async (id: string, role: 'owner' | 'stock_clerk' | 'cashier', actor: string) => {
        const payload = await buildUserCreatedPayload(
          {
            userId: id,
            displayName: id,
            role,
            pin: '1234',
            password: role === 'owner' ? 'password-123' : null,
            createdAt: new Date(TEST_NOW).toISOString(),
          },
          { pin: FAST, password: FAST },
        );
        await h.bus.dispatch({ type: 'user.created', payload }, ctxOf(h, { actorUserId: actor }));
      };
      await mk('usr-owner', 'owner', 'bootstrap');
      await mk('usr-clerk2', 'stock_clerk', 'usr-owner');
      await mk('usr-cash', 'cashier', 'usr-owner');
      const input = { ...base, unitQty: 1, expiryDate: '2028-06-30', batchNo: 'A' };
      await expect(
        recordOpeningCount(h.bus, h.db, input, ctxOf(h, { actorUserId: 'usr-cash' })),
      ).rejects.toThrow(PermissionDeniedError);
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        input,
        ctxOf(h, { actorUserId: 'usr-clerk2' }),
      );
      await voidOpeningCount(h.bus, a.entryId, null, ctxOf(h, { actorUserId: 'usr-clerk2' }));
      await recordOpeningCount(h.bus, h.db, input, ctxOf(h, { actorUserId: 'usr-owner' }));
      await expect(
        finishOpeningSection(h.bus, 'sec-1', ctxOf(h, { actorUserId: 'usr-cash' })),
      ).rejects.toThrow(PermissionDeniedError);
      await finishOpeningSection(h.bus, 'sec-1', ctxOf(h, { actorUserId: 'usr-clerk2' }));
    } finally {
      h.close();
    }
  });
});

describe('opening stock count: upgrading a ledger written before it existed', () => {
  it('migration 5 adds the batch flag and the count tables and replays the ops', async () => {
    const h = await setup();
    try {
      const { runLedgerMigrations, readSchemaVersion, LATEST_SCHEMA_VERSION } =
        await import('@dawa/db');
      await receiveBatch(h, {
        batchId: 'b-old',
        productId: 'p2',
        expiryDate: '2028-12-31',
        qtyBase: 10,
      });
      await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30' },
        ctxOf(h),
      );
      const before = await snapshot(h);
      // Make it look like a version-4 database: no count tables, no batch flag.
      await sql`DROP TABLE opening_count_entries`.execute(h.db);
      await sql`DROP TABLE opening_count_sections`.execute(h.db);
      await sql`ALTER TABLE batches DROP COLUMN batch_auto`.execute(h.db);
      await sql`PRAGMA user_version = 4`.execute(h.db);
      await expect(runLedgerMigrations(h.db)).rejects.toThrow(/rebuild/);
      await sql`PRAGMA user_version = 4`.execute(h.db);
      const r = await runLedgerMigrations(h.db, {
        rebuild: async (d) => void (await rebuildProjections(d)),
      });
      expect(r.applied).toHaveLength(LATEST_SCHEMA_VERSION - 4);
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      expect(await snapshot(h)).toEqual(before);
    } finally {
      h.close();
    }
  });

  it('a version-3 ledger goes through steps 4 and 5 with one rebuild, on the final schema', async () => {
    const h = await setup();
    try {
      const { runLedgerMigrations, readSchemaVersion, LATEST_SCHEMA_VERSION } =
        await import('@dawa/db');
      await receiveBatch(h, {
        batchId: 'b-old',
        productId: 'p2',
        expiryDate: '2028-12-31',
        qtyBase: 10,
      });
      await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30' },
        ctxOf(h),
      );
      const before = await snapshot(h);
      await sql`DROP TABLE shift_cash_events`.execute(h.db);
      await sql`DROP TABLE opening_count_entries`.execute(h.db);
      await sql`DROP TABLE opening_count_sections`.execute(h.db);
      await sql`ALTER TABLE batches DROP COLUMN batch_auto`.execute(h.db);
      await sql`PRAGMA user_version = 3`.execute(h.db);
      let rebuilds = 0;
      const r = await runLedgerMigrations(h.db, {
        rebuild: async (d) => {
          rebuilds += 1;
          await rebuildProjections(d);
        },
      });
      expect(rebuilds).toBe(1); // one replay, on the newest schema, not one per step
      expect(r.applied.map((a) => a.split(':')[0])).toEqual(
        Array.from({ length: LATEST_SCHEMA_VERSION - 3 }, (_, i) => String(i + 4)),
      );
      expect(await readSchemaVersion(h.db)).toBe(LATEST_SCHEMA_VERSION);
      expect(await snapshot(h)).toEqual(before);
    } finally {
      h.close();
    }
  });
});

describe('opening stock count: review carry-overs', () => {
  it('a correction that would be refused leaves the old line standing (the edit is all or nothing)', async () => {
    const h = await setup();
    try {
      const a = await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 2, expiryDate: '2028-06-30', batchNo: 'A' },
        ctxOf(h),
      );
      // A bad date, an unknown unit, no batch with automatic ids switched off, a switched-off product.
      await expect(
        replaceOpeningCount(
          h.bus,
          h.db,
          a.entryId,
          { ...base, unitQty: 3, expiryDate: '2028-02-31', batchNo: 'A' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/not a real expiry date/);
      await expect(
        replaceOpeningCount(
          h.bus,
          h.db,
          a.entryId,
          { ...base, unitLevel: 'carton', unitQty: 3, expiryDate: '2028-06-30', batchNo: 'A' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/no "carton" unit/);
      await h.bus.dispatch(
        {
          type: 'setting.changed',
          payload: { key: 'receiving.autoBatchId', value: false } as never,
        },
        ctxOf(h),
      );
      await expect(
        replaceOpeningCount(
          h.bus,
          h.db,
          a.entryId,
          { ...base, unitQty: 3, expiryDate: '2028-06-30' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/Enter the batch number/);
      await h.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p1', fields: { active: false } } },
        ctxOf(h),
      );
      await expect(
        replaceOpeningCount(
          h.bus,
          h.db,
          a.entryId,
          { ...base, unitQty: 3, expiryDate: '2028-06-30', batchNo: 'A' },
          ctxOf(h),
        ),
      ).rejects.toThrow(/switched off/);
      expect((await listOpeningEntries(h.db, 'sec-1')).map((e) => [e.id, e.unitQty])).toEqual([
        [a.entryId, 2],
      ]);
      expect(await onHand(h, 'p1')).toBe(200);
      await expectRebuildParity(h);
    } finally {
      h.close();
    }
  });

  it('the counting time must be an ISO UTC time, and not in the future', async () => {
    const h = await setup();
    try {
      await sellNoStock(h, 'p1', 3, '2026-11-28T08:00:00.000Z');
      for (const bad of [
        'yesterday',
        '2026-11-28 09:00',
        '2026-11-28T09:00:00+03:00',
        '9999-12-31T00:00:00.000Z',
      ]) {
        await expect(
          recordOpeningCount(
            h.bus,
            h.db,
            {
              ...base,
              unitLevel: 'tablet',
              unitQty: 5,
              expiryDate: '2028-06-30',
              batchNo: 'A',
              countedAtIso: bad,
            },
            ctxOf(h),
          ),
        ).rejects.toThrow();
      }
      // The sale is still owed: nothing was absorbed by a bad time.
      const open = await h.db
        .selectFrom('unallocated_stock_movements')
        .select('qty_base')
        .where('reconciled_batch_id', 'is', null)
        .execute();
      expect(open.map((r) => r.qty_base)).toEqual([-3]);
      expect(await onHand(h, 'p1')).toBe(0);
    } finally {
      h.close();
    }
  });

  it('every migration step can run twice on a populated database (the runner repeats them after a power cut)', async () => {
    const h = await setup();
    try {
      const { LEDGER_MIGRATIONS } = await import('@dawa/db');
      await recordOpeningCount(
        h.bus,
        h.db,
        { ...base, unitQty: 1, expiryDate: '2028-06-30' },
        ctxOf(h),
      );
      await sellNoStock(h, 'p2', 2, '2026-11-28T08:00:00.000Z');
      const before = await snapshot(h);
      for (const m of LEDGER_MIGRATIONS) {
        await h.db.transaction().execute((trx) => m.up(trx));
        await h.db.transaction().execute((trx) => m.up(trx));
      }
      expect(await snapshot(h)).toEqual(before);
    } finally {
      h.close();
    }
  });
});

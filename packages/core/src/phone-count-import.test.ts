import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';
import {
  reviewCountFile,
  buildCountFile,
  parseCountFile,
  phoneLineIds,
  phoneSectionId,
  type CountLine,
} from './count-transfer.js';
import { listOpeningEntries, OpeningCountError } from './opening-count.js';
import { importPhoneCount, isPhoneCountImported } from './phone-count-import.js';
import { rebuildProjections } from './projections.js';
import { addProduct, setupHarness, type TestHarness } from './test-harness.js';

const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const ctxOf = (h: TestHarness) => h.ctx({ nowMs: NOW });

const line = (over: Partial<CountLine> = {}): CountLine => ({
  lineId: 'LINE0000000000000000000001',
  countedAt: '2026-12-03T09:00:00.000Z',
  barcode: '6001234567890',
  productId: 'p1',
  unitLevel: 'box',
  unitQty: 2,
  expiry: '2028-06-30',
  batchNo: 'AB1',
  costPerUnitUgx: 20_000,
  ...over,
});

async function makeFile(lines: CountLine[], fileId = 'FILE000001') {
  const built = await buildCountFile({
    fileId,
    packId: null,
    packCreatedAt: null,
    counter: 'Grace',
    section: 'Shelf A',
    startedAt: '2026-12-03T08:00:00.000Z',
    exportedAt: '2026-12-03T10:00:00.000Z',
    lines,
  });
  const parsed = await parseCountFile(JSON.stringify(built));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.value;
}

async function setup(): Promise<TestHarness> {
  const h = await setupHarness();
  await addProduct(h, 'p1', { brandName: 'Amoxyl' });
  await h.bus.dispatch(
    {
      type: 'shift.opened',
      payload: {
        shiftId: 'shift-1',
        userId: 'usr-clerk',
        openingFloatUgx: 0,
        openedAt: '2026-12-03T06:00:00.000Z',
      },
    },
    ctxOf(h),
  );
  return h;
}

async function sellNoStock(h: TestHarness, qty: number, createdAt: string, id: string) {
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
            productId: 'p1',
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

const onHand = async (h: TestHarness): Promise<number> =>
  Number(
    (
      await h.db
        .selectFrom('stock_levels')
        .select((eb) => eb.fn.sum<number>('qty_base').as('q'))
        .where('product_id', '=', 'p1')
        .executeTakeFirst()
    )?.q ?? 0,
  );

describe('importing a phone count', () => {
  it('turns accepted lines into normal opening counts with the phone time and the counter name', async () => {
    const h = await setup();
    try {
      const file = await makeFile([
        line(),
        line({
          lineId: 'LINE0000000000000000000002',
          unitLevel: 'tablet',
          unitQty: 30,
          batchNo: '',
        }),
      ]);
      const res = await importPhoneCount(
        h.bus,
        h.db,
        file,
        [
          { index: 0, productId: 'p1', unitLevel: 'box' },
          { index: 1, productId: 'p1', unitLevel: 'tablet' },
        ],
        ctxOf(h),
      );
      expect(res).toMatchObject({ imported: 2, failed: [], finished: true });
      expect(await onHand(h)).toBe(230);
      const entries = await listOpeningEntries(h.db, phoneSectionId(file.contentHash));
      expect(entries).toHaveLength(2);
      const first = entries.find((e) => e.unitLevel === 'box');
      expect(first).toMatchObject({
        id: phoneLineIds((file.lines[0] as CountLine).lineId).entryId,
        countedAt: '2026-12-03T09:00:00.000Z',
        batchNo: 'AB1',
      });
      // The no-batch line got an automatic batch id, as on the PC.
      expect(entries.find((e) => e.unitLevel === 'tablet')?.batchAuto).toBe(true);
      // The audit can say who counted it and when.
      const op = await h.db
        .selectFrom('ops')
        .select('payload')
        .where('type', '=', 'opening_stock.counted')
        .execute();
      const payloads = op.map((o) => JSON.parse(o.payload as string) as Record<string, unknown>);
      expect(
        payloads.every(
          (p) => p['counterName'] === 'Grace' && p['importFileHash'] === file.contentHash,
        ),
      ).toBe(true);
      const section = await h.db
        .selectFrom('opening_count_sections')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(section).toMatchObject({ label: 'Shelf A · Grace', finished_at: expect.any(String) });
      // A rebuild from the ops gives the same stock.
      const before = (
        await sql.raw('SELECT * FROM opening_count_entries ORDER BY id').execute(h.db)
      ).rows;
      await rebuildProjections(h.db);
      expect(
        (await sql.raw('SELECT * FROM opening_count_entries ORDER BY id').execute(h.db)).rows,
      ).toEqual(before);
    } finally {
      h.close();
    }
  });

  it('refuses the same file a second time, and says so before anything is written', async () => {
    const h = await setup();
    try {
      const file = await makeFile([line()]);
      const d = [{ index: 0, productId: 'p1', unitLevel: 'box' }];
      await importPhoneCount(h.bus, h.db, file, d, ctxOf(h));
      expect(await isPhoneCountImported(h.db, file.contentHash)).toBe(true);
      await expect(importPhoneCount(h.bus, h.db, file, d, ctxOf(h))).rejects.toThrow(
        /already imported/,
      );
      expect(await onHand(h)).toBe(200);
      // The same file arriving under another name is the same file (the hash is of the content).
      const same = await parseCountFile(JSON.stringify(file));
      expect(same.ok && same.value.contentHash).toBe(file.contentHash);
    } finally {
      h.close();
    }
  });

  it('a later export of the same lines is a different file, but its old lines are not counted again', async () => {
    const h = await setup();
    try {
      const first = await makeFile([line()], 'FILE000001');
      await importPhoneCount(
        h.bus,
        h.db,
        first,
        [{ index: 0, productId: 'p1', unitLevel: 'box' }],
        ctxOf(h),
      );
      const second = await makeFile(
        [line(), line({ lineId: 'LINE0000000000000000000002', unitQty: 1, batchNo: 'ZZ' })],
        'FILE000002',
      );
      expect(second.contentHash).not.toBe(first.contentHash);
      const entries = await listOpeningEntries(h.db, phoneSectionId(first.contentHash));
      const rows = reviewCountFile(second, {
        products: new Map([
          [
            'p1',
            {
              id: 'p1',
              name: 'Amoxyl',
              active: true,
              units: [
                { level: 'box', name: 'Box', baseQty: 100 },
                { level: 'tablet', name: 'Tablet', baseQty: 1 },
              ],
            },
          ],
        ]),
        barcodeToProductId: new Map(),
        existing: entries.map((e) => ({
          entryId: e.id,
          productId: e.productId,
          expiryDate: e.expiryDate,
          batchNo: e.batchNo,
          unitLevel: e.unitLevel,
          unitQty: e.unitQty,
          sectionLabel: 'Shelf A · Grace',
        })),
        nowMs: NOW,
        todayIso: '2026-12-03',
      });
      expect(rows[0]?.flags).toContain('already_imported');
      expect(rows[1]?.defaultAccept).toBe(true);
      // Even if someone ticks the old line, it is skipped (same line id), not counted twice.
      const res = await importPhoneCount(
        h.bus,
        h.db,
        second,
        [
          { index: 0, productId: 'p1', unitLevel: 'box' },
          { index: 1, productId: 'p1', unitLevel: 'box' },
        ],
        ctxOf(h),
      );
      expect(res).toMatchObject({ imported: 1, alreadyThere: 1, finished: true });
      expect(await onHand(h)).toBe(300);
    } finally {
      h.close();
    }
  });

  it('reconciles sales exactly like a count made on the PC: before the phone count is absorbed, after it is charged', async () => {
    const h = await setup();
    try {
      await sellNoStock(h, 3, '2026-12-03T08:00:00.000Z', 'a'); // sold before the phone counted
      await sellNoStock(h, 2, '2026-12-03T10:30:00.000Z', 'b'); // sold after, before the import
      const file = await makeFile([line({ unitLevel: 'tablet', unitQty: 50 })]);
      await importPhoneCount(
        h.bus,
        h.db,
        file,
        [{ index: 0, productId: 'p1', unitLevel: 'tablet' }],
        ctxOf(h),
      );
      const [entry] = await listOpeningEntries(h.db, phoneSectionId(file.contentHash));
      expect(entry).toMatchObject({ absorbedBase: 3, reconciledBase: 2 });
      expect(await onHand(h)).toBe(48);
    } finally {
      h.close();
    }
  });

  it('never lets a phone clock that ran ahead swallow sales that are still owed', async () => {
    const h = await setup();
    try {
      await sellNoStock(h, 4, '2026-12-03T11:00:00.000Z', 'c');
      const file = await makeFile([
        line({ unitLevel: 'tablet', unitQty: 50, countedAt: '2026-12-03T18:00:00.000Z' }),
      ]);
      await importPhoneCount(
        h.bus,
        h.db,
        file,
        [{ index: 0, productId: 'p1', unitLevel: 'tablet' }],
        ctxOf(h),
      );
      const [entry] = await listOpeningEntries(h.db, phoneSectionId(file.contentHash));
      expect(entry?.countedAt).toBe('2026-12-03T12:00:00.000Z');
      expect(entry).toMatchObject({ absorbedBase: 4 });
    } finally {
      h.close();
    }
  });

  it('keeps a half-finished import open, lets it resume, and then closes it', async () => {
    const h = await setup();
    try {
      await addProduct(h, 'p2', { brandName: 'Zinc' });
      const file = await makeFile([
        line(),
        line({ lineId: 'LINE0000000000000000000002', productId: 'p2' }),
      ]);
      // p2 is switched off: that line fails, the other goes in, the file is NOT marked imported.
      await h.bus.dispatch(
        { type: 'product.upserted', payload: { productId: 'p2', fields: { active: false } } },
        ctxOf(h),
      );
      const d = [
        { index: 0, productId: 'p1', unitLevel: 'box' },
        { index: 1, productId: 'p2', unitLevel: 'box' },
      ];
      const res = await importPhoneCount(h.bus, h.db, file, d, ctxOf(h));
      expect(res.imported).toBe(1);
      expect(res.failed).toHaveLength(1);
      expect(res.finished).toBe(false);
      expect(await isPhoneCountImported(h.db, file.contentHash)).toBe(false);
      // Untick the bad line and run it again: the good line is not doubled, and the file closes.
      const again = await importPhoneCount(
        h.bus,
        h.db,
        file,
        [d[0] as (typeof d)[number]],
        ctxOf(h),
      );
      expect(again).toMatchObject({ imported: 0, alreadyThere: 1, finished: true });
      expect(await onHand(h)).toBe(200);
      expect(await isPhoneCountImported(h.db, file.contentHash)).toBe(true);
    } finally {
      h.close();
    }
  });

  it('says "nothing new" instead of failing when every ticked line was imported from an earlier file', async () => {
    const h = await setup();
    try {
      const first = await makeFile([line()], 'FILE000001');
      await importPhoneCount(
        h.bus,
        h.db,
        first,
        [{ index: 0, productId: 'p1', unitLevel: 'box' }],
        ctxOf(h),
      );
      const again = await makeFile([line()], 'FILE000002');
      const res = await importPhoneCount(
        h.bus,
        h.db,
        again,
        [{ index: 0, productId: 'p1', unitLevel: 'box' }],
        ctxOf(h),
      );
      expect(res).toMatchObject({
        imported: 0,
        alreadyThere: 1,
        finished: false,
        nothingNew: true,
      });
      expect(await onHand(h)).toBe(200);
    } finally {
      h.close();
    }
  });

  it('refuses nothing-chosen and out-of-range choices', async () => {
    const h = await setup();
    try {
      const file = await makeFile([line()]);
      await expect(importPhoneCount(h.bus, h.db, file, [], ctxOf(h))).rejects.toBeInstanceOf(
        OpeningCountError,
      );
      await expect(
        importPhoneCount(
          h.bus,
          h.db,
          file,
          [{ index: 5, productId: 'p1', unitLevel: 'box' }],
          ctxOf(h),
        ),
      ).rejects.toThrow(/not in the file/);
    } finally {
      h.close();
    }
  });
});

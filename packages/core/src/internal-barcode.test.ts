import { describe, expect, it } from 'vitest';
import {
  assignInternalBarcode,
  assignInternalBarcodesToAll,
  cryptoDigits,
  ean13CheckDigit,
  isInternalBarcode,
  isValidEan13,
  makeInternalEan13,
  productsWithoutBarcode,
  uniqueInternalBarcode,
} from './internal-barcode.js';
import { parseScanInput } from './gs1.js';
import { rebuildProjections } from './projections.js';
import { addProduct, setupHarness, TEST_UNITS } from './test-harness.js';

describe('internal EAN-13: check digit', () => {
  it('computes the GS1 check digit', () => {
    // Real GS1 examples.
    expect(ean13CheckDigit('400638133393')).toBe(1);
    expect(ean13CheckDigit('590123412345')).toBe(7);
    expect(ean13CheckDigit('200000000000')).toBe(8); // 2 x 1 = 2, so 10 - 2
    expect(ean13CheckDigit('200000000001')).toBe(5); // 2 + 1 x 3 = 5, so 10 - 5
    expect(() => ean13CheckDigit('12345')).toThrow();
  });

  it('validates a whole code', () => {
    expect(isValidEan13('4006381333931')).toBe(true);
    expect(isValidEan13('4006381333932')).toBe(false);
    expect(isValidEan13('400638133393')).toBe(false);
    expect(isValidEan13('40063813339a1')).toBe(false);
  });

  it('every second digit and payload gives a valid code in the 20 to 29 range, and nothing else is internal', () => {
    for (let second = 0; second <= 9; second += 1) {
      const code = makeInternalEan13(() => `${String(second)}12345678901`.slice(0, 11));
      expect(code).toHaveLength(13);
      expect(code.startsWith(`2${String(second)}`)).toBe(true);
      expect(isValidEan13(code)).toBe(true);
      expect(isInternalBarcode(code)).toBe(true);
    }
    expect(isInternalBarcode('4006381333931')).toBe(false); // a manufacturer's code
    expect(isInternalBarcode('1000000000008')).toBe(false);
    expect(isInternalBarcode('2000000000009')).toBe(false); // right prefix, wrong check digit (should be 8)
  });

  it('looks like a plain EAN-13 to the scanner, never as GS1 data (prefix 21 is an AI)', () => {
    for (const code of [
      makeInternalEan13(() => '10000000000'),
      makeInternalEan13(() => '12345678901'),
    ]) {
      expect(code.startsWith('21')).toBe(true);
      expect(parseScanInput(code)).toMatchObject({ kind: 'barcode', symbology: 'EAN13', code });
    }
  });

  it('draws unique valid codes from the crypto source', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      const c = makeInternalEan13(cryptoDigits);
      expect(isInternalBarcode(c)).toBe(true);
      seen.add(c);
    }
    expect(seen.size).toBe(2000);
  });

  it('retries a taken code and gives up after the limit', async () => {
    const sources = ['00000000001', '00000000001', '00000000002'];
    let i = 0;
    const taken = new Set<string>();
    const first = makeInternalEan13(() => '00000000001');
    taken.add(first);
    const code = await uniqueInternalBarcode(
      (c) => Promise.resolve(taken.has(c)),
      () => sources[i++] ?? '99999999999',
    );
    expect(code).not.toBe(first);
    await expect(
      uniqueInternalBarcode(() => Promise.resolve(true), cryptoDigits, 3),
    ).rejects.toThrow(/free internal barcode/);
  });
});

describe('internal EAN-13: assigning to products', () => {
  it('assigns one code per product without a barcode, unique, scannable, and rebuilds identically', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p-has', { brandName: 'Has Code' });
      await h.bus.dispatch(
        {
          type: 'product_barcode.upserted',
          payload: {
            barcodeId: 'bc-real',
            productId: 'p-has',
            code: '4006381333931',
            symbology: 'EAN13',
            unitLevel: 'box',
          },
        },
        h.ctx(),
      );
      await addProduct(h, 'p-unit', { brandName: 'Unit Code' }, [
        { level: 'tablet', name: 'Tablet', baseQty: 1, sellPriceUgx: 100, splittable: true },
      ]);
      await h.bus.dispatch(
        {
          type: 'product_unit.upserted',
          payload: {
            productId: 'p-unit',
            level: 'tablet',
            name: 'Tablet',
            baseQty: 1,
            sellPriceUgx: 100,
            barcode: '5901234123457',
            splittable: true,
          },
        },
        h.ctx(),
      );
      for (let i = 0; i < 30; i += 1)
        await addProduct(h, `p-${String(i)}`, { brandName: `Item ${String(i).padStart(2, '0')}` });

      const todo = await productsWithoutBarcode(h.db);
      expect(todo).toHaveLength(30);
      expect(todo.every((p) => p.unitLevel === 'box')).toBe(true); // the largest unit

      // A digit source that collides on purpose: every first draw is the same code.
      let calls = 0;
      const digits = () =>
        calls++ % 2 === 0 ? '12345678901' : String(100_000_000_00 + calls).slice(0, 11);
      const progress: number[] = [];
      const done = await assignInternalBarcodesToAll(h.bus, h.db, h.ctx(), {
        digits,
        onProgress: (d) => progress.push(d),
      });
      expect(done).toHaveLength(30);
      expect(progress.at(-1)).toBe(30);
      const codes = done.map((d) => d.code);
      expect(new Set(codes).size).toBe(30);
      expect(codes.every(isInternalBarcode)).toBe(true);

      const rows = await h.db
        .selectFrom('product_barcodes')
        .selectAll()
        .where('product_id', 'like', 'p-%')
        .execute();
      expect(rows.filter((r) => isInternalBarcode(r.code))).toHaveLength(30);
      expect(rows.find((r) => r.product_id === 'p-has')?.code).toBe('4006381333931'); // untouched

      // Run again: nothing left to do, nothing changes.
      expect(await assignInternalBarcodesToAll(h.bus, h.db, h.ctx())).toEqual([]);

      const before = await h.db.selectFrom('product_barcodes').selectAll().orderBy('id').execute();
      await rebuildProjections(h.db);
      expect(await h.db.selectFrom('product_barcodes').selectAll().orderBy('id').execute()).toEqual(
        before,
      );
    } finally {
      h.close();
    }
  });

  it('one product at a time, and the ledger refuses a code that already belongs to another product', async () => {
    const h = await setupHarness();
    try {
      await addProduct(h, 'p1', {}, TEST_UNITS);
      await addProduct(h, 'p2', {}, TEST_UNITS);
      const code = await assignInternalBarcode(
        h.bus,
        h.db,
        { id: 'p1', unitLevel: 'box' },
        h.ctx(),
      );
      expect(isInternalBarcode(code)).toBe(true);
      expect(await h.bus.findBarcodeProductId(code)).toBe('p1');
      expect((await productsWithoutBarcode(h.db)).map((p) => p.id)).toEqual(['p2']);
      // Same digits again: the helper sees the clash and draws another.
      const again = await assignInternalBarcode(
        h.bus,
        h.db,
        { id: 'p2', unitLevel: 'box' },
        h.ctx(),
        {
          digits: (() => {
            let first = true;
            return () => {
              const d = first ? code.slice(1, 12) : '55555555555';
              first = false;
              return d;
            };
          })(),
        },
      );
      expect(again).not.toBe(code);
    } finally {
      h.close();
    }
  });
});

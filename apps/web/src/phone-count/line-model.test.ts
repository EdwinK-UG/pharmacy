import { describe, expect, it } from 'vitest';
import { buildLine, signatures, unsentLines } from './line-model.js';

const base = {
  lineId: 'LINE000000000000000000001',
  countedAt: '2026-12-03T09:00:00.000Z',
  todayIso: '2026-12-03',
};
const values = {
  qty: '3',
  unitLevel: 'box',
  expiry: '06/2028',
  noExpiry: false,
  batch: ' B1 ',
  cost: '',
};
const known = { productId: 'p1', barcode: '6001', mayHaveNoExpiry: false };

describe('a phone line follows the desktop count rules', () => {
  it('builds a known-product line', () => {
    const r = buildLine({ ...base, item: known, values });
    expect(r).toMatchObject({
      ok: true,
      expired: false,
      line: {
        productId: 'p1',
        unitQty: 3,
        unitLevel: 'box',
        expiry: '2028-06-30',
        batchNo: 'B1',
        costPerUnitUgx: null,
      },
    });
  });

  it('needs a whole quantity above zero, a real expiry, and a whole-UGX cost', () => {
    for (const [over, text] of [
      [{ qty: '0' }, /whole number/],
      [{ qty: '2.5' }, /whole number/],
      [{ expiry: '' }, /Expiry is required/],
      [{ expiry: '13/2028' }, /MM\/YYYY/],
      [{ cost: 'abc' }, /whole UGX/],
    ] as const) {
      const r = buildLine({ ...base, item: known, values: { ...values, ...over } });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toMatch(text);
    }
  });

  it('counts an expired pack but says so', () => {
    const r = buildLine({ ...base, item: known, values: { ...values, expiry: '01/2020' } });
    expect(r).toMatchObject({ ok: true, expired: true });
  });

  it('only a non-medicine (or a new item) may have no expiry', () => {
    const noExp = { ...values, expiry: '', noExpiry: true };
    expect(buildLine({ ...base, item: known, values: noExp }).ok).toBe(false);
    const r = buildLine({ ...base, item: { ...known, mayHaveNoExpiry: true }, values: noExp });
    expect(r).toMatchObject({ ok: true, line: { expiry: '9999-12-31' }, expired: false });
  });

  it('records an unknown barcode as a new item with the typed name and the barcode', () => {
    const r = buildLine({
      ...base,
      item: {
        newItem: { name: ' Mystery Syrup ', ndaNo: 'NDA/1' },
        barcode: '6000000000017',
        mayHaveNoExpiry: true,
      },
      values: { ...values, unitLevel: 'pack', cost: '1,500' },
    });
    expect(r).toMatchObject({
      ok: true,
      line: {
        barcode: '6000000000017',
        newItem: { name: 'Mystery Syrup', ndaNo: 'NDA/1' },
        unitLevel: 'pack',
        costPerUnitUgx: 1500,
      },
    });
    expect((r.ok && r.line.productId) ?? undefined).toBeUndefined();
    const noName = buildLine({
      ...base,
      item: { newItem: { name: ' ' }, barcode: '600', mayHaveNoExpiry: true },
      values: { ...values, unitLevel: 'pack' },
    });
    expect(!noName.ok && noName.error).toMatch(/name of the item/);
  });
});

describe('lines not yet sent', () => {
  const mk = (id: string, qty: number) => {
    const r = buildLine({
      ...base,
      lineId: id,
      item: known,
      values: { ...values, qty: String(qty) },
    });
    if (!r.ok) throw new Error(r.error);
    return r.line;
  };

  it('everything is unsent before the first send', () => {
    expect(unsentLines([mk('LINE000001', 1)], undefined)).toHaveLength(1);
  });

  it('after a send, a line added or edited later is unsent again', () => {
    const a = mk('LINE000001', 1);
    const sent = signatures([a]);
    expect(unsentLines([a], sent)).toEqual([]);
    const added = mk('LINE000002', 4);
    expect(unsentLines([a, added], sent).map((l) => l.lineId)).toEqual(['LINE000002']);
    const edited = mk('LINE000001', 9);
    expect(unsentLines([edited], sent).map((l) => l.lineId)).toEqual(['LINE000001']);
    expect(unsentLines([], sent)).toEqual([]);
  });
});

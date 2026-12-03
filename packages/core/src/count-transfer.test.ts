import { describe, expect, it } from 'vitest';
import {
  buildCountFile,
  buildCountPack,
  COUNT_FILE_FORMAT,
  COUNT_TRANSFER_VERSION,
  countFileName,
  parseCountFile,
  parseCountPack,
  phoneLineIds,
  reviewCountFile,
  stableStringify,
  type CountLine,
  type ReviewContext,
} from './count-transfer.js';

const UNITS = [
  { level: 'tablet', name: 'Tablet', baseQty: 1 },
  { level: 'box', name: 'Box (100)', baseQty: 100 },
];
const PRODUCT = {
  id: 'p1',
  name: 'Amoxyl',
  strength: '500 mg',
  form: 'capsule',
  kind: 'medicine',
  barcodes: ['6001234567890'],
  units: UNITS,
};

const line = (over: Partial<CountLine> = {}): CountLine => ({
  lineId: 'LINE0000000000000000000001',
  countedAt: '2026-12-03T09:00:00.000Z',
  barcode: '6001234567890',
  productId: 'p1',
  unitLevel: 'box',
  unitQty: 2,
  expiry: '2028-06-30',
  batchNo: 'AB1',
  costPerUnitUgx: null,
  ...over,
});

async function fileWith(lines: CountLine[]) {
  return buildCountFile({
    fileId: 'FILE000001',
    packId: 'PACK000001',
    packCreatedAt: '2026-12-03T07:00:00.000Z',
    counter: 'Grace',
    section: 'Shelf A',
    startedAt: '2026-12-03T08:00:00.000Z',
    exportedAt: '2026-12-03T10:00:00.000Z',
    lines,
  });
}

const ctx = (over: Partial<ReviewContext> = {}): ReviewContext => ({
  products: new Map([['p1', { id: 'p1', name: 'Amoxyl', active: true, units: UNITS }]]),
  barcodeToProductId: new Map([['6001234567890', 'p1']]),
  existing: [],
  nowMs: Date.parse('2026-12-03T12:00:00.000Z'),
  todayIso: '2026-12-03',
  ...over,
});

describe('count pack', () => {
  it('has no prices, stock, sales or customers, and a stable hash', async () => {
    const pack = await buildCountPack({
      packId: 'PACK000001',
      createdAt: '2026-12-03T07:00:00.000Z',
      products: [PRODUCT],
    });
    const text = JSON.stringify(pack);
    expect(text).not.toMatch(/price|sell|stock|customer|cost|sale/i);
    expect(pack.version).toBe(COUNT_TRANSFER_VERSION);
    const again = await buildCountPack({
      packId: 'PACK000001',
      createdAt: '2026-12-03T07:00:00.000Z',
      products: [{ ...PRODUCT }],
    });
    expect(again.contentHash).toBe(pack.contentHash);
    const parsed = await parseCountPack(text);
    expect(parsed.ok).toBe(true);
  });

  it('refuses a file edited after it was made, a cut-off file, and the wrong kind of file', async () => {
    const pack = await buildCountPack({
      packId: 'PACK000001',
      createdAt: '2026-12-03T07:00:00.000Z',
      products: [PRODUCT],
    });
    const edited = JSON.stringify({ ...pack, products: [{ ...PRODUCT, name: 'Other' }] });
    const r1 = await parseCountPack(edited);
    expect(r1.ok).toBe(false);
    expect(!r1.ok && r1.error).toMatch(/content hash/);
    const cut = await parseCountPack(JSON.stringify(pack).slice(0, 80));
    expect(cut.ok).toBe(false);
    const file = await fileWith([line()]);
    const r3 = await parseCountPack(JSON.stringify(file));
    expect(!r3.ok && r3.error).toMatch(/phone count file, not a count pack/);
  });
});

describe('count file', () => {
  it('round-trips, and its hash does not depend on key order', async () => {
    const file = await fileWith([
      line(),
      line({ lineId: 'LINE0000000000000000000002', unitQty: 1 }),
    ]);
    const parsed = await parseCountFile(JSON.stringify(file));
    expect(parsed.ok && parsed.value.lines).toHaveLength(2);
    // Same content, keys written in another order: still valid.
    const shuffled = JSON.parse(JSON.stringify(file)) as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(shuffled).reverse());
    expect((await parseCountFile(JSON.stringify(reordered))).ok).toBe(true);
    expect(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
  });

  it('refuses a newer version with a plain message', async () => {
    const file = await fileWith([line()]);
    const newer = JSON.stringify({ ...file, version: COUNT_TRANSFER_VERSION + 1 });
    const r = await parseCountFile(newer);
    expect(!r.ok && r.error).toMatch(/newer DawaTill/);
  });

  it('refuses a changed quantity (hash mismatch) and a missing hash', async () => {
    const file = await fileWith([line()]);
    const bumped = JSON.parse(JSON.stringify(file)) as { lines: Array<{ unitQty: number }> };
    (bumped.lines[0] as { unitQty: number }).unitQty = 200;
    expect((await parseCountFile(JSON.stringify(bumped))).ok).toBe(false);
    const { contentHash: _h, ...noHash } = file;
    const r = await parseCountFile(JSON.stringify(noHash));
    expect(!r.ok && r.error).toMatch(/no content hash/);
    expect((await parseCountFile('not json')).ok).toBe(false);
    expect((await parseCountFile('[1,2]')).ok).toBe(false);
  });

  it('validates the lines even when the hash is right (someone made the file by hand)', async () => {
    const bad: Array<[string, Partial<CountLine>]> = [
      ['a zero quantity', { unitQty: 0 }],
      ['a fractional quantity', { unitQty: 1.5 }],
      ['an impossible expiry', { expiry: '2028-02-30' }],
      ['a negative cost', { costPerUnitUgx: -1 }],
      ['a product and a new item', { newItem: { name: 'Thing' } }],
      ['neither a product nor a new item', { productId: undefined }],
    ];
    for (const [what, over] of bad) {
      const body = {
        format: COUNT_FILE_FORMAT,
        version: 1,
        fileId: 'FILE000001',
        packId: null,
        packCreatedAt: null,
        counter: 'Grace',
        section: '',
        startedAt: '2026-12-03T08:00:00.000Z',
        exportedAt: '2026-12-03T10:00:00.000Z',
        lines: [{ ...line(), ...over }],
      };
      const { sha256Hex } = await import('./hash-chain.js');
      const text = JSON.stringify({ ...body, contentHash: await sha256Hex(stableStringify(body)) });
      const r = await parseCountFile(text);
      expect(r.ok, what).toBe(false);
    }
    // And the phone cannot even build one.
    await expect(fileWith([line({ unitQty: 0 })])).rejects.toThrow();
    await expect(
      fileWith([line({ productId: undefined, newItem: { name: 'Thing' }, unitLevel: 'box' })]),
    ).rejects.toThrow(/packs or pieces/);
  });

  it('refuses a counter with no name', async () => {
    await expect(
      buildCountFile({
        fileId: 'FILE000001',
        packId: null,
        packCreatedAt: null,
        counter: '  ',
        section: '',
        startedAt: '2026-12-03T08:00:00.000Z',
        exportedAt: '2026-12-03T10:00:00.000Z',
        lines: [],
      }),
    ).rejects.toThrow();
  });

  it('names the file after the section, the counter and the day', async () => {
    const file = await fileWith([line()]);
    expect(countFileName(file)).toBe('count-shelf-a-grace-2026-12-03.dawacount.json');
  });
});

describe('reviewing a phone count', () => {
  it('accepts a plain line by default and matches a pack product', async () => {
    const file = await fileWith([line()]);
    const [row] = reviewCountFile(file, ctx());
    expect(row).toMatchObject({
      productId: 'p1',
      matchedBy: 'product',
      unitLevel: 'box',
      flags: [],
      defaultAccept: true,
    });
  });

  it('flags new items, and matches a "new" line by barcode when the product exists by now', async () => {
    const file = await fileWith([
      line({
        lineId: 'LINE0000000000000000000002',
        productId: undefined,
        newItem: { name: 'Mystery' },
        barcode: '999',
        unitLevel: 'pack',
      }),
      line({
        lineId: 'LINE0000000000000000000003',
        productId: undefined,
        newItem: { name: 'Amoxyl 500' },
        unitLevel: 'piece',
      }),
    ]);
    const [a, b] = reviewCountFile(file, ctx());
    expect(a).toMatchObject({ productId: null, flags: ['new_item'], defaultAccept: false });
    expect(b).toMatchObject({
      productId: 'p1',
      matchedBy: 'barcode',
      unitLevel: 'tablet',
      defaultAccept: true,
    });
  });

  it('flags expired packs but still lets them be counted', () => {
    return fileWith([line({ expiry: '2026-01-31' })]).then((file) => {
      const [row] = reviewCountFile(file, ctx());
      expect(row?.flags).toEqual(['expired']);
      expect(row?.defaultAccept).toBe(true);
    });
  });

  it('flags duplicates against lines already counted here or from another phone', async () => {
    const file = await fileWith([
      line(),
      line({ lineId: 'LINE0000000000000000000002', expiry: '2029-01-31', batchNo: 'Z9' }),
    ]);
    const existing = [
      {
        entryId: 'oc-1',
        productId: 'p1',
        expiryDate: '2028-06-30',
        batchNo: 'AB1',
        unitLevel: 'box',
        unitQty: 2,
        sectionLabel: 'Fridge',
      },
    ];
    const [dup, other] = reviewCountFile(file, ctx({ existing }));
    expect(dup?.flags).toContain('exact_duplicate');
    expect(dup?.defaultAccept).toBe(false);
    expect(dup?.alsoCounted).toEqual(['2 box in Fridge']);
    expect(other?.flags).toEqual(['also_counted']);
    expect(other?.defaultAccept).toBe(true);
  });

  it('recognises lines imported earlier from a re-export, and a double scan inside one file', async () => {
    const l1 = line();
    const file = await fileWith([l1, line({ lineId: 'LINE0000000000000000000002' })]);
    const existing = [
      {
        entryId: phoneLineIds(l1.lineId).entryId,
        productId: 'p1',
        expiryDate: '2028-06-30',
        batchNo: 'AB1',
        unitLevel: 'box',
        unitQty: 2,
        sectionLabel: 'Shelf A · Grace',
      },
    ];
    const rows = reviewCountFile(file, ctx({ existing }));
    expect(rows[0]?.flags).toContain('already_imported');
    expect(rows[0]?.defaultAccept).toBe(false);
    const dbl = reviewCountFile(file, ctx());
    expect(dbl[1]?.flags).toContain('repeat_in_file');
    expect(dbl[1]?.defaultAccept).toBe(false);
  });

  it('flags a unit the product does not have, a switched-off product and a clock that ran ahead', async () => {
    const file = await fileWith([
      line({ unitLevel: 'strip' }),
      line({ lineId: 'LINE0000000000000000000002', countedAt: '2026-12-03T13:00:00.000Z' }),
    ]);
    const off = new Map([['p1', { id: 'p1', name: 'Amoxyl', active: false, units: UNITS }]]);
    const [a, b] = reviewCountFile(file, ctx({ products: off }));
    expect(a?.flags).toEqual(expect.arrayContaining(['unit_unknown', 'product_off']));
    expect(b?.flags).toEqual(expect.arrayContaining(['future_time', 'product_off']));
  });
});

describe('review: a product chosen by hand', () => {
  it('points a new item at the product the owner just created, whatever its barcode', async () => {
    const file = await fileWith([
      line({ productId: undefined, newItem: { name: 'Mystery' }, barcode: '', unitLevel: 'pack' }),
    ]);
    const [before] = reviewCountFile(file, ctx());
    expect(before?.flags).toEqual(['new_item']);
    const [after] = reviewCountFile(
      file,
      ctx({ forcedProductByLine: new Map([[(file.lines[0] as CountLine).lineId, 'p1']]) }),
    );
    expect(after).toMatchObject({
      productId: 'p1',
      unitLevel: 'box',
      flags: [],
      defaultAccept: true,
    });
  });
});

describe('review: clock, changes after import, batch rule', () => {
  it('flags a count dated before the pack was made (a phone clock set in the past)', async () => {
    const file = await fileWith([line({ countedAt: '2026-12-02T09:00:00.000Z' })]);
    const [row] = reviewCountFile(file, ctx());
    expect(row?.flags).toContain('past_time');
    expect(row?.defaultAccept).toBe(false);
  });

  it('says so when a line already imported was changed on the phone afterwards', async () => {
    const l = line({ unitQty: 5 });
    const file = await fileWith([l]);
    const existing = [
      {
        entryId: phoneLineIds(l.lineId).entryId,
        productId: 'p1',
        expiryDate: '2028-06-30',
        batchNo: 'AB1',
        unitLevel: 'box',
        unitQty: 3,
        sectionLabel: 'x',
      },
    ];
    const [row] = reviewCountFile(file, ctx({ existing }));
    expect(row?.flags).toEqual(
      expect.arrayContaining(['already_imported', 'changed_after_import']),
    );
    expect(row?.alsoCounted[0]).toMatch(/imported as 3 box.*now says 5 box/);
    // Unchanged: only "already imported".
    const same = reviewCountFile(await fileWith([line({ unitQty: 3 })]), ctx({ existing }));
    expect(same[0]?.flags).not.toContain('changed_after_import');
  });

  it('needs a batch number when automatic batch ids are off', async () => {
    const file = await fileWith([line({ batchNo: '' })]);
    expect(reviewCountFile(file, ctx())[0]?.flags).not.toContain('batch_needed');
    const [row] = reviewCountFile(file, ctx({ autoBatchAllowed: false }));
    expect(row?.flags).toContain('batch_needed');
    expect(row?.defaultAccept).toBe(false);
  });
});

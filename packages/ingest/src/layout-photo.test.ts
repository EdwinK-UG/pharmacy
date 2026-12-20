import { describe, expect, it } from 'vitest';
import {
  estimateHeaderSlope,
  estimateRowSlope,
  estimateSlopeField,
  parsePhotoLayout,
  clusterTokensIntoRows,
  alignRowsByDrift,
  reconstructInvoiceFromPages,
  reconstructInvoiceFromPositionedTokens,
  serializePhotoLayout,
  type PhotoColumnLayout,
} from './layout.js';
import type { PositionedTextToken } from './types.js';

/** A token at (x, rowY) whose width follows its text (10 px per character). */
function tok(text: string, x: number, y: number, confidence = 0.95): PositionedTextToken {
  return { text, x, y, width: Math.max(10, text.length * 10), height: 24, confidence };
}
/** Right-aligned: the box ends at `right`. */
function rtok(text: string, right: number, y: number): PositionedTextToken {
  const w = Math.max(10, text.length * 10);
  return tok(text, right - w, y);
}

interface RowA {
  n: number;
  desc: string;
  qty: string;
  batch: string;
  exp: string;
  rate: string;
  amount: string;
}

const ROWS_A: RowA[] = [
  {
    n: 1,
    desc: 'LYNTAB PILLS',
    qty: '5 Pkt',
    batch: 'KL2305A',
    exp: '30-Sep-27',
    rate: '12,500.00',
    amount: '62,500.00',
  },
  {
    n: 2,
    desc: 'ZEDOCEF 250 TABS',
    qty: '10+2 Pkt',
    batch: 'ZX4410',
    exp: '15-Mar-28',
    rate: '3,000.00',
    amount: '30,000.00',
  },
];

function layoutAPage(
  rows: RowA[],
  withHeader: boolean,
  last: boolean,
  y0 = 100,
): PositionedTextToken[] {
  const t: PositionedTextToken[] = [];
  let y = y0;
  if (y0 === 100) {
    t.push(tok('TAX INVOICE', 500, y));
    y += 40;
    t.push(tok('NILE VALLEY PHARMA DISTRIBUTORS LTD', 300, y));
    y += 40;
    t.push(tok('Invoice No: TI/26/4100', 60, y), tok('Date: 25-Sep-2026', 700, y));
    y += 60;
  }
  if (withHeader) {
    t.push(
      tok('Sr.No', 60, y),
      tok('Description of Goods', 140, y),
      tok('Quantity', 470, y),
      tok('Batch', 580, y),
      tok('Expiry', 735, y),
      tok('Rate', 850, y),
      tok('Amount', 985, y),
      tok('Tax', 1135, y),
    );
    y += 44;
  }
  for (const r of rows) {
    t.push(
      tok(String(r.n), 62, y),
      tok(r.desc, 140, y),
      tok(r.qty, 470, y),
      tok(r.batch, 580, y),
      tok(r.exp, 735, y),
      rtok(r.rate, 960, y),
      rtok(r.amount, 1120, y),
      rtok('0%', 1185, y),
    );
    y += 42;
  }
  if (last) t.push(tok('Grand Total', 140, y + 10), rtok('92,500.00', 1120, y + 10));
  return t;
}

describe('photo layout A (Tax Invoice, dot-matrix)', () => {
  const draft = reconstructInvoiceFromPositionedTokens(layoutAPage(ROWS_A, true, true), 'T1_OCR', {
    pageWidth: 1240,
  });

  it('reads the header fields', () => {
    expect(draft.supplierName).toBe('NILE VALLEY PHARMA DISTRIBUTORS LTD');
    expect(draft.invoiceNo).toBe('TI/26/4100');
    expect(draft.invoiceDate).toBe('2026-09-25');
    expect(draft.totalUgx).toBe(92500);
  });

  it('reads every cell and ignores the Sr.No and Tax columns', () => {
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines[0]).toMatchObject({
      description: 'LYNTAB PILLS',
      invoicedQty: 5,
      freeQty: 0,
      batchNo: 'KL2305A',
      expiryDate: '2027-09-30',
      unitCostUgx: 12500,
      lineTotalUgx: 62500,
    });
    expect(draft.lines[1]).toMatchObject({ invoicedQty: 10, freeQty: 2, expiryDate: '2028-03-15' });
    // the serial number never leaks into the description, nor the tax into the amount
    expect(draft.lines[0]?.description).not.toMatch(/^1\b/);
  });
});

function layoutBPage(rows: RowA[]): PositionedTextToken[] {
  const t: PositionedTextToken[] = [];
  let y = 90;
  t.push(tok('LAKESIDE MEDICAL SUPPLIES', 70, y));
  y += 70;
  t.push(tok('Invoice No.', 80, y), tok('Dated', 660, y));
  y += 36;
  t.push(tok('LMS-20325', 80, y), tok('11-Jan-2026', 660, y));
  y += 80;
  t.push(
    tok('SI No', 85, y),
    tok('Description of Goods', 150, y),
    tok('Quantity', 680, y),
    tok('Rate', 850, y),
    tok('per', 935, y),
    tok('Amount', 1040, y),
  );
  y += 50;
  for (const r of rows) {
    t.push(
      tok(String(r.n), 85, y),
      tok(r.desc, 150, y),
      rtok(r.qty.replace(/ .*/, ' Nos'), 760, y),
      rtok(r.rate.replace(/\.00$/, ''), 900, y),
      tok('Nos', 935, y),
      rtok(r.amount.replace(/\.00$/, ''), 1130, y),
    );
    y += 40;
  }
  t.push(tok('Total', 150, y + 10), rtok('92,500', 1130, y + 10));
  return t;
}

describe('photo layout B (Tally style, no batch)', () => {
  const draft = reconstructInvoiceFromPositionedTokens(layoutBPage(ROWS_A), 'T1_OCR', {
    pageWidth: 1240,
  });
  it('reads a label-above-value header (Invoice No. / Dated)', () => {
    expect(draft.invoiceNo).toBe('LMS-20325');
    expect(draft.invoiceDate).toBe('2026-01-11');
    expect(draft.supplierName).toBe('LAKESIDE MEDICAL SUPPLIES');
  });
  it('reads lines without batch or expiry and ignores the "per" column', () => {
    expect(draft.lines).toHaveLength(2);
    expect(draft.lines[0]).toMatchObject({
      description: 'LYNTAB PILLS',
      invoicedQty: 5,
      batchNo: '',
      expiryDate: null,
      unitCostUgx: 12500,
      lineTotalUgx: 62500,
    });
    expect(draft.totalUgx).toBe(92500);
  });
});

describe('qty and batch run into one OCR box (private-run finding)', () => {
  const mergeQtyBatch = (tokens: PositionedTextToken[], rows: RowA[]): PositionedTextToken[] => {
    const out: PositionedTextToken[] = [];
    for (const t of tokens) {
      const r = rows.find((x) => x.qty === t.text && t.x === 470);
      if (r) {
        out.push({ ...t, text: `${r.qty.replace(/\s*Pkt$/, '')} Pkt${r.batch}`, width: 250 });
        continue;
      }
      if (rows.some((x) => x.batch === t.text && t.x === 580)) continue;
      out.push(t);
    }
    return out;
  };
  const rows = ROWS_A.map((r) => ({ ...r, qty: r.qty.replace('10+2 Pkt', '10 Pkt') }));
  it('reads qty and batch from the merged box, with a header and without one', () => {
    const page1 = mergeQtyBatch(layoutAPage(rows.slice(0, 1), true, false), rows);
    const page2 = mergeQtyBatch(layoutAPage(rows.slice(1), false, true, 150), rows);
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1, width: 1240 },
        { tokens: page2, width: 1240 },
      ],
      'T1_OCR',
      { flags: { cleanup: true } },
    );
    expect(d.lines).toHaveLength(2);
    expect(d.lines.map((l) => l.invoicedQty)).toEqual([5, 10]);
    expect(d.lines.map((l) => l.batchNo)).toEqual(['KL2305A', 'ZX4410']);
    expect(d.pageStats?.[1]?.source).toBe('carry');
    expect(d.pageStats?.[1]?.rows).toBeGreaterThan(0);
  });
});

describe('pairing by order is not fooled by a heading and a sub-total', () => {
  it('leaves a correct read alone when two extra lines (a heading, a charge line) make the counts equal', () => {
    const rows: RowA[] = Array.from({ length: 6 }, (_, i) => ({
      n: i + 1,
      desc: `PRODUCT ${String(i + 1)} CAPS`,
      qty: `${String(i + 2)} Pkt`,
      batch: `BT${String(1000 + i)}A`,
      exp: `28-Feb-2${String(i)}`,
      rate: '2,000.00',
      amount: `${(2000 * (i + 2)).toLocaleString('en-US')}.00`,
    }));
    const page = layoutAPage(rows, true, false);
    const lastY = Math.max(...page.map((t) => t.y));
    const topY = 284; // first table row
    // a heading one line above the first row would collide: move the table down one line
    const shifted = page.map((t) => (t.y >= topY ? { ...t, y: t.y + 42 } : t));
    const heading = tok('TABLETS', 140, topY);
    const subtotal = [
      tok('Carriage charges', 700, lastY + 42 + 42),
      rtok('54,000.00', 1120, lastY + 42 + 42),
    ];
    const d = reconstructInvoiceFromPages(
      [{ tokens: [...shifted, heading, ...subtotal], width: 1240 }],
      'T1_OCR',
      { flags: { cleanup: true } },
    );
    expect(d.pageStats[0]?.pairedByOrder).toBe(false);
    const named = d.lines.filter((l) => l.description.startsWith('PRODUCT'));
    expect(named.map((l) => l.invoicedQty)).toEqual([2, 3, 4, 5, 6, 7]);
  });
});

describe('qty at the front of the batch cell', () => {
  const page = (amount: string) =>
    layoutAPage(
      [
        {
          n: 1,
          desc: 'PRODUCT ONE TABS',
          qty: '',
          batch: '5 BT1001A',
          exp: '28-Feb-27',
          rate: '2,000.00',
          amount,
        },
        {
          n: 2,
          desc: 'PRODUCT TWO TABS',
          qty: '3 Pkt',
          batch: 'BT1002A',
          exp: '28-Feb-27',
          rate: '2,000.00',
          amount: '6,000.00',
        },
      ],
      true,
      false,
    );
  const run = (amount: string, cleanup = true) =>
    reconstructInvoiceFromPages([{ tokens: page(amount), width: 1240 }], 'T1_OCR', {
      flags: { cleanup },
    });
  it('takes the number as qty only when number x rate = amount', () => {
    const d = run('10,000.00');
    expect(d.lines[0]).toMatchObject({ invoicedQty: 5, batchNo: 'BT1001A' });
    expect(d.pageStats[0]?.qtyFromBatchCell).toBe(1);
    const conf = d.confidences.find((c) => c.lineIndex === 0 && c.field === 'invoicedQty');
    expect(conf?.confidence).toBeLessThanOrEqual(0.6);
  });
  it('leaves the cells alone when the arithmetic does not agree', () => {
    const d = run('9,000.00');
    expect(d.pageStats[0]?.qtyFromBatchCell).toBe(0);
    expect(d.lines[0]?.invoicedQty).not.toBe(5);
  });
  const withBatch = (batch: string, qtyAmount: string) =>
    reconstructInvoiceFromPages(
      [
        {
          tokens: layoutAPage(
            [
              {
                n: 1,
                desc: 'PRODUCT ONE TABS',
                qty: '',
                batch,
                exp: '28-Feb-27',
                rate: '2,000.00',
                amount: qtyAmount,
              },
              {
                n: 2,
                desc: 'PRODUCT TWO TABS',
                qty: '3 Pkt',
                batch: 'BT1002A',
                exp: '28-Feb-27',
                rate: '2,000.00',
                amount: '6,000.00',
              },
            ],
            true,
            false,
          ),
          width: 1240,
        },
      ],
      'T1_OCR',
      { flags: { cleanup: true } },
    );
  it('widened: a plain token after the number is accepted when the quantity is above 1', () => {
    const d = withBatch('5 X', '10,000.00');
    expect(d.lines[0]?.invoicedQty).toBe(5);
    expect(d.pageStats[0]?.qtyFromBatchCell).toBe(1);
  });
  it('widened: not for a quantity of 1, a date or a unit word, and the rest is counted by shape', () => {
    const one = withBatch('1 X', '2,000.00');
    expect(one.pageStats[0]?.qtyFromBatchCell).toBe(0);
    expect(one.pageStats[0]?.qtyBatchRestShapes['singleLetter']).toBe(1);
    const date = withBatch('5 28-Feb-27', '10,000.00');
    expect(date.pageStats[0]?.qtyFromBatchCell).toBe(0);
    expect(date.pageStats[0]?.qtyBatchRestShapes['dateLike']).toBe(1);
    const unit = withBatch('5 Tabs', '10,000.00');
    expect(unit.pageStats[0]?.qtyFromBatchCell).toBe(0);
  });
  it('does nothing without the cleanup flag', () => {
    expect(run('10,000.00', false).pageStats[0]?.qtyFromBatchCell).toBe(0);
  });
});

describe('header detection on unseen layouts', () => {
  const t = (text: string, x: number, y: number): PositionedTextToken => ({
    text,
    x,
    y,
    width: Math.max(10, text.length * 10),
    height: 24,
    confidence: 0.9,
  });
  const dataRows = (y0: number): PositionedTextToken[] =>
    [0, 1, 2].flatMap((i) => {
      const y = y0 + 42 * i;
      return [
        t(`PRODUCT ${String(i)}`, 140, y),
        t(`BT${String(i)}A`, 420, y),
        t('28-Feb-27', 540, y),
        t(String(i + 2), 680, y),
        t('1,000.00', 760, y),
        t(`${String(1000 * (i + 2))}.00`, 900, y),
      ];
    });
  const read = (tokens: PositionedTextToken[]) =>
    reconstructInvoiceFromPages([{ tokens, width: 1240 }], 'T1_OCR');
  const readWith = (tokens: PositionedTextToken[], flags: Record<string, boolean> = {}) =>
    reconstructInvoiceFromPages([{ tokens, width: 1240 }], 'T1_OCR', { flags });
  it('other column words, one flag per group: Goods / Expiration / Quan / PTR', () => {
    const header = [
      t('Goods', 140, 100),
      t('Batch', 420, 100),
      t('Expiration', 540, 100),
      t('Quan', 680, 100),
      t('PTR', 760, 100),
      t('Amount', 900, 100),
    ];
    const tokens = [...header, ...dataRows(150)];
    // all off (the default): only Batch and Amount are named
    const off = readWith(tokens);
    expect(off.pageStats[0]?.header.status).toBe('none');
    expect(off.pageStats[0]?.header.extraWords).toEqual([]);
    // each group on its own names its column and says so
    const one = (flag: string, group: string, keys: number) => {
      // the header line alone: a page of three or four such lines would also feed the row slope estimate
      const d = readWith(header, { [flag]: true });
      expect(d.pageStats[0]?.header.extraWords).toEqual([group]);
      expect(d.pageStats[0]?.header.bestKeys).toBeGreaterThanOrEqual(keys);
    };
    one('hdrName', 'name', 3);
    one('hdrExpiry', 'expiry', 3);
    one('hdrQty', 'qty', 3);
    one('hdrRate', 'rate', 3);
    const all = readWith(tokens, { hdrName: true, hdrExpiry: true, hdrQty: true, hdrRate: true });
    expect(all.pageStats[0]?.header.status).toBe('used');
    expect(all.pageStats[0]?.header.extraWords.sort()).toEqual(['expiry', 'name', 'qty', 'rate']);
    expect(all.lines.map((l) => l.invoicedQty)).toEqual([2, 3, 4]);
  });
  it('MRP left of PTR: MRP stays the rate column (left-most wins), PTR names nothing', () => {
    const header = [
      t('Item', 140, 100),
      t('Batch', 420, 100),
      t('Qty', 680, 100),
      t('MRP', 760, 100),
      t('PTR', 840, 100),
      t('Amount', 900, 100),
    ];
    const d = readWith([...header, ...dataRows(150)], { hdrRate: true });
    expect(d.pageStats[0]?.header.extraWords).toEqual([]);
  });
  it('a header split over two lines is only reported, not used', () => {
    const split = [t('Item', 140, 100), t('Batch', 420, 100), t('Qty', 680, 130)];
    const d = read([...split, ...dataRows(190)]);
    expect(d.pageStats[0]?.header.twoLineCandidate).toBe(true);
    expect(d.pageStats[0]?.header.status).toBe('none');
  });
  it('a four-column two-line header (a tilt to the slope estimate) is not mangled: no header, no junk lines', () => {
    const split = [
      t('Item', 140, 100),
      t('Batch', 420, 100),
      t('Qty', 680, 130),
      t('Amount', 900, 130),
    ];
    const d = read([...split, ...dataRows(190)]);
    expect(d.pageStats[0]?.header.twoLineCandidate).toBe(true);
    expect(d.lines).toHaveLength(0);
  });
  it('a footer read as a two-line header does not override the carried columns', () => {
    const header = [
      t('Item', 140, 100),
      t('Batch', 420, 100),
      t('Exp', 540, 100),
      t('Qty', 680, 100),
      t('Rate', 760, 100),
      t('Amount', 900, 100),
    ];
    const page2 = [
      ...dataRows(100),
      t('Received the above goods in good condition', 140, 300),
      t('VAT', 860, 300),
      t('Total Qty', 140, 340),
      t('9', 400, 340),
      t('Total Amount', 560, 340),
      t('9,000.00', 900, 340),
    ];
    const d = reconstructInvoiceFromPages(
      [
        { tokens: [...header, ...dataRows(150)], width: 1240 },
        { tokens: page2, width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.pageLayoutSources).toEqual(['header', 'carry']);
    expect(d.lines).toHaveLength(6);
  });
  it('a footer read as a two-line header does not hide the rows of a page with hand-set columns', () => {
    const header = [
      t('Item', 140, 100),
      t('Batch', 420, 100),
      t('Exp', 540, 100),
      t('Qty', 680, 100),
      t('Rate', 760, 100),
      t('Amount', 900, 100),
    ];
    const first = reconstructInvoiceFromPages(
      [{ tokens: [...header, ...dataRows(150)], width: 1240 }],
      'T1_OCR',
    );
    const page2 = [
      ...dataRows(100),
      t('Received the above goods in good condition', 140, 300),
      t('VAT', 860, 300),
      t('Total Qty', 140, 340),
      t('9', 400, 340),
      t('Total Amount', 560, 340),
      t('9,000.00', 900, 340),
    ];
    const d = reconstructInvoiceFromPages([{ tokens: page2, width: 1240 }], 'T1_OCR', {
      columnOverride: first.layout,
    });
    expect(d.pageLayoutSources).toEqual(['override']);
    expect(d.lines).toHaveLength(3);
  });
  it('counts what is missing: a header naming no rate column', () => {
    const header = [
      t('Item', 140, 100),
      t('Batch', 420, 100),
      t('Exp', 540, 100),
      t('Qty', 680, 100),
      t('Value', 900, 100),
    ];
    const d = read([...header, ...dataRows(150)]);
    expect(d.pageStats[0]?.header.missing).toEqual(['unitCostUgx']);
  });
  it('no header at all: status none and the best line named at most two columns', () => {
    const d = read([t('INVOICE 1234', 140, 100), t('Qty', 680, 100), ...dataRows(150)]);
    expect(d.pageStats[0]?.header.status).toBe('none');
    expect(d.pageStats[0]?.header.bestKeys).toBeLessThan(3);
  });
});

describe('the drift alignment never shifts a flat table by one line', () => {
  const header = (): PositionedTextToken[] => [
    tok('Description', 140, 100),
    tok('Quantity', 470, 100),
    tok('Batch', 580, 100),
    tok('Expiry', 735, 100),
    tok('Rate', 850, 100),
    tok('Amount', 985, 100),
  ];
  const product = (i: number, slot: number, withName = true): PositionedTextToken[] => {
    const y = 150 + 42 * slot;
    return [
      ...(withName ? [tok(`PRODUCT ${String(i)}`, 140, y)] : []),
      tok(`${String(i + 2)} Pkt`, 470, y),
      tok(`BT${String(i)}A`, 580, y),
      tok('28-Feb-27', 735, y),
      rtok('1,000.00', 940, y),
      rtok(`${String(1000 * (i + 2))}.00`, 1120, y),
    ];
  };
  const run = (tokens: PositionedTextToken[]) =>
    reconstructInvoiceFromPages([{ tokens, width: 1240 }], 'T1_OCR', { flags: { cleanup: true } });
  const ownFigures = (d: ReturnType<typeof run>) =>
    d.lines
      .filter((l) => l.description.startsWith('PRODUCT'))
      .every((l) => l.invoicedQty === Number(l.description.slice(8)) + 2);
  it('a description wrapped onto its own line plus an unlabelled subtotal figure', () => {
    // slot 3 holds the wrapped line of PRODUCT 2's name: a name-only line at a full pitch
    const slots = [0, 1, 2, 4, 5, 6, 7, 8];
    const toks = [
      ...header(),
      ...slots.flatMap((slot, i) => product(i, slot)),
      tok('EXTENDED RELEASE 30S', 140, 150 + 42 * 3),
      rtok('56,000.00', 1120, 150 + 42 * 9),
    ];
    const d = run(toks);
    expect(ownFigures(d)).toBe(true);
    expect(d.lines.filter((l) => l.description.startsWith('PRODUCT'))).toHaveLength(8);
  });
  it.each([3, 4, 5])('%i wrapped lines in a row after a product (a long name)', (wraps) => {
    // slots: products 0-2, then `wraps` name-only lines, then products 3-7
    const slots = [0, 1, 2, ...[3, 4, 5, 6, 7].map((k) => k + wraps)];
    const toks = [
      ...header(),
      ...slots.flatMap((slot, i) => product(i, slot)),
      ...Array.from({ length: wraps }, (_, w) =>
        tok(`WRAPPED NAME LINE ${String(w)}`, 140, 150 + 42 * (3 + w)),
      ),
    ];
    const d = run(toks);
    expect(d.lines.filter((l) => l.description.startsWith('PRODUCT'))).toHaveLength(8);
    expect(ownFigures(d)).toBe(true);
  });
  it.each([12, 13, 20])(
    '%i wrapped lines in a row: never fewer names with figures than before',
    (wraps) => {
      const slots = [0, 1, 2, ...[3, 4, 5, 6, 7].map((k) => k + wraps)];
      const toks = [
        ...header(),
        ...slots.flatMap((slot, i) => product(i, slot)),
        ...Array.from({ length: wraps }, (_, w) =>
          tok(`WRAPPED NAME LINE ${String(w)}`, 140, 150 + 42 * (3 + w)),
        ),
      ];
      const d = run(toks);
      expect(d.lines.filter((l) => l.description.startsWith('PRODUCT'))).toHaveLength(8);
      expect(ownFigures(d)).toBe(true);
    },
  );
  it('four figures-only lines in a row (notes in the figure columns)', () => {
    const slots = [0, 1, 2, 7, 8, 9, 10, 11];
    const toks = [
      ...header(),
      ...slots.flatMap((slot, i) => product(i, slot)),
      ...[3, 4, 5, 6].map((slot) => rtok(`${String(slot)},500.00`, 1120, 150 + 42 * slot)),
    ];
    const d = run(toks);
    expect(d.lines.filter((l) => l.description.startsWith('PRODUCT'))).toHaveLength(8);
    expect(ownFigures(d)).toBe(true);
  });
  it('a row whose name was missed and a footer note in the description column', () => {
    const toks = [
      ...header(),
      ...[0, 1, 2, 3, 4, 5, 6, 7].flatMap((i) => product(i, i, i !== 3)),
      tok('Goods once sold will not be taken back', 140, 150 + 42 * 8),
    ];
    const d = run(toks);
    expect(ownFigures(d)).toBe(true);
    expect(d.lines.some((l) => l.description.startsWith('Goods once') && l.lineTotalUgx > 0)).toBe(
      false,
    );
  });
});

describe('why the drift alignment was refused, and what it does with unequal counts', () => {
  const t = (text: string, x: number, y: number): PositionedTextToken => ({
    text,
    x,
    y,
    width: Math.max(10, text.length * 10),
    height: 24,
    confidence: 0.9,
  });
  const columns = [
    { key: 'description' as const, xMin: -Infinity, xMax: 460 },
    { key: 'invoicedQty' as const, xMin: 460, xMax: Infinity },
  ];
  it('refuses a short table', () => {
    const toks = [0, 1, 2].flatMap((i) => [
      t(`NAME ${String(i)}`, 140, 42 * i),
      t(String(i + 2), 470, 42 * i),
    ]);
    const info = { reason: '' };
    expect(
      alignRowsByDrift(
        clusterTokensIntoRows(toks, undefined, { center: true }),
        0,
        columns,
        true,
        info,
      ),
    ).toBeNull();
    expect(info.reason).toBe('tooFewRows');
  });
  it('leaves rows alone when the alignment agrees with the height clustering', () => {
    const toks = Array.from({ length: 8 }, (_, i) => [
      t(`NAME ${String(i)}`, 140, 42 * i),
      t(String(i + 2), 470, 42 * i + 2),
    ]).flat();
    const info = { reason: '' };
    expect(
      alignRowsByDrift(
        clusterTokensIntoRows(toks, undefined, { center: true }),
        0,
        columns,
        true,
        info,
      ),
    ).toBeNull();
    expect(info.reason).toBe('agrees');
  });
  it('a bowed page with two orphan figure lines: every name gets its own figures, orphans stay alone', () => {
    // 10 names; the figures drift up (0.4 px per row squared, ~1.6 lines at the bottom); two extra figure
    // lines (a wrapped fragment and an orphan) sit between rows 3 and 4 and between rows 7 and 8
    const toks: PositionedTextToken[] = [];
    for (let i = 0; i < 10; i++) {
      toks.push(t(`NAME ${String(i)}`, 140, 42 * i));
      toks.push(t(String(i + 2), 470, 42 * i - 0.4 * i * i));
    }
    toks.push(
      t('9001', 470, 42 * 3.5 - 0.4 * 3.5 * 3.5),
      t('9002', 470, 42 * 7.5 - 0.4 * 7.5 * 7.5),
    );
    const info: { reason: string; moved?: number } = { reason: '' };
    const out = alignRowsByDrift(
      clusterTokensIntoRows(toks, undefined, { center: true }),
      0,
      columns,
      true,
      info,
    );
    expect(out).not.toBeNull();
    expect(info.moved).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < 10; i++) {
      const row = out?.find((r) => r.tokens.some((tk) => tk.text === `NAME ${String(i)}`));
      expect(row?.tokens.some((tk) => tk.text === String(i + 2))).toBe(true);
      expect(row?.tokens.length).toBe(2);
    }
    for (const orphan of ['9001', '9002']) {
      const row = out?.find((r) => r.tokens.some((tk) => tk.text === orphan));
      expect(row?.tokens.length).toBe(1);
    }
    expect(out?.filter((r) => r.moved).length).toBeGreaterThanOrEqual(2);
  });
});

describe('fragment lines are merged before the line counts are compared', () => {
  const t = (text: string, x: number, y: number): PositionedTextToken => ({
    text,
    x,
    y,
    width: Math.max(10, text.length * 10),
    height: 24,
    confidence: 0.9,
  });
  const columns = [
    { key: 'description' as const, xMin: -Infinity, xMax: 460 },
    { key: 'invoicedQty' as const, xMin: 460, xMax: 700 },
    { key: 'unitCostUgx' as const, xMin: 700, xMax: 900 },
    { key: 'lineTotalUgx' as const, xMin: 900, xMax: Infinity },
  ];
  // 10 rows, the figures drift up (0.4 px per row squared), and the amount of row 4 sits 14 px lower
  // than the rest of its figures: a separate line to the height clustering
  const build = (splitRow: number | null) => {
    const toks: PositionedTextToken[] = [];
    for (let i = 0; i < 10; i++) {
      const y = 42 * i;
      const fy = y - 0.4 * i * i;
      toks.push(t(`PRODUCT ${String(i)} TABS`, 140, y));
      toks.push(t(String(i + 2), 470, fy), t('2,000.00', 760, fy));
      toks.push(t(`${String(2000 * (i + 2))}.00`, 940, i === splitRow ? fy + 14 : fy));
    }
    return clusterTokensIntoRows(toks, undefined, { center: true });
  };
  it('refuses without the split (control) and pairs with it', () => {
    const control = { reason: '' };
    expect(alignRowsByDrift(build(null), 0, columns, true, control)).not.toBeNull();
    const info: { reason: string; merged?: number } = { reason: '' };
    const paired = alignRowsByDrift(build(4), 0, columns, true, info);
    expect(info.merged).toBe(1);
    expect(paired).not.toBeNull();
    expect(paired?.length).toBe(10);
    // every paired row holds its own name and its own three figures
    paired?.forEach((r, i) => {
      expect(r.tokens.some((tk) => tk.text === `PRODUCT ${String(i)} TABS`)).toBe(true);
      expect(r.tokens.some((tk) => tk.text === `${String(2000 * (i + 2))}.00`)).toBe(true);
    });
  });
  it('does not merge two lines that both hold a value in the same column: the extra stays a row of its own', () => {
    const rows = build(null);
    // a second rate token 14 px below row 4's rate
    const extra = clusterTokensIntoRows(
      [...rows.flatMap((r) => r.tokens), t('1,999.00', 760, 42 * 4 - 0.4 * 16 + 14)],
      undefined,
      { center: true },
    );
    const info: { reason: string; merged?: number } = { reason: '' };
    const out = alignRowsByDrift(extra, 0, columns, true, info);
    expect(info.merged).toBe(0);
    const row = out?.find((r) => r.tokens.some((tk) => tk.text === '1,999.00'));
    // never merged into row 4's own line: at most one rate token in the row
    expect(
      row?.tokens.filter((tk) => tk.text.endsWith('.00') && tk.x === 760).length,
    ).toBeLessThanOrEqual(1);
  });
  it('a heading line at the top of the page is not the end of the table', () => {
    const rows = build(null);
    const heading = clusterTokensIntoRows([t('TAX INVOICE', 500, -90)], undefined, {
      center: true,
    });
    const info = { reason: '' };
    // the heading is row 0: without the rule the table would end there (0 rows) and be refused as too short
    expect(alignRowsByDrift([...heading, ...rows], 0, columns, true, info)).not.toBeNull();
  });
});

describe('pairing by order: a heading, an unlabelled figures line and drift together', () => {
  it('keeps names with their own qty (a heading, an unlabelled figures line and drift together)', () => {
    const t = (text: string, x: number, y: number): PositionedTextToken => ({
      text,
      x,
      y,
      width: Math.max(10, text.length * 10),
      height: 24,
      confidence: 0.9,
    });
    const tokens: PositionedTextToken[] = [t('TABLETS', 140, 0)];
    for (let i = 0; i < 10; i++) tokens.push(t(`PRODUCT ${String(i)} CAPS`, 140, 42 * (i + 1)));
    // the figures of row i sit on row i (one line below the heading), drifting up to 0.65 line by the
    // last row; an extra figures line under the table lands within 0.4 line of the last name
    for (let i = 0; i < 10; i++) {
      const y = 42 * (i + 1) - 42 * 0.65 * (i / 9) - 42;
      tokens.push(t(String(i + 2), 470, y + 42), t('2,000.00', 870, y + 42));
    }
    tokens.push(t('54,000.00', 870, 42 * 11 - 27));
    const rows = clusterTokensIntoRows(tokens, undefined, { center: true });
    const columns = [
      { key: 'description' as const, xMin: -Infinity, xMax: 460 },
      { key: 'invoicedQty' as const, xMin: 460, xMax: 800 },
      { key: 'unitCostUgx' as const, xMin: 800, xMax: Infinity },
    ];
    const out = alignRowsByDrift(rows, 0, columns, true);
    // either left alone, or every name has its own qty (never its neighbour's)
    if (out) {
      for (let i = 0; i < 10; i++) {
        const row = out.find((r) => r.tokens.some((tk) => tk.text === `PRODUCT ${String(i)} CAPS`));
        expect(row?.tokens.some((tk) => tk.text === String(i + 2))).toBe(true);
      }
    }
  });
});

describe('qty read as the end of the name', () => {
  const rows: RowA[] = [1, 2, 3].map((n) => ({
    n,
    desc: `PRODUCT ${String(n)} TABS`,
    qty: `${String(n + 1)} Pkt`,
    batch: `BT${String(1000 + n)}A`,
    exp: `28-Feb-2${String(n)}`,
    rate: '2,000.00',
    amount: `${(2000 * (n + 1)).toLocaleString('en-US')}.00`,
  }));
  const merged = (): PositionedTextToken[] => {
    const toks = layoutAPage(rows, true, false);
    return toks.flatMap((t) => {
      const r = rows.find((x) => x.qty === t.text && t.x === 470);
      if (r) return [];
      const d = rows.find((x) => x.desc === t.text && t.x === 140);
      if (d)
        return [
          { ...t, text: `${d.desc} ${d.qty}`, width: (d.desc.length + d.qty.length + 1) * 10 },
        ];
      return [t];
    });
  };
  it('takes "N Pkt" off the end of the name when the qty cell is empty', () => {
    const d = reconstructInvoiceFromPages([{ tokens: merged(), width: 1240 }], 'T1_OCR', {
      flags: { cleanup: true },
    });
    expect(d.lines.map((l) => l.invoicedQty)).toEqual([2, 3, 4]);
    expect(d.lines.map((l) => l.description)).toEqual(rows.map((r) => r.desc));
    expect(d.pageStats[0]?.qtyFromName).toBe(3);
    const qtyConf = d.confidences.filter((c) => c.field === 'invoicedQty').map((c) => c.confidence);
    expect(qtyConf.every((c) => c <= 0.6)).toBe(true);
  });
  it('does not cut a pack size from the name when qty x rate does not agree', () => {
    const toks = layoutAPage(
      [
        {
          n: 1,
          desc: 'GENTAMICIN 80MG 1 AMP',
          qty: '',
          batch: 'GT1234A',
          exp: '28-Feb-27',
          rate: '500.00',
          amount: '10,000.00',
        },
      ],
      true,
      false,
    );
    const d = reconstructInvoiceFromPages([{ tokens: toks, width: 1240 }], 'T1_OCR', {
      flags: { cleanup: true },
    });
    expect(d.lines[0]?.description).toBe('GENTAMICIN 80MG 1 AMP');
    expect(d.pageStats[0]?.qtyFromName).toBe(0);
  });
  it('does nothing without the cleanup flag', () => {
    const d = reconstructInvoiceFromPages([{ tokens: merged(), width: 1240 }], 'T1_OCR');
    expect(d.pageStats[0]?.qtyFromName).toBe(0);
  });
});

describe('names and figures drifting apart down the page', () => {
  const rows: RowA[] = Array.from({ length: 14 }, (_, i) => ({
    n: i + 1,
    desc: `PRODUCT ${String(i + 1)} TABS`,
    qty: `${String(i + 2)} Pkt`,
    batch: `BT${String(1000 + i)}A`,
    exp: `28-Feb-2${String(i % 9)}`,
    rate: '2,000.00',
    amount: `${(2000 * (i + 2)).toLocaleString('en-US')}.00`,
  }));
  const drifted = (perRow: number): PositionedTextToken[] =>
    layoutAPage(rows, true, false).map((t) => {
      if (t.x < 460 || t.y < 280) return t; // names side, and everything above the table
      const idx = Math.round((t.y - 284) / 42);
      // a bowed page: the offset grows with the square of the row, so one global slope cannot undo it
      return { ...t, y: t.y - perRow * idx * idx };
    });
  const read = (perRow: number, cleanup: boolean) =>
    reconstructInvoiceFromPages([{ tokens: drifted(perRow), width: 1240 }], 'T1_OCR', {
      flags: { cleanup },
    });
  it('puts each name with its own figures when the figures drift up by a whole row', () => {
    const d = read(0.4, true); // about 1.6 rows at the bottom
    expect(d.lines).toHaveLength(14);
    expect(
      d.lines.every(
        (l, i) =>
          l.description === `PRODUCT ${String(i + 1)} TABS` &&
          l.invoicedQty === i + 2 &&
          l.lineTotalUgx === 2000 * (i + 2),
      ),
    ).toBe(true);
    expect(d.pageStats[0]?.pairedByOrder).toBe(true);
  });
  it('without the cleanup flag the rows are only grouped by height', () => {
    const d = read(0.4, false);
    expect(
      d.lines.every(
        (l, i) => l.description === `PRODUCT ${String(i + 1)} TABS` && l.invoicedQty === i + 2,
      ),
    ).toBe(false);
  });
  it('leaves a page alone when the rows already agree', () => {
    const d = read(0, true);
    expect(d.lines).toHaveLength(14);
    expect(d.pageStats[0]?.pairedByOrder).toBe(false);
  });
});

describe('row shape counts (descriptions one line off their figures)', () => {
  it('counts name-only and figures-only rows when the descriptions sit a line low', () => {
    const rows: RowA[] = [1, 2, 3].map((n) => ({
      n,
      desc: `PRODUCT ${String(n)} TABS`,
      qty: `${String(n + 1)} Pkt`,
      batch: `BT${String(1000 + n)}A`,
      exp: `28-Feb-2${String(n)}`,
      rate: '2,000.00',
      amount: `${(2000 * (n + 1)).toLocaleString('en-US')}.00`,
    }));
    const page = layoutAPage(rows, true, false).map((t) =>
      t.x === 140 && t.text.startsWith('PRODUCT') ? { ...t, y: t.y + 42 } : t,
    );
    const d = reconstructInvoiceFromPages([{ tokens: page, width: 1240 }], 'T1_OCR', {
      flags: { cleanup: true },
    });
    const st = d.pageStats[0];
    expect(st?.descOnly).toBeGreaterThan(0);
    expect(st?.nameAndFigures).toBeLessThan(3);
  });
  it('counts rows whose qty cell is empty', () => {
    const rows: RowA[] = [1, 2, 3].map((n) => ({
      n,
      desc: `PRODUCT ${String(n)} TABS`,
      qty: n === 2 ? '' : `${String(n + 1)} Pkt`,
      batch: `BT${String(1000 + n)}A`,
      exp: `28-Feb-2${String(n)}`,
      rate: '2,000.00',
      amount: `${(2000 * (n + 1)).toLocaleString('en-US')}.00`,
    }));
    const page = layoutAPage(rows, true, false).filter((t) => t.text !== '');
    const d = reconstructInvoiceFromPages([{ tokens: page, width: 1240 }], 'T1_OCR');
    expect(d.pageStats[0]?.qtyCellEmpty).toBe(1);
  });
});

describe('carried columns fitted to the continuation page data', () => {
  const rows: RowA[] = [1, 2, 3, 4, 5].map((n) => ({
    n,
    desc: `PRODUCT ${String(n)} TABS`,
    qty: `${String(n + 1)} Pkt`,
    batch: `BT${String(1000 + n)}A`,
    exp: `28-Feb-2${String(n)}`,
    rate: '2,000.00',
    amount: `${(2000 * (n + 1)).toLocaleString('en-US')}.00`,
  }));
  const shifted = (dx: number): PositionedTextToken[] =>
    layoutAPage(rows.slice(1), false, false, 150).map((t) =>
      t.x >= 700 ? { ...t, x: t.x + dx } : t,
    );
  const run = (dx: number, cleanup: boolean) =>
    reconstructInvoiceFromPages(
      [
        { tokens: layoutAPage(rows.slice(0, 1), true, false), width: 1240 },
        { tokens: shifted(dx), width: 1240 },
      ],
      'T1_OCR',
      { flags: { cleanup } },
    );
  it('reads the rate and amount of a page whose table sits to the right of page 1', () => {
    const d = run(70, true);
    expect(d.lines).toHaveLength(5);
    expect(
      d.lines.slice(1).every((l, i) => l.unitCostUgx === 2000 && l.invoicedQty === i + 3),
    ).toBe(true);
    expect(d.pageStats?.[1]?.agreeing).toBe(4);
    expect(d.pageStats?.[1]?.snap).toBe('applied');
  });
  it('does not swallow a column between expiry and rate, and leaves clean columns alone', () => {
    const cols: PhotoColumnLayout['columns'] = [];
    void cols;
    const mk = (text: string, x: number, y: number): PositionedTextToken => ({
      text,
      x,
      y,
      width: Math.max(10, text.length * 10),
      height: 24,
      confidence: 0.9,
    });
    const header = [
      mk('Description', 100, 100),
      mk('Batch', 400, 100),
      mk('Expiry', 520, 100),
      mk('Qty', 650, 100),
      mk('Rate', 760, 100),
      mk('Amount', 900, 100),
    ];
    const row = (y: number, n: number): PositionedTextToken[] => [
      mk(`ITEM ${String(n)} TABS`, 100, y),
      mk(`BT${String(100 + n)}A`, 400, y),
      mk(`28-Feb-2${String(n)}`, 520, y),
      mk(String(n + 1), 660, y),
      mk('2,000.00', 760, y),
      mk(`${(2000 * (n + 1)).toLocaleString('en-US')}.00`, 900, y),
    ];
    const page1 = [...header, ...row(150, 1)];
    const page2 = [2, 3, 4, 5].flatMap((n, i) => row(150 + i * 42, n));
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1, width: 1240 },
        { tokens: page2, width: 1240 },
      ],
      'T1_OCR',
      { flags: { cleanup: true } },
    );
    expect(d.lines).toHaveLength(5);
    expect(d.lines.slice(1).map((l) => l.invoicedQty)).toEqual([3, 4, 5, 6]);
  });

  it('leaves the columns alone when the page has no clear data (little shift)', () => {
    const d = run(0, true);
    expect(d.lines).toHaveLength(5);
    expect(d.pageStats?.[1]?.snap).toBe('clean');
  });
});

describe('multi-page invoices and supplier layout memory', () => {
  const page1 = layoutAPage(ROWS_A.slice(0, 1), true, false);
  const page2 = layoutAPage(ROWS_A.slice(1), false, true, 150); // continuation: no header

  it('a page without a header reads with the columns of the previous page, with or without the layout-memory flag', () => {
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1, width: 1240 },
        { tokens: page2, width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(2);
    expect(d.pageLayoutSources).toEqual(['header', 'carry']);
  });

  it('a continuation page whose width is 12% larger (totals text reaches further right than the table) keeps the same columns', () => {
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1, width: 1240, widthEstimated: true },
        { tokens: page2, width: Math.round(1240 * 1.12), widthEstimated: true },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(2);
    expect(d.lines[1]).toMatchObject({ invoicedQty: 10, unitCostUgx: 3000 });
    expect(d.lines[1]?.lineTotalUgx).toBe(30000);
  });

  it('with layout memory the columns of page 1 are carried to page 2', () => {
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1, width: 1240 },
        { tokens: page2, width: 1240 },
      ],
      'T1_OCR',
      { flags: { layoutMemory: true } },
    );
    expect(d.lines).toHaveLength(2);
    expect(d.lines[1]).toMatchObject({
      lineIndex: 1,
      description: 'ZEDOCEF 250 TABS',
      invoicedQty: 10,
    });
    expect(d.pageLayoutSources).toEqual(['header', 'carry']);
    expect(d.totalUgx).toBe(92500);
  });

  it('a saved layout reads a photo whose header it cannot see (next photo from that supplier)', () => {
    const first = reconstructInvoiceFromPositionedTokens(
      layoutAPage(ROWS_A, true, true),
      'T1_OCR',
      {
        pageWidth: 1240,
        flags: { layoutMemory: true },
      },
    );
    const saved = parsePhotoLayout(serializePhotoLayout(first.layout as PhotoColumnLayout));
    expect(saved).not.toBeNull();
    const headerless = layoutAPage(ROWS_A, false, true);
    const off = reconstructInvoiceFromPositionedTokens(headerless, 'T1_OCR', {
      pageWidth: 1240,
      template: saved,
    });
    expect(off.lines).toHaveLength(0); // flag off: template ignored
    const on = reconstructInvoiceFromPositionedTokens(headerless, 'T1_OCR', {
      pageWidth: 1240,
      template: saved,
      flags: { layoutMemory: true },
    });
    expect(on.lines).toHaveLength(2);
    expect(on.lines[0]).toMatchObject({ batchNo: 'KL2305A', unitCostUgx: 12500 });
    expect(on.layout?.source).toBe('template');
  });

  it("the clerk's corrected columns always win", () => {
    const first = reconstructInvoiceFromPositionedTokens(
      layoutAPage(ROWS_A, true, true),
      'T1_OCR',
      {
        pageWidth: 1240,
      },
    );
    const swapped: PhotoColumnLayout = {
      version: 1,
      columns: (first.layout as PhotoColumnLayout).columns.map((c) =>
        c.key === 'batchNo' ? { ...c, key: 'ignore' } : c,
      ),
    };
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(ROWS_A, true, true), 'T1_OCR', {
      pageWidth: 1240,
      columnOverride: swapped,
    });
    expect(d.lines[0]?.batchNo).toBe('');
    expect(d.layout?.source).toBe('override');
  });

  it('rejects a corrupt or foreign stored layout', () => {
    expect(parsePhotoLayout('not json')).toBeNull();
    expect(parsePhotoLayout('{"description":0}')).toBeNull(); // a CSV column map
    expect(
      parsePhotoLayout('{"version":1,"columns":[{"key":"nope","xMin":0,"xMax":1}]}'),
    ).toBeNull();
    expect(parsePhotoLayout(null)).toBeNull();
  });
});

describe('row arithmetic check', () => {
  const rows: RowA[] = [
    {
      n: 1,
      desc: 'LYNTAB PILLS',
      qty: '5 Pkt',
      batch: 'KL2305A',
      exp: '30-Sep-27',
      rate: '12,500.00',
      amount: '62,500.00',
    },
    // amount misread: 6,250.00 instead of 62,500.00
    {
      n: 2,
      desc: 'ZEDOCEF 250 TABS',
      qty: '5 Pkt',
      batch: 'ZX4410',
      exp: '15-Mar-28',
      rate: '12,500.00',
      amount: '6,250.00',
    },
  ];
  const tokens = layoutAPage(rows, true, true);

  it('flags a row where qty x rate differs from the amount, and ambers its cells', () => {
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', {
      pageWidth: 1240,
      flags: { rowCheck: true },
    });
    expect(d.lines.map((l) => l.arithmetic)).toEqual(['ok', 'mismatch']);
    const amber = d.confidences
      .filter((c) => c.lineIndex === 1 && c.confidence < 0.85)
      .map((c) => c.field);
    expect(amber).toEqual(expect.arrayContaining(['invoicedQty', 'unitCostUgx', 'lineTotalUgx']));
    const numeric = ['invoicedQty', 'unitCostUgx', 'lineTotalUgx'];
    expect(
      d.confidences.filter(
        (c) => c.lineIndex === 0 && numeric.includes(c.field) && c.confidence < 0.85,
      ),
    ).toHaveLength(0);
  });

  it('does nothing with the flag off', () => {
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 1240 });
    expect(d.lines.every((l) => l.arithmetic === undefined)).toBe(true);
    expect(
      d.confidences.filter((c) => c.lineIndex === 1 && c.field === 'lineTotalUgx')[0]?.confidence,
    ).toBeGreaterThan(0.85);
  });

  it('leaves a row unchecked when a figure is missing', () => {
    const noAmount = layoutAPage([{ ...(rows[0] as RowA), amount: '' }], true, false);
    const d = reconstructInvoiceFromPositionedTokens(
      noAmount.filter((t) => t.text !== ''),
      'T1_OCR',
      {
        pageWidth: 1240,
        flags: { rowCheck: true },
      },
    );
    expect(d.lines[0]?.arithmetic).toBe('unchecked');
  });
});

describe('batch cell cleanup (strike-through)', () => {
  const struck: RowA[] = [
    {
      n: 1,
      desc: 'LYNTAB PILLS',
      qty: '5 Pkt',
      batch: '~~~ KL2305A ~~~',
      exp: '30-Sep-27',
      rate: '12,500.00',
      amount: '62,500.00',
    },
    {
      n: 2,
      desc: 'ZEDOCEF 250 TABS',
      qty: '2 Pkt',
      batch: '-----',
      exp: '15-Mar-28',
      rate: '3,000.00',
      amount: '6,000.00',
    },
  ];
  it('keeps the batch under a pen line, flags it, and empties a cell that is only pen', () => {
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(struck, true, false), 'T1_OCR', {
      pageWidth: 1240,
      flags: { cleanup: true },
    });
    expect(d.lines[0]).toMatchObject({ batchNo: 'KL2305A', batchStruck: true });
    expect(d.lines[1]?.batchNo).toBe('');
    expect(
      d.confidences.find((c) => c.lineIndex === 0 && c.field === 'batchNo')?.confidence,
    ).toBeLessThanOrEqual(0.5);
  });
  it('is the old behaviour with the flag off', () => {
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(struck, true, false), 'T1_OCR', {
      pageWidth: 1240,
    });
    expect(d.lines[0]?.batchNo).toBe('~~~KL2305A~~~');
    expect(d.lines[0]?.batchStruck).toBeUndefined();
  });
});

describe('rows of a skewed page', () => {
  it('keeps a row together when boxes of different height sit at different tops', () => {
    const tokens: PositionedTextToken[] = [
      { text: 'Description', x: 100, y: 100, width: 150, height: 24 },
      { text: 'Quantity', x: 400, y: 104, width: 100, height: 20 },
      { text: 'Batch', x: 560, y: 98, width: 70, height: 28 },
      { text: 'ITEM ONE', x: 100, y: 160, width: 120, height: 26 },
      { text: '3', x: 430, y: 166, width: 12, height: 14 },
      { text: 'AB123', x: 560, y: 162, width: 70, height: 22 },
      { text: 'Rate', x: 700, y: 101, width: 60, height: 24 },
      { text: '1,000', x: 700, y: 163, width: 60, height: 22 },
    ];
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 900 });
    expect(d.lines).toHaveLength(1);
    expect(d.lines[0]).toMatchObject({
      description: 'ITEM ONE',
      invoicedQty: 3,
      batchNo: 'AB123',
      unitCostUgx: 1000,
    });
  });
});

describe('repaired expiry cells', () => {
  const rows: RowA[] = [
    {
      n: 1,
      desc: 'LYNTAB PILLS',
      qty: '5 Pkt',
      batch: 'KL2305A',
      exp: '30-Sep-27',
      rate: '12,500.00',
      amount: '62,500.00',
    },
    {
      n: 2,
      desc: 'ZEDOCEF 250 TABS',
      qty: '2 Pkt',
      batch: 'ZX4410',
      exp: '04-0ct-27',
      rate: '3,000.00',
      amount: '6,000.00',
    },
  ];
  it('shows an expiry read only after repairing an OCR slip as amber, and a clean one not', () => {
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(rows, true, false), 'T1_OCR', {
      pageWidth: 1240,
      flags: { cleanup: true },
    });
    expect(d.lines[1]?.expiryDate).toBe('2027-10-04');
    const conf = (i: number) =>
      d.confidences.find((c) => c.lineIndex === i && c.field === 'expiryDate')?.confidence ?? 0;
    expect(conf(1)).toBeLessThan(0.85);
    expect(conf(0)).toBeGreaterThanOrEqual(0.85);
  });
});

describe('saved layout applied to a page it does not fit', () => {
  const saved = (): PhotoColumnLayout => {
    const first = reconstructInvoiceFromPositionedTokens(
      layoutAPage(ROWS_A, true, true),
      'T1_OCR',
      {
        pageWidth: 1240,
        flags: { layoutMemory: true },
      },
    );
    return first.layout as PhotoColumnLayout;
  };
  it('reads no invented lines from junk: letters needed, figures must agree, one line is not enough', () => {
    const junk: PositionedTextToken[] = [
      tok('5', 470, 200),
      tok('x', 140, 200),
      tok('12', 850, 200),
      tok('99', 985, 200),
      tok('7', 470, 250),
      tok('ab', 140, 250),
      tok('30', 850, 250),
      tok('100', 985, 250),
    ];
    const d = reconstructInvoiceFromPositionedTokens(junk, 'T1_OCR', {
      pageWidth: 1240,
      template: saved(),
      flags: { layoutMemory: true },
    });
    expect(d.lines).toHaveLength(0);
  });
  it('drops a line whose figures disagree under a saved layout, and a lone surviving line', () => {
    const bad: RowA[] = [
      {
        n: 1,
        desc: 'LYNTAB PILLS',
        qty: '5 Pkt',
        batch: 'KL2305A',
        exp: '30-Sep-27',
        rate: '12,500.00',
        amount: '1,000.00',
      },
    ];
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(bad, false, false), 'T1_OCR', {
      pageWidth: 1240,
      template: saved(),
      flags: { layoutMemory: true },
    });
    expect(d.lines).toHaveLength(0);
  });
});

describe('saved layout: a misread row stays (amber) while the layout fits the page', () => {
  it('keeps every row of a fitting page and flags the one whose figures disagree', () => {
    const rows: RowA[] = [
      {
        n: 1,
        desc: 'LYNTAB PILLS',
        qty: '5 Pkt',
        batch: 'KL2305A',
        exp: '30-Sep-27',
        rate: '12,500.00',
        amount: '62,500.00',
      },
      {
        n: 2,
        desc: 'ZEDOCEF 250 TABS',
        qty: '2 Pkt',
        batch: 'ZX4410',
        exp: '15-Mar-28',
        rate: '3,000.00',
        amount: '6,000.00',
      },
      {
        n: 3,
        desc: 'COFLYN SYRUP',
        qty: '3 Pkt',
        batch: 'CF1100',
        exp: '10-Jan-28',
        rate: '4,000.00',
        amount: '12,000.00',
      },
      {
        n: 4,
        desc: 'NOVAGYL 400 TABS',
        qty: '4 Pkt',
        batch: 'NV2200',
        exp: '10-Feb-28',
        rate: '1,000.00',
        amount: '9,000.00',
      }, // misread
    ];
    const first = reconstructInvoiceFromPositionedTokens(layoutAPage(rows, true, false), 'T1_OCR', {
      pageWidth: 1240,
      flags: { layoutMemory: true },
    });
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(rows, false, false), 'T1_OCR', {
      pageWidth: 1240,
      template: first.layout,
      flags: { layoutMemory: true, rowCheck: true },
    });
    expect(d.lines).toHaveLength(4);
    expect(d.lines.map((l) => l.arithmetic)).toEqual(['ok', 'ok', 'ok', 'mismatch']);
  });
  it('carried columns accept a short name such as "5% DW"', () => {
    const rows: RowA[] = [
      {
        n: 1,
        desc: 'LYNTAB PILLS',
        qty: '5 Pkt',
        batch: 'KL2305A',
        exp: '30-Sep-27',
        rate: '12,500.00',
        amount: '62,500.00',
      },
    ];
    const p1 = layoutAPage(rows, true, false);
    const p2 = layoutAPage([{ ...(rows[0] as RowA), n: 2, desc: '5% DW' }], false, true, 150);
    const d = reconstructInvoiceFromPages(
      [
        { tokens: p1, width: 1240 },
        { tokens: p2, width: 1240 },
      ],
      'T1_OCR',
      { flags: { layoutMemory: true } },
    );
    expect(d.lines.map((l) => l.description)).toEqual(['LYNTAB PILLS', '5% DW']);
  });
});

describe('saved layout page fit with few rows, and the "did not fit" signal', () => {
  const saved = (): PhotoColumnLayout => {
    const first = reconstructInvoiceFromPositionedTokens(
      layoutAPage(ROWS_A, true, true),
      'T1_OCR',
      {
        pageWidth: 1240,
        flags: { layoutMemory: true },
      },
    );
    return first.layout as PhotoColumnLayout;
  };
  const twoRows: RowA[] = [
    {
      n: 1,
      desc: 'LYNTAB PILLS',
      qty: '5 Pkt',
      batch: 'KL2305A',
      exp: '30-Sep-27',
      rate: '12,500.00',
      amount: '62,500.00',
    },
    {
      n: 2,
      desc: 'ZEDOCEF 250 TABS',
      qty: '2 Pkt',
      batch: 'ZX4410',
      exp: '15-Mar-28',
      rate: '3,000.00',
      amount: '9,999.00',
    }, // misread
  ];
  it('keeps a page of two rows when one agrees (one misread must not empty it)', () => {
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(twoRows, false, false), 'T1_OCR', {
      pageWidth: 1240,
      template: saved(),
      flags: { layoutMemory: true, rowCheck: true },
    });
    expect(d.lines).toHaveLength(2);
    expect(d.lines.map((l) => l.arithmetic)).toEqual(['ok', 'mismatch']);
    expect(d.templateRejected).toBe(false);
  });
  it('says the layout did not fit when no row agrees, and when the page gives nothing', () => {
    const noneAgree = twoRows.map((r) => ({ ...r, amount: '1,000.00' }));
    const d = reconstructInvoiceFromPositionedTokens(
      layoutAPage(noneAgree, false, false),
      'T1_OCR',
      {
        pageWidth: 1240,
        template: saved(),
        flags: { layoutMemory: true },
      },
    );
    expect(d.lines).toHaveLength(0);
    expect(d.templateRejected).toBe(true);
    const empty = reconstructInvoiceFromPositionedTokens([tok('hello world', 100, 100)], 'T1_OCR', {
      pageWidth: 1240,
      template: saved(),
      flags: { layoutMemory: true },
    });
    expect(empty.templateRejected).toBe(true);
  });
  it('is not set when no saved layout was used', () => {
    const d = reconstructInvoiceFromPositionedTokens(layoutAPage(ROWS_A, true, true), 'T1_OCR', {
      pageWidth: 1240,
      flags: { layoutMemory: true },
    });
    expect(d.templateRejected).toBe(false);
  });
});

describe('a header box that runs wide must not swallow the descriptions (review of the private run)', () => {
  const t = (text: string, x: number, y: number, w: number) => ({
    text,
    x,
    y,
    width: w,
    height: 40,
    confidence: 0.95,
  });
  const header = (srW: number) => [
    t('Sr.No', 320, 100, srW),
    t('Description of Goods', 629, 100, 294),
    t('Quantity', 1165, 100, 150),
    t('Batch', 1371, 100, 100),
    t('Expiry', 1535, 100, 110),
    t('Rate', 1712, 100, 80),
    t('Amount', 1916, 100, 130),
  ];
  const rows = (): ReturnType<typeof t>[] =>
    [0, 1, 2].flatMap((i) => {
      const y = 200 + i * 60;
      return [
        t(String(i + 1), 330, y, 30),
        t(`ZEDOCEF ${String(250 + i)} TABS LONG NAME HERE`, 400, y, 450),
        t('5 Pkt', 1170, y, 90),
        t('KL2305A', 1371, y, 140),
        t('30-Sep-27', 1535, y, 150),
        t('12,500.00', 1700, y, 150),
        t('62,500.00', 1900, y, 150),
      ];
    });
  it('reads descriptions that start left of their header', () => {
    const d = reconstructInvoiceFromPositionedTokens([...header(110), ...rows()], 'T1_OCR', {
      pageWidth: 2100,
    });
    expect(d.lines.map((l) => l.description)).toEqual([
      'ZEDOCEF 250 TABS LONG NAME HERE',
      'ZEDOCEF 251 TABS LONG NAME HERE',
      'ZEDOCEF 252 TABS LONG NAME HERE',
    ]);
  });
  it('even when the Sr.No header box is read very wide (it would own the description by overlap)', () => {
    const d = reconstructInvoiceFromPositionedTokens([...header(420), ...rows()], 'T1_OCR', {
      pageWidth: 2100,
    });
    expect(d.lines.every((l) => l.description.startsWith('ZEDOCEF'))).toBe(true);
    expect(d.lines).toHaveLength(3);
  });
});

describe('row slope from token centres (always on)', () => {
  const tk = (text: string, x: number, y: number) => ({
    text,
    x,
    y,
    width: 90,
    height: 26,
    confidence: 0.9,
  });
  const tilted = (deg: number) => {
    const slope = Math.tan((deg * Math.PI) / 180);
    const out: PositionedTextToken[] = [];
    for (let r = 0; r < 14; r++) {
      for (let c = 0; c < 8; c++) {
        const x = 100 + c * 200;
        out.push(
          tk(
            c === 0 ? 'ITEM ' + String(r) : c === 1 ? String(r + 1) : 'CELL',
            x,
            150 + r * 70 + slope * x,
          ),
        );
      }
    }
    return out;
  };
  it('finds about 2 degrees and none on a level page', () => {
    const s = estimateRowSlope(tilted(2));
    expect(s).not.toBeNull();
    expect(Math.abs((Math.atan(s as number) * 180) / Math.PI - 2)).toBeLessThan(0.4);
    expect(estimateRowSlope(tilted(0))).toBeNull();
  });
  it('lets a skewed table be read row by row', () => {
    const toks: PositionedTextToken[] = [];
    const slope = Math.tan((2.2 * Math.PI) / 180);
    const put = (text: string, x: number, y: number) =>
      toks.push({
        text,
        x,
        y: y + slope * x,
        width: Math.max(10, text.length * 10),
        height: 24,
        confidence: 0.95,
      });
    put('Description', 140, 100);
    put('Quantity', 470, 100);
    put('Rate', 850, 100);
    put('Amount', 985, 100);
    for (let r = 0; r < 12; r++) {
      const y = 160 + r * 42;
      put(`ITEM ${String(r)} NAME`, 140, y);
      put('5', 470, y);
      put('1,000', 850, y);
      put('5,000', 985, y);
    }
    const d = reconstructInvoiceFromPositionedTokens(toks, 'T1_OCR', { pageWidth: 1240 });
    expect(d.lines).toHaveLength(12);
    expect(d.lines.every((l) => l.invoicedQty === 5 && l.lineTotalUgx === 5000)).toBe(true);
  });
});

describe('header cells read as one OCR box', () => {
  it('splits "Description of Goods Quantity" so every column has a header position', () => {
    const t = (text: string, x: number, y: number, w: number) => ({
      text,
      x,
      y,
      width: w,
      height: 26,
      confidence: 0.95,
    });
    const tokens = [
      t('Description of Goods Quantity', 221, 100, 305),
      t('Batch', 580, 100, 60),
      t('Expiry', 735, 100, 70),
      t('Rate', 850, 100, 50),
      t('Amount', 985, 100, 80),
    ];
    for (let i = 0; i < 3; i++) {
      const y = 150 + i * 42;
      tokens.push(
        t(`ITEM ${String(i)} NAME 10S`, 125, y, 200),
        t(`${String(i + 2)} Pkt`, 440, y, 70),
        t('AB1234', 580, y, 80),
        t('30-Sep-27', 735, y, 100),
        t('1,000.00', 850, y, 90),
        t(`${String((i + 2) * 1000)}.00`, 985, y, 90),
      );
    }
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 1171 });
    expect(d.lines).toHaveLength(3);
    expect(d.lines[0]).toMatchObject({
      description: 'ITEM 0 NAME 10S',
      invoicedQty: 2,
      batchNo: 'AB1234',
    });
  });
});

describe('a totals / notes page after a table page gives no lines (review of #52)', () => {
  const tableRows: RowA[] = [
    {
      n: 1,
      desc: 'LYNTAB PILLS',
      qty: '5 Pkt',
      batch: 'KL2305A',
      exp: '30-Sep-27',
      rate: '12,500.00',
      amount: '62,500.00',
    },
    {
      n: 2,
      desc: 'ZEDOCEF 250 TABS',
      qty: '2 Pkt',
      batch: 'ZX4410',
      exp: '15-Mar-28',
      rate: '3,000.00',
      amount: '6,000.00',
    },
  ];
  const page1 = () => layoutAPage(tableRows, true, false);
  // Page 2: no header; a payment-terms row (qty-like and amount, no rate) and a gross-amount block.
  const notes = (): PositionedTextToken[] => [
    tok('Payment terms', 140, 150),
    tok('30 days', 470, 150),
    rtok('1,250,000', 1120, 150),
    tok('Gross Amount', 140, 200),
    rtok('68,500.00', 1120, 200),
    tok('Seven hundred thousand shillings only', 140, 250),
  ];
  it('reads no line from the notes page and keeps page 1', () => {
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1(), width: 1240 },
        { tokens: notes(), width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(2);
    expect(d.pageLayoutSources).toEqual(['header', 'carry']);
    expect(d.subtotalUgx).toBe(68500);
  });
  it('a notes row that does have a rate but figures that do not agree is dropped too', () => {
    const junk = [
      tok('Delivery charge', 140, 150),
      tok('3', 470, 150),
      rtok('500.00', 960, 150),
      rtok('9,999.00', 1120, 150),
    ];
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1(), width: 1240 },
        { tokens: junk, width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(2);
  });
  it('a real continuation page is still read', () => {
    const more: RowA[] = [
      {
        n: 3,
        desc: 'COFLYN SYRUP',
        qty: '3 Pkt',
        batch: 'CF1100',
        exp: '10-Jan-28',
        rate: '4,000.00',
        amount: '12,000.00',
      },
    ];
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1(), width: 1240 },
        { tokens: layoutAPage(more, false, true, 150), width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(3);
  });
  it('"saved layout did not fit" is not shown when the invoice read fine', () => {
    const first = reconstructInvoiceFromPositionedTokens(
      layoutAPage(ROWS_A, true, true),
      'T1_OCR',
      {
        pageWidth: 1240,
        flags: { layoutMemory: true },
      },
    );
    const d = reconstructInvoiceFromPages(
      [
        { tokens: layoutAPage(ROWS_A, false, false), width: 1240 },
        { tokens: notes(), width: 1240 },
      ],
      'T1_OCR',
      { template: first.layout, flags: { layoutMemory: true } },
    );
    expect(d.lines.length).toBeGreaterThan(0);
    expect(d.templateRejected).toBe(false);
  });
});

describe('"Unit Price" header', () => {
  it('is the rate column, not the pack', () => {
    const t = (text: string, x: number, y: number, w: number) => ({
      text,
      x,
      y,
      width: w,
      height: 26,
      confidence: 0.95,
    });
    const tokens = [
      t('Description', 100, 100, 160),
      t('Quantity', 400, 100, 90),
      t('Unit Price', 560, 100, 110),
      t('Amount', 760, 100, 90),
    ];
    for (let i = 0; i < 3; i++) {
      const y = 150 + i * 40;
      tokens.push(
        t(`ITEM ${String(i)} NAME`, 100, y, 150),
        t('5', 400, y, 20),
        t('1,000', 560, y, 70),
        t('5,000', 760, y, 70),
      );
    }
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 900 });
    expect(d.lines[0]).toMatchObject({ unitCostUgx: 1000, lineTotalUgx: 5000 });
  });
});

describe('a real row whose rate cell was missed stays on a header-less page (review of #52)', () => {
  const rows: RowA[] = [
    {
      n: 1,
      desc: 'LYNTAB PILLS',
      qty: '5 Pkt',
      batch: 'KL2305A',
      exp: '30-Sep-27',
      rate: '12,500.00',
      amount: '62,500.00',
    },
    {
      n: 2,
      desc: 'ZEDOCEF 250 TABS',
      qty: '4 Pkt',
      batch: 'ZX4410',
      exp: '15-Mar-28',
      rate: '',
      amount: '8,000.00',
    }, // rate missed
    {
      n: 3,
      desc: 'COFLYN SYRUP',
      qty: '3 Pkt',
      batch: 'CF1100',
      exp: '10-Jan-28',
      rate: '4,000.00',
      amount: '12,000.00',
    },
  ];
  const noRate = (tokens: PositionedTextToken[]) => tokens.filter((t) => t.text !== '');
  it('carried page: kept, with the rate cell amber', () => {
    const p1 = layoutAPage(rows.slice(0, 1), true, false);
    const p2 = noRate(
      layoutAPage(
        rows.slice(1).map((r, i) => ({ ...r, n: i + 2 })),
        false,
        true,
        150,
      ),
    );
    const d = reconstructInvoiceFromPages(
      [
        { tokens: p1, width: 1240 },
        { tokens: p2, width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(3);
    expect(d.lines[1]).toMatchObject({
      description: 'ZEDOCEF 250 TABS',
      invoicedQty: 4,
      lineTotalUgx: 8000,
    });
    const rateConf = d.confidences.find((c) => c.lineIndex === 1 && c.field === 'unitCostUgx');
    expect(rateConf?.confidence).toBeLessThan(0.85);
  });
  it('saved layout page: kept too', () => {
    const first = reconstructInvoiceFromPositionedTokens(
      layoutAPage(ROWS_A, true, true),
      'T1_OCR',
      {
        pageWidth: 1240,
        flags: { layoutMemory: true },
      },
    );
    const d = reconstructInvoiceFromPositionedTokens(
      noRate(layoutAPage(rows, false, false)),
      'T1_OCR',
      {
        pageWidth: 1240,
        template: first.layout,
        flags: { layoutMemory: true },
      },
    );
    expect(d.lines).toHaveLength(3);
  });
  it('a page with only rate-less rows (notes) still gives nothing', () => {
    const p1 = layoutAPage(rows.slice(0, 1), true, false);
    const notes = [
      tok('Payment terms', 140, 150),
      tok('30 days', 470, 150),
      rtok('1,250,000', 1120, 150),
    ];
    const d = reconstructInvoiceFromPages(
      [
        { tokens: p1, width: 1240 },
        { tokens: notes, width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(1);
  });
});

describe('skew where the drift across the table is about one row pitch (private-run F1/F4)', () => {
  // A 90-degree-turned page: header keywords at 7 x positions, descriptions far LEFT of their header,
  // qty printed "N Pkt", rows 31 px apart, slope 0.0265 (1.5 degrees): 34 px of drift across the table,
  // i.e. a full row. A slope that shifts the description cluster by one row sharpens the rows just as
  // well as the true slope, so sharpness alone cannot tell them apart.
  const slope = 0.0265;
  const put = (
    toks: PositionedTextToken[],
    text: string,
    x: number,
    w: number,
    y: number,
  ): void => {
    toks.push({ text, x, y: y + slope * (x + w / 2), width: w, height: 24, confidence: 0.95 });
  };
  const build = (rowsN: number, withHeader: boolean): PositionedTextToken[] => {
    const toks: PositionedTextToken[] = [];
    if (withHeader) {
      put(toks, 'Sr.No', 95, 60, 100);
      put(toks, 'Description of Goods', 324, 219, 100);
      put(toks, 'Quantity', 1165, 120, 100);
      put(toks, 'Batch', 1371, 90, 100);
      put(toks, 'Expiry', 1535, 100, 100);
      put(toks, 'Rate', 1712, 70, 100);
      put(toks, 'Amount', 1916, 110, 100);
    }
    for (let r = 0; r < rowsN; r++) {
      const y = 160 + r * 31;
      put(toks, String(r + 1), 100, 28, y);
      put(toks, `ITEM ${String(r + 1)} DESCRIPTION NAME`, 168, 300, y);
      put(toks, `${String((r % 9) + 1)} Pkt`, 1170, 80, y);
      put(toks, `B${String(1000 + r)}`, 1371, 90, y);
      put(toks, '30-Sep-27', 1535, 130, y);
      put(toks, '1,000.00', 1700, 120, y);
      put(toks, `${String(((r % 9) + 1) * 1000)}.00`, 1900, 130, y);
    }
    return toks;
  };
  it('estimates the slope from the local row structure, not from aliased sharpness', () => {
    const s = estimateRowSlope(build(40, true));
    expect(s).not.toBeNull();
    expect(Math.abs((s as number) - slope)).toBeLessThan(0.004);
  });
  it('reads every row with its description and qty (header found)', () => {
    const d = reconstructInvoiceFromPositionedTokens(build(40, true), 'T1_OCR', {
      pageWidth: 2100,
    });
    expect(d.lines).toHaveLength(40);
    expect(d.lines.every((l) => l.description.startsWith('ITEM'))).toBe(true);
    expect(d.lines.every((l) => l.invoicedQty * l.unitCostUgx === l.lineTotalUgx)).toBe(true);
  });
  it('reads a continuation page with no header the same way', () => {
    const d = reconstructInvoiceFromPages(
      [
        { tokens: build(30, true), width: 2100 },
        { tokens: build(19, false), width: 2100 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(49);
    expect(d.lines.every((l) => l.description.startsWith('ITEM'))).toBe(true);
  });
  it('gives the same lines at twice the scale (thresholds follow the text height)', () => {
    const big = build(40, true).map((t) => ({
      ...t,
      x: t.x * 1.5,
      y: t.y * 1.5,
      width: (t.width ?? 0) * 1.5,
      height: (t.height ?? 0) * 1.5,
    }));
    const d = reconstructInvoiceFromPositionedTokens(big, 'T1_OCR', { pageWidth: 3150 });
    expect(d.lines).toHaveLength(40);
    expect(d.lines.every((l) => l.description.startsWith('ITEM') && l.invoicedQty > 0)).toBe(true);
  });
});

describe('one box over two cells (private-run F3 hedge)', () => {
  it('splits "ITEM NAME 5 Pkt" at the quantity column', () => {
    const t = (text: string, x: number, y: number, w: number) => ({
      text,
      x,
      y,
      width: w,
      height: 26,
      confidence: 0.95,
    });
    const tokens = [
      t('Description', 100, 100, 150),
      t('Quantity', 520, 100, 100),
      t('Rate', 700, 100, 60),
      t('Amount', 850, 100, 90),
    ];
    for (let i = 0; i < 4; i++) {
      const y = 150 + i * 40;
      // description and qty cells read as ONE box reaching into the quantity column
      tokens.push(
        t(`ZEDOCEF ${String(250 + i)} TABS 5 Pkt`, 100, y, 470),
        t('1,000.00', 700, y, 90),
        t('5,000.00', 850, y, 90),
      );
    }
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 1000 });
    expect(d.lines).toHaveLength(4);
    expect(d.lines[0]).toMatchObject({
      description: 'ZEDOCEF 250 TABS',
      invoicedQty: 5,
      unitCostUgx: 1000,
    });
  });
  it('does not split a long description that merely runs close to the next column', () => {
    const t = (text: string, x: number, y: number, w: number) => ({
      text,
      x,
      y,
      width: w,
      height: 26,
      confidence: 0.95,
    });
    const tokens = [
      t('Description', 100, 100, 150),
      t('Quantity', 520, 100, 100),
      t('Rate', 700, 100, 60),
      t('Amount', 850, 100, 90),
    ];
    for (let i = 0; i < 3; i++) {
      const y = 150 + i * 40;
      tokens.push(
        t(`ZEDOCEF ${String(250 + i)} TABS TWENTY FIVE MG`, 100, y, 400),
        t('5 Pkt', 520, y, 60),
        t('1,000.00', 700, y, 90),
        t('5,000.00', 850, y, 90),
      );
    }
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 1000 });
    expect(d.lines[0]?.description).toBe('ZEDOCEF 250 TABS TWENTY FIVE MG');
    expect(d.lines[0]?.invoicedQty).toBe(5);
  });
});

describe('review of the slope/merge commit', () => {
  const t = (text: string, x: number, y: number, w: number) => ({
    text,
    x,
    y,
    width: w,
    height: 26,
    confidence: 0.95,
  });
  const head = [
    t('Description', 100, 100, 150),
    t('Quantity', 520, 100, 100),
    t('Rate', 700, 100, 60),
    t('Amount', 850, 100, 90),
  ];
  it('does not move a strength out of a long description that reaches over the quantity boundary', () => {
    const tokens = [...head];
    for (let i = 0; i < 3; i++) {
      const y = 150 + i * 40;
      // 460 px wide: more than 30 % of the box lies in the quantity column, which has its own "5 Pkt"
      tokens.push(
        t(`ZEDOCEF ${String(250 + i)} TABS 500 MG`, 100, y, 460),
        t('5 Pkt', 580, y, 60),
        t('1,000.00', 700, y, 90),
        t('5,000.00', 850, y, 90),
      );
    }
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 1000 });
    expect(d.lines[0]?.description).toBe('ZEDOCEF 250 TABS 500 MG');
    expect(d.lines[0]?.invoicedQty).toBe(5);
  });
  it('still splits a merged box whose quantity cell is empty', () => {
    const tokens = [...head];
    for (let i = 0; i < 3; i++) {
      const y = 150 + i * 40;
      tokens.push(
        t(`ZEDOCEF ${String(250 + i)} TABS 5 Pkt`, 100, y, 470),
        t('1,000.00', 700, y, 90),
        t('5,000.00', 850, y, 90),
      );
    }
    const d = reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { pageWidth: 1000 });
    expect(d.lines[0]).toMatchObject({ description: 'ZEDOCEF 250 TABS', invoicedQty: 5 });
  });
  it('a stray keyword above the table does not spoil the header slope', () => {
    const slope = 0.0265;
    const toks: PositionedTextToken[] = [];
    const put = (text: string, x: number, w: number, y: number) =>
      toks.push({ text, x, y: y + slope * (x + w / 2), width: w, height: 24, confidence: 0.95 });
    put('Rate card ref', 700, 150, 40); // metadata above the table
    put('Sr.No', 95, 60, 100);
    put('Description of Goods', 324, 219, 100);
    put('Quantity', 1165, 120, 100);
    put('Batch', 1371, 90, 100);
    put('Expiry', 1535, 100, 100);
    put('Rate', 1712, 70, 100);
    put('Amount', 1916, 110, 100);
    const s = estimateHeaderSlope(toks);
    expect(s).not.toBeNull();
    expect(Math.abs((s as number) - slope)).toBeLessThan(0.006);
  });
});

describe('row numbers that reach the description (no Sr.No column)', () => {
  /** A table whose first column is the description, with the row number glued to the name. */
  function page(names: string[]): PositionedTextToken[] {
    const t: PositionedTextToken[] = [
      tok('Description', 140, 100),
      tok('Quantity', 470, 100),
      tok('Batch', 580, 100),
      tok('Expiry', 735, 100),
      tok('Rate', 850, 100),
      tok('Amount', 985, 100),
    ];
    names.forEach((n, i) => {
      const y = 144 + i * 42;
      t.push(
        tok(n, 140, y),
        tok('5', 470, y),
        tok(`LT${String(i)}0451`, 580, y),
        tok('30-Sep-27', 735, y),
        rtok('1,000.00', 960, y),
        rtok('5,000.00', 1120, y),
      );
    });
    return t;
  }

  it('cleans the names, shows them amber and keeps the original text', () => {
    const d = reconstructInvoiceFromPages(
      [{ tokens: page(['1 LYNTAB PILLS', '2 ZEDOCEF TABS', '3 QUILLEX SYRUP']), width: 1240 }],
      'T1_OCR',
      { pageWidth: 1240 },
    );
    expect(d.lines.map((l) => l.description)).toEqual([
      'LYNTAB PILLS',
      'ZEDOCEF TABS',
      'QUILLEX SYRUP',
    ]);
    const c = d.confidences.filter((x) => x.field === 'description');
    expect(c.map((x) => x.rawText)).toEqual([
      '1 LYNTAB PILLS',
      '2 ZEDOCEF TABS',
      '3 QUILLEX SYRUP',
    ]);
    for (const x of c) expect(x.confidence).toBeLessThan(0.85);
  });

  it('leaves a lone numbered name alone at its normal confidence', () => {
    const d = reconstructInvoiceFromPages(
      [{ tokens: page(['2 WAY FOLEY 16FR']), width: 1240 }],
      'T1_OCR',
      {
        pageWidth: 1240,
      },
    );
    expect(d.lines[0]?.description).toBe('2 WAY FOLEY 16FR');
    const c = d.confidences.find((x) => x.field === 'description');
    expect(c?.rawText).toBe('2 WAY FOLEY 16FR');
    expect(c?.confidence).toBeGreaterThanOrEqual(0.85);
  });
});

describe('a bent sheet: the row slope changes down the page', () => {
  // 30 rows; the paper curls, so the rows tilt by 2 degrees at the top and lie flat at the bottom
  // (as on a Velvet Pharma invoice photo). One slope lines the top up and pulls the bottom out of step:
  // the names on the left joined the batch and expiry of the row above.
  const rows: RowA[] = Array.from({ length: 30 }, (_, i) => ({
    n: i + 1,
    desc: `PRODUCT ${String(i + 1)} TABS`,
    qty: `${String(i + 2)} Pkt`,
    batch: `BT${String(1000 + i)}A`,
    exp: `28-Feb-2${String(i % 9)}`,
    rate: '2,000.00',
    amount: `${(2000 * (i + 2)).toLocaleString('en-US')}.00`,
  }));
  const page = layoutAPage(rows, true, true);
  const top = 244; // the header row
  const bottom = top + 44 + 29 * 42;
  const warp = (slopeAt: (y: number) => number): PositionedTextToken[] =>
    page.map((t) => {
      const cx = t.x + (t.width ?? 0) / 2;
      return { ...t, y: t.y + slopeAt(t.y) * (cx - 620) };
    });
  const curled = (y: number): number =>
    0.035 * Math.min(1, Math.max(0, (bottom - y) / (bottom - top)));
  const read = (tokens: PositionedTextToken[], cleanup = true) =>
    reconstructInvoiceFromPages([{ tokens, width: 1240 }], 'T1_OCR', { flags: { cleanup } });
  const eachOnItsOwnRow = (d: ReturnType<typeof read>): boolean =>
    d.lines.length === 30 &&
    d.lines.every(
      (l, i) =>
        l.description === `PRODUCT ${String(i + 1)} TABS` &&
        l.batchNo === `BT${String(1000 + i)}A` &&
        l.invoicedQty === i + 2 &&
        l.lineTotalUgx === 2000 * (i + 2),
    );

  it('keeps every name on the row of its own batch, expiry and figures', () => {
    const d = read(warp(curled));
    expect(eachOnItsOwnRow(d)).toBe(true);
    expect(d.lines[5]?.expiryDate).toBe('2025-02-28');
    expect(d.pageStats[0]?.slopeVaries).toBe(true);
  });

  it('without the cleanup flag the page is straightened by one slope, as before (names slip)', () => {
    const d = read(warp(curled), false);
    expect(eachOnItsOwnRow(d)).toBe(false);
    expect(d.pageStats[0]?.slopeVaries).toBe(false);
  });

  it('an evenly tilted page is still straightened by one slope', () => {
    const d = read(warp(() => 0.035));
    expect(eachOnItsOwnRow(d)).toBe(true);
    expect(d.pageStats[0]?.slopeVaries).toBe(false);
    expect(d.pageStats[0]?.slope).toBe('2+');
  });

  it('a flat page is left alone', () => {
    const d = read(page);
    expect(eachOnItsOwnRow(d)).toBe(true);
    expect(d.pageStats[0]?.slopeVaries).toBe(false);
    expect(d.pageStats[0]?.slope).toBe('none');
    expect(estimateSlopeField(page, null)).toBeNull();
  });

  it('a little jitter in the boxes of a tilted page does not count as a bend', () => {
    let seed = 7;
    const jitter = (): number => {
      seed = (seed * 16807) % 2147483647;
      return (seed / 2147483647 - 0.5) * 8;
    };
    const shaken = warp(() => 0.02).map((t) => ({ ...t, x: t.x + jitter(), y: t.y + jitter() }));
    expect(estimateSlopeField(shaken, estimateRowSlope(shaken))).toBeNull();
    expect(eachOnItsOwnRow(read(shaken))).toBe(true);
  });

  it('the field follows the bend: steep near the header, flat near the total', () => {
    const tokens = warp(curled);
    const field = estimateSlopeField(tokens, estimateRowSlope(tokens));
    expect(field).not.toBeNull();
    const bands = field?.bands ?? [];
    expect(bands[0]?.slope ?? 0).toBeGreaterThan(0.02);
    expect(Math.abs(bands[bands.length - 1]?.slope ?? 1)).toBeLessThan(0.01);
  });
});

it('allows a recovered batch fragment but preserves a distinct extra line', () => {
  const source = ROWS_A.slice(0, 1);
  const first = source[0];
  if (!first) throw Error('Missing test row');
  const recovered = reconstructInvoiceFromPages(
    [{ tokens: layoutAPage(source, true, false), width: 1240 }],
    'T1_OCR',
  ).lines;
  const run = (batch: string) => {
    const tokens = layoutAPage(
      [
        { ...first, desc: '', batch },
        { ...first, n: 2, batch: '', qty: '' },
      ],
      true,
      false,
    );
    return reconstructInvoiceFromPages([{ tokens, width: 1240, layoutRows: recovered }], 'T1_OCR')
      .lines;
  };
  expect(run('OTHER')).toHaveLength(2);
  expect(run('KL2305A')).toEqual(recovered);
});

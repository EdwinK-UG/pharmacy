import { describe, expect, it } from 'vitest';
import { alignLines, descriptionSimilarity, editDistance } from './align.js';
import { parseCatalogueCsv } from './catalogue.js';
import {
  classifyNumberError,
  classifyTextError,
  emptyCounts,
  evaluateInvoice,
  mergeCounts,
  summarize,
  type PredInvoice,
} from './metrics.js';
import {
  assertAggregateOnly,
  buildReport,
  buildVariantReport,
  compareVariants,
  supplierLabels,
  type InvoiceRun,
} from './report.js';
import { parseTruthInvoice, type TruthInvoice } from './truth.js';
import { READER_FLAGS_ALL, READER_FLAGS_NONE } from '../photo-reader.js';

const truth: TruthInvoice = {
  supplier: 'NILE VALLEY PHARMA DISTRIBUTORS LTD',
  invoice_number: 'TI/26/4100',
  invoice_date: '2026-09-25',
  currency: 'UGX',
  images: [{ file: 'a.jpg', page: 1, role: 'page' }],
  has_batch_numbers: true,
  totals: { grand_total: 92500 },
  line_items: [
    {
      description: 'LYNTAB PILLS',
      qty: 5,
      unit_price: 12500,
      amount: 62500,
      batch: 'KL2305A',
      expiry: '2027-09',
      product_id: 'p1',
      row_no: 1,
    },
    {
      description: 'ZEDOCEF 250 TABS',
      qty: 10,
      unit_price: 3000,
      amount: 30000,
      batch: 'ZX4410',
      expiry: '2028-03',
      product_id: 'p2',
      row_no: 2,
    },
    {
      description: 'COFLYN SYRUP',
      qty: 2,
      unit_price: 4000,
      amount: 8000,
      batch: null,
      expiry: null,
      row_no: 3,
      uncertain: ['unit_price'],
    },
  ],
};

const goodPred: PredInvoice = {
  supplierName: 'NILE VALLEY PHARMA DISTRIBUTORS LTD',
  invoiceNo: 'TI/26/4100',
  invoiceDate: '2026-09-25',
  totalUgx: 92500,
  lines: [
    {
      description: 'LYNTAB PILLS',
      batchNo: 'KL2305A',
      expiryDate: '2027-09-30',
      invoicedQty: 5,
      freeQty: 0,
      unitCostUgx: 12500,
      lineTotalUgx: 62500,
      arithmetic: 'ok',
    },
    {
      description: 'ZEDOCEF 250 TABS',
      batchNo: 'ZX4410',
      expiryDate: '2028-03-15',
      invoicedQty: 10,
      freeQty: 0,
      unitCostUgx: 3000,
      lineTotalUgx: 30000,
      arithmetic: 'ok',
    },
    {
      description: 'COFLYN SYRUP',
      batchNo: '',
      expiryDate: null,
      invoicedQty: 2,
      freeQty: 0,
      unitCostUgx: 4000,
      lineTotalUgx: 8000,
      arithmetic: 'ok',
    },
  ],
};

describe('alignment', () => {
  it('edit distance and description similarity', () => {
    expect(editDistance('kitten', 'sitting')).toBe(3);
    expect(descriptionSimilarity('ZEDOCEF 250 TABS', 'zedocef  250 tabs')).toBe(1);
    expect(descriptionSimilarity('ZEDOCEF 250 TABS', 'ZEDOCEF 25O TABS')).toBeGreaterThan(0.9);
    expect(descriptionSimilarity('AAA', 'ZZZ')).toBe(0);
  });

  it('pairs lines in order despite a missed and an invented line', () => {
    const a = (description: string, amount: number) => ({
      description,
      qty: 1,
      unitPrice: amount,
      amount,
    });
    const truthLines = [a('ALPHA', 100), a('BRAVO', 200), a('CHARLIE', 300), a('DELTA', 400)];
    const pred = [a('ALPHA', 100), a('INVENTED', 999), a('CHARLY', 300), a('DELTA', 400)];
    const al = alignLines(pred, truthLines);
    expect(al.truthToPred).toEqual([0, -1, 2, 3]);
    expect(al.predToTruth).toEqual([0, -1, 2, 3]);
  });

  it('matches a line whose description is badly misread by its amount', () => {
    const al = alignLines(
      [{ description: 'XQZ ?? 1', qty: 5, unitPrice: 12500, amount: 62500 }],
      [{ description: 'LYNTAB PILLS', qty: 5, unitPrice: 12500, amount: 62500 }],
    );
    expect(al.truthToPred).toEqual([0]);
  });
});

describe('order pairing for noisy descriptions', () => {
  const t = (description: string, qty: number, amount: number) => ({
    description,
    qty,
    unitPrice: amount / qty,
    amount,
  });
  it('pairs by order a row whose description is noise and whose figures are misread', () => {
    const truthLines = [
      t('ALPHA TABS', 2, 200),
      t('BRAVO SYRUP', 3, 900),
      t('CHARLIE CAPS', 1, 500),
    ];
    const pred = [
      t('ALPHA TABS', 2, 200),
      { description: '#%^ ?? 9', qty: 3, unitPrice: 111, amount: 777 },
      t('CHARLIE CAPS', 1, 500),
    ];
    const al = alignLines(pred, truthLines);
    expect(al.truthToPred).toEqual([0, -1, 2]); // not counted as found
    expect(al.truthToPredByOrder).toEqual([-1, 1, -1]); // but its fields are scored against it
  });
  it('does not pair by order when the gap sizes differ', () => {
    const al = alignLines([t('ALPHA', 1, 100)], [t('ALPHA', 1, 100), t('ZZZ', 1, 999)]);
    expect(al.truthToPredByOrder).toEqual([-1, -1]);
  });
});

describe('39 rows with noisy descriptions and identical figures', () => {
  it.each([0.1, 0.2, 0.3])('pairs all rows in order at %f noise', (noise) => {
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const words = ['PARACETAMOL', 'AMOXICILLIN', 'CIPROFLOXACIN', 'IBUPROFEN', 'ZINC', 'ORS'];
    const truthLines = Array.from({ length: 39 }, (_, i) => {
      const qty = i % 4 === 0 ? 20 : (i % 7) + 1;
      return {
        description: `${words[i % 6] ?? ''} ${String(100 + ((i * 37) % 400))}MG TABLETS 10X10`,
        qty,
        unitPrice: 1000,
        amount: qty * 1000,
      };
    });
    const pred = truthLines.map((t) => ({
      ...t,
      description: [...t.description]
        .map((ch) => (rnd() < noise ? String.fromCharCode(65 + Math.floor(rnd() * 26)) : ch))
        .join(''),
    }));
    const al = alignLines(pred, truthLines);
    expect(al.truthToPred).toEqual(truthLines.map((_, i) => i));
  });
});

describe('rows read with a noisy name and misread figures keep their place', () => {
  it('does not slide neighbours onto a row with repeated figures', () => {
    let seed = 11;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const words = ['PARACETAMOL', 'AMOXICILLIN', 'CIPROFLOXACIN', 'IBUPROFEN', 'ZINC', 'ORS'];
    // many rows share qty 20 and the same price: their figures alone cannot tell them apart
    const truthLines = Array.from({ length: 39 }, (_, i) => {
      const qty = i % 3 === 0 ? 20 : (i % 5) + 1;
      return {
        description: `${words[i % 6] ?? ''} ${String(100 + ((i * 37) % 400))}MG TABLETS 10X10`,
        qty,
        unitPrice: 1000,
        amount: qty * 1000,
      };
    });
    const pred = truthLines.map((t, i) => ({
      qty: i % 4 === 1 ? t.qty + 1 : t.qty,
      unitPrice: t.unitPrice,
      amount: i % 4 === 1 ? t.amount + 7 : t.amount, // every 4th row: misread figures
      description: [...t.description]
        .map((ch) =>
          rnd() < (i % 4 === 1 ? 0.6 : 0.25)
            ? String.fromCharCode(65 + Math.floor(rnd() * 26))
            : ch,
        )
        .join(''),
    }));
    const al = alignLines(pred, truthLines);
    truthLines.forEach((_, i) => {
      expect(al.truthToPred[i] === i || al.truthToPredByOrder[i] === i).toBe(true);
    });
  });
});

describe('identical rows (same product, price and quantity in several batches)', () => {
  it('pairs the repeated rows by position, not by chance', () => {
    const base = (name: string, qty: number) => ({
      description: name,
      qty,
      unitPrice: 1000,
      amount: qty * 1000,
    });
    // three batches of one product, two of another, one of a third, and a short run of one more
    const names = [
      'ALPHA',
      'ALPHA',
      'ALPHA',
      'BRAVO',
      'BRAVO',
      'CHARLIE',
      'DELTA',
      'DELTA',
      'DELTA',
      'DELTA',
    ];
    const truthLines = names.map((n) => base(`${n} TABS 500MG`, 20));
    // the prediction misses the first copy of ALPHA and invents nothing: positions 1.. are shifted by one
    const pred = truthLines.slice(1);
    const al = alignLines(pred, truthLines);
    // 9 predicted rows pair with 9 of the 10 truth rows; the missing row must be one of the ALPHA rows
    expect(al.truthToPred.filter((p) => p >= 0)).toHaveLength(9);
    expect(al.truthToPred.slice(3)).toEqual([2, 3, 4, 5, 6, 7, 8]);
  });
  it('equal counts: a row whose qty and amount agree at its own index keeps it over a lookalike elsewhere', () => {
    const t = (d: string, q: number, a: number) => ({
      description: d,
      qty: q,
      unitPrice: a / q,
      amount: a,
    });
    const truthLines = [
      t('PARACETAMOL 500MG', 20, 20000),
      t('PARACETAMOL 500MG', 20, 20000),
      t('PARACETAMOL 500MG', 20, 20000),
    ];
    const pred = [
      t('PARACETAMOL 500MG', 20, 20000),
      t('PARAC?TAMOL 5OOMG', 20, 20000),
      t('PARACETAMOL 500MG', 20, 20000),
    ];
    expect(alignLines(pred, truthLines).truthToPred).toEqual([0, 1, 2]);
  });
  it('with equal counts, copies pair at the same index', () => {
    const rows = Array.from({ length: 12 }, () => ({
      description: 'ZINC TABS 20MG',
      qty: 10,
      unitPrice: 500,
      amount: 5000,
    }));
    const al = alignLines(rows, rows);
    expect(al.truthToPred).toEqual(rows.map((_, i) => i));
  });
});

describe('batch with extra characters: what the extras are', () => {
  it.each([
    ['20BAT1005X', 'extra_leadingDigits'],
    ['PKTBAT1005X', 'unit_prefix'],
    ['ZZBAT1005X', 'extra_leadingOther_oneTwoChars'],
    ['ZBAT1005X', 'extra_leadingOther_singleLetter'],
    ['ABCDBAT1005X', 'extra_leadingOther_word'],
    ['A1B2CBAT1005X', 'extra_leadingOther_mixed'],
    ['BAT1005X0328', 'extra_trailingDate'],
    ['BAT1005XQQ', 'extra_trailingOther'],
    ['QQBAT1005XQQ', 'extra_middle'],
  ])('%s -> %s', (batchNo, cause) => {
    const row = {
      description: 'PRODUCT ONE TABLETS',
      qty: 5,
      unit_price: 1000,
      amount: 5000,
      batch: 'BAT1005X',
    };
    const t = { ...truth, line_items: [row] as unknown as TruthInvoice['line_items'] };
    const pred = [
      {
        description: row.description,
        batchNo,
        expiryDate: null,
        invoicedQty: 5,
        freeQty: 0,
        unitCostUgx: 1000,
        lineTotalUgx: 5000,
      },
    ];
    const c = evaluateInvoice(t, { ...goodPred, lines: pred as unknown as PredInvoice['lines'] });
    expect(c.diag[`diag.cause.batch.${cause}`]).toBe(1);
  });
});

describe('row shift: assembly or pairing', () => {
  const row = (i: number) => ({
    description: `PRODUCT NUMBER ${String(i)} TABLETS`,
    qty: 5 + i,
    unit_price: 1000 + 10 * i,
    amount: (5 + i) * (1000 + 10 * i),
  });
  const pred = (name: number, figs: number) => ({
    description: `PRODUCT NUMBER ${String(name)} TABLETS`,
    batchNo: '',
    expiryDate: null,
    invoicedQty: row(figs).qty,
    freeQty: 0,
    unitCostUgx: row(figs).unit_price,
    lineTotalUgx: row(figs).amount,
  });
  it('a name with the figures of the row below is an assembly shift', () => {
    const rows = [1, 2, 3, 4, 5, 6].map(row);
    const t = { ...truth, line_items: rows as unknown as TruthInvoice['line_items'] };
    const lines = [1, 2, 3, 4, 5, 6].map((i) => pred(i, i === 2 ? 3 : i));
    const c = evaluateInvoice(t, { ...goodPred, lines: lines as unknown as PredInvoice['lines'] });
    expect(c.diag['diag.shift.assembly.figuresFromBelow.top']).toBe(1);
    expect(c.diag['diag.shift.pairing.figuresFromBelow.top']).toBeUndefined();
  });
});

describe('row shift on an order-paired line', () => {
  it('counts a line paired by order only', () => {
    const names = ['ALPHA TABS', 'BRAVO SYRUP', 'CHARLIE CAPS', 'DELTA INJECTION'];
    const rows = names.map((description, i) => ({
      description,
      qty: 5 + i,
      unit_price: 1000 + 10 * i,
      amount: (5 + i) * (1000 + 10 * i),
    }));
    const line = (name: string, i: number) => ({
      description: name,
      batchNo: '',
      expiryDate: null,
      invoicedQty: 5 + i,
      freeQty: 0,
      unitCostUgx: 1000 + 10 * i,
      lineTotalUgx: (5 + i) * (1000 + 10 * i),
    });
    // line 2 carries CHARLIE's name and figures, and so does line 3
    const lines = [
      line('ALPHA TABS', 0),
      line('CHARLIE CAPS', 2),
      line('CHARLIE CAPS', 2),
      line('DELTA INJECTION', 3),
    ];
    const t = { ...truth, line_items: rows as unknown as TruthInvoice['line_items'] };
    const c = evaluateInvoice(t, { ...goodPred, lines: lines as unknown as PredInvoice['lines'] });
    expect(c.lines.orderPaired).toBe(1);
    expect(c.diag['diag.shift.pairing.figuresFromBelow.top']).toBe(1);
  });
});

describe('causes of wrong fields', () => {
  const trow = (i: number, extra: Record<string, unknown> = {}) => ({
    description: `PRODUCT NUMBER ${String(i)} TABLETS`,
    pack: '10x10',
    qty: 5 + i,
    free_qty: null,
    batch: `BAT${String(1000 + i)}X`,
    expiry: `2028-0${String(i + 1)}`,
    unit_price: 1000 + i,
    amount: (5 + i) * (1000 + i),
    ...extra,
  });
  const prow = (t: ReturnType<typeof trow>, over: Record<string, unknown> = {}) => ({
    description: t.description,
    batchNo: t.batch,
    expiryDate: `${t.expiry}-28`,
    invoicedQty: t.qty,
    freeQty: 0,
    unitCostUgx: t.unit_price,
    lineTotalUgx: t.amount,
    ...over,
  });
  it('names where a wrong value came from, without values', () => {
    const rows = [trow(1), trow(2, { free_qty: 3 }), trow(3), trow(4), trow(5)];
    const t: TruthInvoice = {
      ...truth,
      line_items: rows as unknown as TruthInvoice['line_items'],
      line_items_status: undefined,
    };
    const preds = rows.map((r) => prow(r));
    preds[0] = prow(rows[0] as (typeof rows)[0], { invoicedQty: 8 }); // row 3's qty: neighbour
    preds[1] = prow(rows[1] as (typeof rows)[0], { invoicedQty: 3 }); // its free qty
    preds[2] = prow(rows[2] as (typeof rows)[0], { invoicedQty: 10 }); // pack size
    preds[3] = prow(rows[3] as (typeof rows)[0], {
      batchNo: 'PKTBAT1004X',
      expiryDate: '2029-05-28',
    });
    preds[4] = prow(rows[4] as (typeof rows)[0], { batchNo: 'BAT100', expiryDate: '2028-04-28' });
    const c = evaluateInvoice(t, { ...goodPred, lines: preds as unknown as PredInvoice['lines'] });
    expect(c.diag['diag.cause.qty.from_neighbour_row']).toBe(1);
    expect(c.diag['diag.cause.qty.took_free_qty']).toBe(1);
    expect(c.diag['diag.cause.qty.took_pack_size']).toBe(1);
    expect(c.diag['diag.cause.batch.unit_prefix']).toBe(1);
    expect(c.diag['diag.cause.batch.truncated']).toBe(1);
    expect(c.diag['diag.cause.batch.extra_characters']).toBeUndefined();
    expect(c.diag['diag.cause.expiry.year_off_by_one']).toBe(1);
    expect(c.diag['diag.cause.expiry.from_neighbour_row']).toBe(1);
  });
});

describe('precision counts only lines the truth covers', () => {
  const read = (n: number, page: number) =>
    Array.from({ length: n }, (_, i) => ({
      description: `LINE ${String(page)}${String(i)} TABS`,
      batchNo: '',
      expiryDate: null,
      invoicedQty: 2,
      freeQty: 0,
      unitCostUgx: 1000,
      lineTotalUgx: 2000,
      arithmetic: 'ok' as const,
    }));
  const stat = (lines: number) => ({
    source: 'header',
    rows: lines,
    droppedNoFigures: 0,
    droppedNoName: 0,
    withRate: lines,
    agreeing: lines,
    fitRejected: false,
    lines,
  });
  it('leaves an untranscribed invoice out of precision and the junk kinds, and says so', () => {
    const t = {
      ...truth,
      line_items: [],
      line_items_status: 'not transcribed (batch/expiry columns present on every row)',
    };
    const c = evaluateInvoice(t, { ...goodPred, lines: read(12, 1) });
    expect(c.lines.precisionPredicted).toBe(0);
    expect(c.diag['diag.excluded.untranscribed.invoices']).toBe(1);
    expect(c.diag['diag.excluded.untranscribed.linesRead']).toBe(12);
    expect(c.lines.predicted).toBe(12);
    expect(Object.keys(c.diag).some((k) => k.startsWith('diag.unmatchedPred.'))).toBe(false);
    expect(summarize(c, 1).lines.precision).toBeNull();
  });
  it('a not-transcribed file that still lists rows keeps recall and fields scored', () => {
    const t = { ...truth, line_items_status: 'not transcribed' };
    const c = evaluateInvoice(t, goodPred);
    expect(c.lines.matched).toBe(goodPred.lines.length);
    expect(c.lines.precisionPredicted).toBe(0);
  });
  it('an empty line_items list counts as untranscribed even without a status', () => {
    const c = evaluateInvoice({ ...truth, line_items: [] }, { ...goodPred, lines: read(3, 1) });
    expect(c.diag['diag.excluded.untranscribed.invoices']).toBe(1);
  });
  it('partly transcribed: only pages with truth rows count', () => {
    const t = {
      ...truth,
      images: [
        { file: 'a.jpg', page: 1 },
        { file: 'b.jpg', page: 2 },
      ],
      line_items_status: 'partly transcribed (photographed pages only)',
      line_items: truth.line_items.map((l) => ({ ...l, page: 1 })),
    };
    const pred = {
      ...goodPred,
      lines: [...goodPred.lines, ...read(30, 2)],
      pageStats: [stat(goodPred.lines.length), stat(30)],
    };
    const c = evaluateInvoice(t, pred);
    expect(c.lines.precisionPredicted).toBe(goodPred.lines.length);
    expect(summarize(c, 1).lines.precision).toBe(1);
    expect(c.diag['diag.excluded.partly.pagesLeftOut']).toBe(1);
    expect(c.diag['diag.excluded.partly.linesRead']).toBe(30);
  });
  it('partly transcribed without page information: recall scored, precision not', () => {
    const t = { ...truth, line_items_status: 'partly transcribed' };
    const c = evaluateInvoice(t, { ...goodPred, lines: [...goodPred.lines, ...read(10, 3)] });
    expect(c.lines.matched).toBe(goodPred.lines.length);
    expect(c.lines.precisionPredicted).toBe(0);
    expect(c.diag['diag.excluded.partlyNoPageInfo.invoices']).toBe(1);
  });
  it('a fully transcribed invoice is unchanged', () => {
    const c = evaluateInvoice(truth, { ...goodPred, lines: [...goodPred.lines, ...read(2, 9)] });
    expect(c.lines.precisionPredicted).toBe(goodPred.lines.length + 2);
    expect(c.lines.precisionMatched).toBe(goodPred.lines.length);
  });
});

describe('unmatched predicted lines are classified', () => {
  it('counts junk rows by kind, with numbers only', () => {
    const junk = (
      description: string,
      qty: number,
      rate: number,
      total: number,
      ar?: 'ok' | 'mismatch',
    ) => ({
      description,
      batchNo: '',
      expiryDate: null,
      invoicedQty: qty,
      freeQty: 0,
      unitCostUgx: rate,
      lineTotalUgx: total,
      ...(ar ? { arithmetic: ar } : {}),
    });
    const pred: PredInvoice = {
      ...goodPred,
      lines: [
        ...goodPred.lines,
        junk('SUB TOTAL AMOUNT', 1, 100, 100),
        junk('CEFOTAXIME 1G INJ', 2, 100, 200, 'ok'),
        junk('12', 3, 100, 300),
        junk('LYNTAB PILLS', 5, 12500, 62500, 'ok'),
        junk('QQQ WWW EEE', 0, 100, 100),
        junk('QQQ WWW EEE', 2, 0, 0),
        junk('XYLO MUCO SYRUP', 2, 100, 200, 'ok'),
        junk('ZEDOCEF 250 TAB', 4, 3000, 99, 'mismatch'),
      ],
    };
    const c = evaluateInvoice(truth, pred);
    expect(c.diag['diag.unmatchedPred.footerOrHeaderText']).toBe(1);
    expect(c.diag['diag.unmatchedPred.noName']).toBe(1);
    expect(c.diag['diag.unmatchedPred.duplicateOfMatched']).toBe(1);
    expect(c.diag['diag.unmatchedPred.noQty']).toBe(1);
    expect(c.diag['diag.unmatchedPred.noPriceNoAmount']).toBe(1);
    expect(c.diag['diag.unmatchedPred.plausibleNoTruthNameAgreeing']).toBe(2); // incl. CEFOTAXIME: not footer text
    expect(c.diag['diag.unmatchedPred.plausibleNearTruthNameDisagreeing']).toBe(1);
  });
});

describe('metrics', () => {
  it('scores a perfect read at 100% and ignores uncertain truth fields', () => {
    const c = evaluateInvoice(truth, goodPred);
    const m = summarize(c, 1);
    expect(m.lines.recall).toBe(1);
    expect(m.lines.precision).toBe(1);
    expect(m.header.invoiceNo.rate).toBe(1);
    expect(m.header.date.rate).toBe(1);
    expect(m.header.grandTotal.rate).toBe(1);
    expect(m.header.supplierMatch.rate).toBe(1);
    expect(m.fieldsOnMatched.qty).toMatchObject({ n: 3, ok: 3 });
    expect(m.fieldsOnMatched.unitPrice.n).toBe(2); // line 3 unit_price is uncertain: not scored
    expect(m.fieldsOnMatched.batch.n).toBe(2); // line 3 has no batch in the truth
    expect(m.fieldsOnMatched.expiry).toMatchObject({ n: 2, ok: 2 });
    expect(m.lines.exactLine.rate).toBe(1);
    expect(m.arithmetic.predConsistent.rate).toBe(1);
    expect(m.invented.batch).toMatchObject({ n: 1, ok: 0 });
    expect(m.failures).toEqual({});
  });

  it('counts a missed line against recall and every field on the truth', () => {
    const pred: PredInvoice = { ...goodPred, lines: goodPred.lines.slice(0, 2) };
    const m = summarize(evaluateInvoice(truth, pred), 1);
    expect(m.lines.recall).toBeCloseTo(2 / 3);
    expect(m.lines.precision).toBe(1);
    expect(m.fieldsOnTruth.qty).toMatchObject({ n: 3, ok: 2 });
    expect(m.fieldsOnMatched.qty).toMatchObject({ n: 2, ok: 2 });
    expect(m.failures['line.missed']).toBe(1);
  });

  it('classifies wrong cells without revealing their values', () => {
    const pred: PredInvoice = {
      ...goodPred,
      invoiceNo: 'TI/26/4101',
      totalUgx: 9250,
      lines: [
        {
          ...(goodPred.lines[0] as PredInvoice['lines'][number]),
          batchNo: 'KL2305B',
          unitCostUgx: 1250,
          lineTotalUgx: 62500,
          arithmetic: 'mismatch',
        },
        goodPred.lines[1] as PredInvoice['lines'][number],
        goodPred.lines[2] as PredInvoice['lines'][number],
      ],
    };
    const m = summarize(evaluateInvoice(truth, pred), 1);
    expect(m.failures).toMatchObject({
      'header.invoiceNo:wrong': 1,
      'header.grandTotal:digit_dropped': 1,
      'batch:one_character': 1,
      'unitPrice:digit_dropped': 1,
    });
    expect(JSON.stringify(m.failures)).not.toMatch(/KL2305|12500|NILE/);
    // the mismatch flag was right: the rate really was misread
    expect(m.arithmetic.flagPrecision).toMatchObject({ n: 1, ok: 1 });
    expect(m.arithmetic.flagRecall).toMatchObject({ n: 1, ok: 1 });
  });

  it('measures product matching against a truth product_id, and agreement without one', () => {
    const matcher = (d: string): string[] =>
      d.startsWith('LYNTAB') ? ['p1', 'x'] : d.startsWith('ZEDO') ? ['x', 'p2'] : ['y'];
    const m = summarize(evaluateInvoice(truth, goodPred, matcher), 1);
    expect(m.matching.top1).toMatchObject({ n: 2, ok: 1 });
    expect(m.matching.top3).toMatchObject({ n: 2, ok: 2 });
    expect(m.matching.agreeTop1).toMatchObject({ n: 1, ok: 1 }); // COFLYN has no product_id
  });

  it('error shape helpers', () => {
    expect(classifyNumberError(0, 5)).toBe('read_as_zero_or_missing');
    expect(classifyNumberError(125, 12500)).not.toBe('digit_dropped');
    expect(classifyNumberError(1250, 12500)).toBe('digit_dropped');
    expect(classifyNumberError(125000, 12500)).toBe('digit_added');
    expect(classifyNumberError(12300, 12500)).toBe('one_digit_substituted');
    expect(classifyTextError('', 'ABC')).toBe('read_as_empty');
    expect(classifyTextError('ABD', 'ABC')).toBe('one_character');
  });

  it('merging counts is additive', () => {
    const a = evaluateInvoice(truth, goodPred);
    const b = evaluateInvoice(truth, goodPred);
    const total = emptyCounts();
    mergeCounts(total, a);
    mergeCounts(total, b);
    expect(total.lines.truth).toBe(6);
    expect(summarize(total, 2).lines.recall).toBe(1);
  });
});

describe('report', () => {
  const run = (t: TruthInvoice, p: PredInvoice): InvoiceRun => ({
    truthFile: 'secret-name.json',
    truth: t,
    pred: p,
    pages: [
      {
        file: 'IMG_1234.jpg',
        page: 1,
        timings: { preprocessMs: 12.4, ocrMs: 3000.2 },
        tokenCount: 100,
        preprocess: {
          rotationDeg: 0,
          orientationProbes: 0,
          blueInk: { maskedFraction: 0.001 },
          deskew: { method: 'perspective', angleDeg: 0.5, reason: null },
        },
      },
    ],
  });
  const otherSupplier: TruthInvoice = { ...truth, supplier: 'LAKESIDE MEDICAL SUPPLIES' };

  it('labels suppliers anonymously and stably', () => {
    const labels = supplierLabels([truth, otherSupplier, truth]);
    expect([...labels.values()].sort()).toEqual(['S1', 'S2']);
    expect(labels.get('LAKESIDE MEDICAL SUPPLIES')).toBe('S1');
  });

  it('an aggregate-only report holds no invoice text, names or files', () => {
    const runs = [run(truth, goodPred), run(otherSupplier, goodPred)];
    const v = buildVariantReport('all', READER_FLAGS_ALL, runs, undefined, { aggregateOnly: true });
    const report = buildReport([v], runs, { node: 'v22' }, { aggregateOnly: true });
    expect(() => assertAggregateOnly(report)).not.toThrow();
    const text = JSON.stringify(report);
    for (const secret of [
      'NILE',
      'LAKESIDE',
      'LYNTAB',
      'KL2305A',
      'IMG_1234',
      'secret-name',
      'TI/26/4100',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(report.dataset.suppliers).sort()).toEqual(['S1', 'S2']);
    expect(v.perImage[0]?.preprocess.deskew?.method).toBe('perspective');
    expect(v.timing.ocrMs.median).toBe(3000);
  });

  it('a full report carries the raw content, and the guard refuses to call it aggregate-only', () => {
    const runs = [run(truth, goodPred)];
    const v = buildVariantReport('all', READER_FLAGS_ALL, runs, undefined, {
      aggregateOnly: false,
    });
    const report = buildReport([v], runs, {}, { aggregateOnly: false });
    expect(v.raw?.[0]?.truth.supplier).toContain('NILE');
    expect(() => assertAggregateOnly(report)).toThrow(/not aggregate-only/);
  });

  it('compares variants against the first, in percentage points', () => {
    const bad: PredInvoice = { ...goodPred, lines: goodPred.lines.slice(0, 2) };
    const runsBad = [run(truth, bad)];
    const runsGood = [run(truth, goodPred)];
    const base = buildVariantReport('baseline', READER_FLAGS_NONE, runsBad, undefined, {
      aggregateOnly: true,
    });
    const all = buildVariantReport('all', READER_FLAGS_ALL, runsGood, undefined, {
      aggregateOnly: true,
    });
    const cmp = compareVariants([base, all]);
    expect(cmp[0]).toMatchObject({ variant: 'all', against: 'baseline' });
    expect(cmp[0]?.deltas['lineRecall']).toBeCloseTo(33.3, 1);
  });
});

describe('truth and catalogue input', () => {
  it('validates the truth format', () => {
    expect(() => parseTruthInvoice({})).toThrow(/supplier/);
    expect(() => parseTruthInvoice({ supplier: 'x', images: [], line_items: [] })).toThrow(
      /images/,
    );
    expect(() =>
      parseTruthInvoice({ supplier: 'x', images: [{ file: 'a' }], line_items: [{}] }),
    ).toThrow(/description/);
    expect(
      parseTruthInvoice({ supplier: 'x', images: [{ file: 'a' }], line_items: [] }).supplier,
    ).toBe('x');
  });

  it('parses a catalogue CSV with flexible headers', () => {
    const c = parseCatalogueCsv(
      'ID,Name,Generic,Strength,Form\nA1,Lyntab,Paracetamol,500mg,tablet\n,Zedocef,,,\n',
    );
    expect(c).toHaveLength(2);
    expect(c[0]).toMatchObject({
      id: 'A1',
      brandName: 'Lyntab',
      genericName: 'Paracetamol',
      strength: '500mg',
      dosageForm: 'tablet',
    });
    expect(c[1]?.id).toBe('row-2');
    expect(() => parseCatalogueCsv('foo,bar\n1,2\n')).toThrow(/brand_name/);
  });
});

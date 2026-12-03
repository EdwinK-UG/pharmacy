import { describe, expect, it } from 'vitest';
import {
  parsePhotoLayout,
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

describe('multi-page invoices and supplier layout memory', () => {
  const page1 = layoutAPage(ROWS_A.slice(0, 1), true, false);
  const page2 = layoutAPage(ROWS_A.slice(1), false, true, 150); // continuation: no header

  it('without layout memory a page without a header yields no lines (baseline)', () => {
    const d = reconstructInvoiceFromPages(
      [
        { tokens: page1, width: 1240 },
        { tokens: page2, width: 1240 },
      ],
      'T1_OCR',
    );
    expect(d.lines).toHaveLength(1);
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

import { describe, expect, it } from 'vitest';
import { reconstructInvoiceFromPages } from './layout.js';
import { DEFAULT_READER_FLAGS, READER_FLAGS_NONE, parseReaderFlags } from './photo-reader.js';
import type { PositionedTextToken } from './types.js';

/** A box at (x, y) whose width follows its text (11 px per character). */
function tok(text: string, x: number, y: number): PositionedTextToken {
  return { text, x, y, width: Math.max(10, text.length * 11), height: 23, confidence: 0.93 };
}
/** Right-aligned: the box ends at `right`. */
function rtok(text: string, right: number, y: number): PositionedTextToken {
  return tok(text, right - Math.max(10, text.length * 11), y);
}

interface Line {
  n: number;
  desc: string;
  qty: number;
  unit: string;
  batch: string;
  exp: string;
  rate: number;
}

const money = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: 2 });

// Made-up products, batches, quantities, dates and prices.
const LINES: Line[] = [
  {
    n: 31,
    desc: 'Zorvilex Tabs 10x10',
    qty: 4,
    unit: 'Box',
    batch: 'TQ5813',
    exp: '30-Nov-29',
    rate: 4350,
  },
  {
    n: 32,
    desc: 'Kemadol Syrup 100ml',
    qty: 12,
    unit: 'Btl',
    batch: 'RW-917K',
    exp: '31-Dec-31',
    rate: 1850,
  },
  {
    n: 33,
    desc: 'Brivacort Cream 15gm',
    qty: 6,
    unit: 'Nos',
    batch: 'HN44380',
    exp: '30-Apr-32',
    rate: 6100,
  },
  {
    n: 34,
    desc: 'Lomarin Caps 30s',
    qty: 9,
    unit: 'Dos',
    batch: 'PX7156D',
    exp: '31-Mar-32',
    rate: 950,
  },
  {
    n: 35,
    desc: 'Fenadil Tab 1x4',
    qty: 7,
    unit: 'Vial',
    batch: 'GL3092M',
    exp: '31-Aug-31',
    rate: 2750,
  },
  {
    n: 36,
    desc: 'Ostrevan Drops',
    qty: 25,
    unit: 'Bot',
    batch: 'DV621R',
    exp: '28-Feb-30',
    rate: 5400,
  },
];

const SUM = LINES.reduce((s, l) => s + l.rate * l.qty, 0);

interface PageOptions {
  /** Merge the line number into the name box ("31 Zorvilex Tabs 10x10"). */
  serialInName?: boolean;
  /** Merge the quantity and batch into one box ("5 Pkt ZV2611"). */
  qtyWithBatch?: boolean;
  footer?: boolean;
  header?: boolean;
  lines?: Line[];
}

/** A page of a long invoice: rows only, or with the supplier block and a header row on top. */
function page(opts: PageOptions = {}): PositionedTextToken[] {
  const lines = opts.lines ?? LINES;
  const t: PositionedTextToken[] = [];
  let y = 120;
  t.push(tok('Tax Invoice', 820, y));
  y += 35;
  if (opts.header) {
    t.push(tok('Quillfield Medical Ltd.(Head Office)', 260, y), tok('Invoice No.', 1250, y));
    t.push(tok('QM/26/77', 1450, y));
    y += 32;
    t.push(tok('Consignee (Ship to)', 260, y));
    y += 32;
    t.push(tok('Riverbend Chemists', 260, y));
    y += 50;
    t.push(
      tok('Sr.No', 250, y),
      tok('Description of Goods', 330, y),
      tok('Quantity', 910, y),
      tok('Batch', 1018, y),
      tok('Expiry', 1146, y),
      tok('Rate', 1330, y),
      tok('Amount', 1510, y),
      tok('Tax', 1650, y),
    );
    y += 40;
  } else {
    t.push(tok('(Page:2)', 860, y));
    y += 70;
  }
  for (const l of lines) {
    const qty = `${String(l.qty)} ${l.unit}`;
    if (opts.serialInName) t.push(tok(`${String(l.n)} ${l.desc}`, 262, y));
    else t.push(tok(String(l.n), 262, y), tok(l.desc, 320, y));
    if (opts.qtyWithBatch) t.push(tok(`${qty} ${l.batch}`, 1005 - qty.length * 11, y));
    else t.push(rtok(qty, 1005, y), tok(l.batch, 1018, y));
    t.push(
      tok(l.exp, 1146, y),
      rtok(money(l.rate), 1382, y),
      rtok(money(l.rate * l.qty), 1587, y),
      tok('0 %', 1650, y),
    );
    y += 31;
  }
  if (opts.footer !== false) {
    y += 15;
    t.push(rtok(money(SUM), 1587, y));
    y += 40;
    t.push(tok('Amount Chargeable (in words)', 262, y), tok('E. & O.E', 1500, y));
    y += 30;
    t.push(tok('UGX Two Hundred Thirty Nine Thousand Only', 262, y));
    y += 60;
    t.push(tok('Tax Rate', 262, y), tok('Taxable Value', 700, y), tok('Total', 1300, y));
    y += 30;
    t.push(tok('Standard 18%', 262, y), tok('6,013.56', 700, y), tok('1,082.44', 1000, y));
    t.push(tok('7,096.00', 1300, y));
    y += 30;
    t.push(tok('Exempt', 262, y), tok('-', 700, y), tok('231,904.00', 1300, y));
    y += 60;
    t.push(tok('Received by', 262, y), tok('For Quillfield Medical Ltd.(Head Office)', 1100, y));
    y += 60;
    t.push(tok('Authorised Signatory', 1300, y));
  }
  return t;
}

const read = (pages: PositionedTextToken[][], flags = DEFAULT_READER_FLAGS) =>
  reconstructInvoiceFromPages(
    pages.map((tokens) => ({ tokens, width: 1920 })),
    'T1_OCR',
    { flags },
  );

describe('a page with no header row, read on its own', () => {
  it('finds its lines from the figures', () => {
    const res = read([page()]);
    expect(res.pageLayoutSources).toEqual(['data']);
    expect(res.lines).toHaveLength(LINES.length);
    LINES.forEach((l, i) => {
      expect(res.lines[i]).toMatchObject({
        description: l.desc,
        invoicedQty: l.qty,
        batchNo: l.batch,
        unitCostUgx: l.rate,
        lineTotalUgx: l.rate * l.qty,
      });
    });
    expect(res.lines[0]?.expiryDate).toBe('2029-11-30');
  });

  it('reads the lines when the line number sits in the name box', () => {
    const res = read([page({ serialInName: true })]);
    expect(res.lines.map((l) => l.description)).toEqual(LINES.map((l) => l.desc));
  });

  it('reads the lines when the quantity and batch arrive as one box', () => {
    const res = read([page({ qtyWithBatch: true })]);
    expect(res.lines.map((l) => [l.invoicedQty, l.batchNo])).toEqual(
      LINES.map((l) => [l.qty, l.batch]),
    );
  });

  it('never reads the total, the tax table or the footer as lines', () => {
    const res = read([page()]);
    const names = res.lines.map((l) => l.description).join(' | ');
    expect(names).not.toMatch(/Standard|Exempt|Amount|Received|Signatory/);
    expect(res.subtotalUgx).toBe(SUM);
  });

  it('never puts a line in the supplier, and takes the footer "For <company> Ltd" name', () => {
    const res = read([page()]);
    expect(res.supplierName).toBe('Quillfield Medical Ltd.');
  });

  it('leaves the supplier empty when the page names none', () => {
    const res = read([page({ footer: false })]);
    expect(res.lines).toHaveLength(LINES.length);
    expect(res.supplierName).toBe('');
  });

  it('does not take a "for any queries" sentence as the supplier', () => {
    const tokens = page({ footer: false });
    tokens.push(tok('Thank you for any queries call us', 262, 900));
    expect(read([tokens]).supplierName).toBe('');
  });

  it('needs at least three rows whose figures agree', () => {
    const res = read([page({ lines: LINES.slice(0, 2), footer: false })]);
    expect(res.lines).toHaveLength(0);
    expect(res.pageLayoutSources).toEqual([null]);
  });

  it('works out no columns when the batch and expiry come before the quantity', () => {
    const tokens: PositionedTextToken[] = [];
    LINES.forEach((l, i) => {
      const y = 300 + i * 31;
      tokens.push(
        tok(String(l.n), 262, y),
        tok(l.desc, 320, y),
        tok(l.batch, 700, y),
        tok(l.exp, 820, y),
        rtok(`${String(l.qty)} ${l.unit}`, 1005, y),
        rtok(money(l.rate), 1382, y),
        rtok(money(l.rate * l.qty), 1587, y),
      );
    });
    expect(read([tokens]).lines).toHaveLength(0);
  });

  it('keeps the old result with the data-columns switch off', () => {
    const res = read([page()], READER_FLAGS_NONE);
    expect(res.lines).toHaveLength(0);
  });
});

describe('a header page and a page with no header, read together', () => {
  it('gives one supplier and every line once', () => {
    const second = LINES.map((l) => ({ ...l, n: l.n + 6, batch: `${l.batch}X` }));
    const res = read([page({ header: true, footer: false }), page({ lines: second })]);
    expect(res.pageLayoutSources).toEqual(['header', 'carry']);
    expect(res.lines).toHaveLength(LINES.length * 2);
    expect(res.supplierName).toBe('Quillfield Medical Ltd.');
  });
});

describe('the supplier block at the top', () => {
  it('takes the company name beside "Invoice No." and stops at the buyer block', () => {
    const res = read([page({ header: true })]);
    expect(res.supplierName).toBe('Quillfield Medical Ltd.');
  });

  it('never takes the buyer as the supplier', () => {
    const tokens = page({ header: true }).filter((t) => !t.text.startsWith('Quillfield'));
    const res = read([tokens]);
    expect(res.supplierName).not.toMatch(/Riverbend|Consignee/);
  });
});

describe('the data-columns switch', () => {
  it('is on by default and can be turned off by name', () => {
    expect(DEFAULT_READER_FLAGS.dataColumns).toBe(true);
    expect(parseReaderFlags('-data-columns').dataColumns).toBe(false);
  });
});

/** Rows of a header invoice whose "in words" line is printed above the total. */
function wordsBeforeTotal(lines: Line[], printedTotal: number): PositionedTextToken[] {
  const t = page({ header: true, footer: false, lines });
  let y = Math.max(...t.map((k) => k.y)) + 45;
  t.push(tok('Amount Chargeable (in words)', 262, y));
  y += 30;
  t.push(tok('UGX Two Hundred Thirty Nine Thousand Only', 262, y));
  y += 40;
  t.push(tok('Total', 262, y), rtok(money(printedTotal), 1587, y));
  return t;
}

describe('the printed total', () => {
  it('is still read when the "in words" line comes before it', () => {
    const res = read([wordsBeforeTotal(LINES, SUM)]);
    expect(res.lines).toHaveLength(LINES.length);
    expect(res.totalUgx).toBe(SUM);
  });

  it('shows a missing line: the printed total stays above the sum of the lines read', () => {
    const res = read([wordsBeforeTotal(LINES.slice(1), SUM)]);
    expect(res.lines).toHaveLength(LINES.length - 1);
    expect(res.totalUgx).toBe(SUM);
    expect(res.subtotalUgx).toBeLessThan(res.totalUgx);
  });
});

describe('a discount figure between the rate and the amount', () => {
  /** A page with no header where some rows print a discount before the amount. */
  function discountPage(withDiscount: number[]): PositionedTextToken[] {
    const t: PositionedTextToken[] = [tok('(Page:2)', 860, 120)];
    let y = 260;
    LINES.forEach((l, i) => {
      const gross = l.rate * l.qty;
      const discount = withDiscount.includes(i) ? 500 : 0;
      t.push(
        tok(String(l.n), 262, y),
        tok(l.desc, 320, y),
        rtok(`${String(l.qty)} ${l.unit}`, 1005, y),
        tok(l.batch, 1018, y),
        tok(l.exp, 1146, y),
        rtok(money(l.rate), 1382, y),
        rtok(money(gross - discount), 1587, y),
        tok('0 %', 1650, y),
      );
      if (discount) t.push(rtok(money(discount), 1470, y));
      y += 31;
    });
    return t;
  }

  it('never joins two figures into one rate or amount', () => {
    const res = read([discountPage([1, 4])]);
    expect(res.lines).toHaveLength(LINES.length);
    for (const line of res.lines) {
      expect(line.unitCostUgx).toBeLessThan(100_000);
      expect(line.lineTotalUgx).toBeLessThan(1_000_000);
    }
  });

  it('reads the rows without a discount as usual', () => {
    const res = read([discountPage([1, 4])]);
    for (const i of [0, 2, 3, 5]) {
      const l = LINES[i];
      expect(res.lines[i]).toMatchObject({
        unitCostUgx: l?.rate,
        lineTotalUgx: (l?.rate ?? 0) * (l?.qty ?? 0),
      });
    }
  });

  it('asks about the rate and marks the figures for checking on a row with a discount', () => {
    const res = read([discountPage([1, 4])]);
    for (const i of [1, 4]) {
      const line = res.lines[i];
      const l = LINES[i];
      const amountRight = line?.lineTotalUgx === (l?.rate ?? 0) * (l?.qty ?? 0) - 500;
      const low = (field: string) =>
        res.confidences.some((c) => c.lineIndex === i && c.field === field && c.confidence < 0.85);
      if (line?.unitCostUgx !== l?.rate) expect(line?.costIssue).toBeDefined();
      if (!amountRight) expect(low('lineTotalUgx')).toBe(true);
      expect(low('unitCostUgx') || low('lineTotalUgx')).toBe(true);
    }
  });
});

describe('the supplier named in the footer', () => {
  it('takes the company from "For and on behalf of"', () => {
    const tokens = page({ footer: false });
    tokens.push(tok('FOR AND ON BEHALF OF NORTHWIND DRUGSTORE LTD', 1000, 900));
    expect(read([tokens]).supplierName).toBe('NORTHWIND DRUGSTORE LTD');
  });

  it('never takes the buyer from a "Received ... For <buyer> Ltd" line', () => {
    const tokens = page({ footer: false });
    tokens.push(tok('Received the above goods in good order For Riverbend Chemists Ltd', 262, 900));
    expect(read([tokens]).supplierName).toBe('');
  });

  it('keeps the supplier from the top of a header invoice over a buyer line in the footer', () => {
    const tokens = page({ header: true, footer: false });
    tokens.push(tok('Goods received by customer For Riverbend Chemists Ltd', 262, 900));
    expect(read([tokens]).supplierName).toBe('Quillfield Medical Ltd.');
  });
});

import { describe, expect, it } from 'vitest';
import { createImage } from './image.js';
import { reconstructInvoiceFromPages, reconstructInvoiceFromPositionedTokens } from './layout.js';
import { lotSheet, recheckedLots, weakLots } from './lot-recheck.js';
import { parseReaderFlags } from './photo-reader.js';
import {
  checkedMoney,
  priceText,
  printedBatch,
  printedExpiry,
  quantityText,
  readDetails,
  receiptFigures,
} from './printed-rows.js';
import type { PositionedTextToken as Token } from './types.js';

const flags = parseReaderFlags('+printed-rows');
const box = (text: string, x: number, y: number, width = 60): Token => ({
  text,
  x,
  y,
  width,
  height: 20,
  confidence: 0.98,
});
const row = (y: number, ...cells: string[]) =>
  cells.flatMap((text, i) => (text ? [box(text, 30 + 160 * i, y)] : []));
const parse = (tokens: Token[]) =>
  reconstructInvoiceFromPositionedTokens(tokens, 'T1_OCR', { flags, pageWidth: 1250 });

describe('printed figures', () => {
  it('is opt-in and leaves other presets unchanged', () => {
    expect(parseReaderFlags('default')).toMatchObject({ printedRows: false, lotRecheck: false });
    expect(flags).toMatchObject({ printedRows: true, lotRecheck: false });
  });
  it('keeps the whole quantity before zero cents, including free goods', () => {
    expect(quantityText('17.00 Jar').trim().split(/\s+/)).toEqual(['17', 'Jar']);
    expect(quantityText('17 + 6')).toBe('17 + 6');
    expect(quantityText('17.45 Jar')).toBe('17.45 Jar');
  });
  it('needs two cents and an explicit unit or a unique arithmetic check', () => {
    expect(priceText('6,345.00|Jar')).toBe('6,345.00');
    expect(priceText('6345 2670')).toBe('6345 2670');
    expect(checkedMoney(3, '6,345.001', '19,035.00')).toEqual({ rate: 6345, amount: 19035 });
    expect(checkedMoney(3, '6,345.001', '18,035.00')).toBeNull();
    expect(checkedMoney(3, '6,000', '18')).toBeNull();
  });
  it('keeps the printed punctuation of mixed lot identifiers', () => {
    expect(printedBatch('72.AZR9346', '')).toBe('72.AZR9346');
    expect(printedBatch('03.2031', '')).toBe('');
    expect(printedBatch('7.5ML', '')).toBe('');
  });
  it('checks a damaged suffix against both other figures', () => {
    const read = (amount: string) =>
      parse([
        ...row(40, 'Description', 'Qty', 'Rate', 'Amount'),
        ...row(80, 'Zirvex Powder', '3 Pkt', '6,345.00|P1kt', amount),
      ]);
    const r = read('19,035.00');
    expect(r.lines[0]?.unitCostUgx).toBe(6345);
    expect(r.confidences.find((c) => c.field === 'unitCostUgx')?.confidence).toBeLessThanOrEqual(
      0.6,
    );
    expect(read('18,035.00').lines[0]?.unitCostUgx).toBe(0);
    expect(checkedMoney(3, '6,345.00', '19,035.0W1')).toEqual({ rate: 6345, amount: 19035 });
    expect(checkedMoney(3, '6,345.00', '17,035.0W1')).toBeNull();
  });
  it('only partitions a compact receipt when all digits agree', () => {
    expect(receiptFigures('7 592.004144.00')).toEqual({ qty: '7', rate: '592', amount: '4144' });
    expect(receiptFigures('7 592.004140.00')).toBeNull();
    expect(receiptFigures('7 592.00-4144.00')).toBeNull();
  });
  it('keeps a blank quantity on a discounted table', () => {
    const r = parse([
      ...row(40, 'Description', 'Qty', 'Rate', 'Discount', 'Amount'),
      ...row(80, 'Fictional Drops', '', '5,129.00', '6%', '10,258.00'),
    ]);
    expect(r.lines[0]?.invoicedQty).toBe(0);
  });
  it('uses the adjacent headings only on photos and marks the result for review', () => {
    const tokens = [
      ...row(40, 'Descriptlon', 'Quantlty', 'Rate', 'Amount'),
      ...row(80, 'Zirvex Powder', '4.00 Pkt', '5,129.00|Jar', '20,516.00'),
    ];
    const r = parse(tokens);
    expect(r.lines[0]).toMatchObject({
      description: 'Zirvex Powder',
      invoicedQty: 4,
      unitCostUgx: 5129,
      lineTotalUgx: 20516,
    });
    expect(r.confidences.every((c) => c.confidence <= 0.6)).toBe(true);
    const pdf = (spec: string) =>
      reconstructInvoiceFromPositionedTokens(tokens, 'T0_PDF', { flags: parseReaderFlags(spec) });
    expect(pdf('+printed-rows')).toEqual(pdf('default'));
  });
  it('keeps label rows with their purchase and a repeated quantity separate', () => {
    const r = parse([
      ...row(40, 'Description', 'Quantity', 'Rate', 'Amount'),
      ...row(80, 'Zirvex Powder', '7 Pkt', '5,129.00', '35,903.00'),
      ...row(104, 'Batch: QM8093', '7 Pkt'),
      ...row(127, 'Expiry: 14-Nov-2035'),
      ...row(165, 'Nimoru Gel', '3 Pkt', '5,129.00', '15,387.00'),
    ]);
    expect(r.lines).toHaveLength(2);
    expect(r.lines[0]).toMatchObject({
      batchNo: 'QM8093',
      expiryDate: '2035-11-14',
      invoicedQty: 7,
    });
    expect(r.confidences.find((c) => c.field === 'batchNo')?.confidence).toBeLessThanOrEqual(0.6);
  });
  it('never selects one of several batches or a manufacture date', () => {
    const labels = ['batch ZZ784', 'mfg 15-Sep-2032', 'batch QR748'];
    expect(readDetails(labels)).toMatchObject({ multiple: true, batch: '', expiry: '' });
    expect(readDetails([...labels, 'expiry 04-Apr-35'])).toMatchObject({ expiry: '' });
    expect(readDetails([...labels, 'expiry 04-Apr-35', 'expiry 05-Apr-35'])).toMatchObject({
      expiry: '',
    });
    expect(
      readDetails(['batch ZZ784', 'expiry 04-Apr-35', 'batch QR748', 'expiry 04-Apr-35']),
    ).toMatchObject({ batch: '', expiry: '04-Apr-35' });
    expect(readDetails(['mfg 15-Sep-2032'])).toBeNull();
    expect(printedExpiry('480 Days')).toBeNull();
    expect(printedExpiry('05-JU-2031')).toBeNull();
    expect(printedExpiry('05-Detc-2031')).toBe('2031-12-05');
    expect(printedBatch('23x47', '')).toBe('');
  });
  it('uses the order of complete columns across a bent continuation page', () => {
    const first = [
      ...row(30, 'Description', 'Qty', 'Batch', 'Expiry', 'Rate', 'Amount', 'Tax'),
      ...row(70, 'Nimoru Gel', '4 Pkt', 'FZ812', '06-Dec-34', '3,421.00', '13,684.00', '0'),
    ];
    const next = Array.from({ length: 9 }, (_, i) => {
      const tokens = row(
        120 + 40 * i,
        'Zirvex Powder ' + String(i),
        '4 Pkt',
        'QA' + String(713 + i),
        '07-Dec-34',
        '3,421.00',
        '13,684.00',
        '0',
      );
      return tokens.map((t, j) => (j === 0 ? { ...t, y: t.y - 31 + i * 3 } : t));
    }).flat();
    const r = reconstructInvoiceFromPages(
      [
        { tokens: first, width: 1250 },
        { tokens: next, width: 1250 },
      ],
      'T1_OCR',
      { flags },
    );
    expect(r.lines).toHaveLength(10);
    expect(r.lines[7]).toMatchObject({ description: 'Zirvex Powder 6', batchNo: 'QA719' });
    expect(r.confidences.filter((c) => c.lineIndex === 7).every((c) => c.confidence <= 0.6)).toBe(
      true,
    );
    const wrong = next.map((t) => (t.text === '13,684.00' ? { ...t, text: '66,119.00' } : t));
    const bad = reconstructInvoiceFromPages(
      [
        { tokens: first, width: 1250 },
        { tokens: wrong, width: 1250 },
      ],
      'T1_OCR',
      { flags },
    );
    expect(bad.pageStats[1]?.fitRejected).toBe(true);
  });
});

describe('local lot recheck', () => {
  const cell = { ...box('QO076', 100, 60), confidence: 0.89 };
  const blank = createImage(960, 100);
  it('requires a batch heading and several codes, and caps work per page', () => {
    const codes = Array.from({ length: 14 }, (_, i) => ({ ...cell, y: 60 + i * 28 }));
    expect(weakLots(codes)).toEqual([]);
    expect(weakLots([box('Batch', 100, 20), box('Expiry', 245, 20), ...codes])).toHaveLength(10);
    expect(lotSheet(createImage(420, 210), 420, [cell])).toMatchObject({ width: 960, height: 100 });
  });
  it('requires agreement across crops, not duplicates in one crop', () => {
    const read = (x: number, text = 'Q0076') => box(text, x, 30);
    expect(recheckedLots([cell], [cell], [read(20), read(26)], blank)).toEqual([cell]);
    expect(recheckedLots([cell], [cell], [read(20), read(340)], blank)[0]).toMatchObject({
      text: 'Q0076',
      confidence: 0.6,
    });
    expect(recheckedLots([cell], [cell], [read(20, 'K0076'), read(340, 'K0076')], blank)).toEqual([
      cell,
    ]);
  });
  it('checks separated glyphs in two views before resolving a repeated zero', () => {
    const img = createImage(960, 100);
    for (const offset of [0, 320]) {
      for (let i = 0; i < 5; i++)
        for (let y = 25; y < 52; y++)
          for (let x = 0; x < 10; x++) {
            const pos = 4 * (y * 960 + offset + 20 + i * 17 + x);
            img.data[pos] = 0;
          }
      const got = recheckedLots([cell], [cell], [], img)[0];
      if (offset === 0) expect(got).toEqual(cell);
      else expect(got).toMatchObject({ text: 'Q0076', confidence: 0.6 });
    }
  });
});

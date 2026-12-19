import { describe, expect, it } from 'vitest';
import { reconstructInvoiceFromPages } from './layout.js';
import { cleanBatchCell } from './normalizers.js';
import { DEFAULT_READER_FLAGS } from './photo-reader.js';
import type { PositionedTextToken } from './types.js';

/** A box at (x, y) whose width follows its text (11 px per character). */
function tok(text: string, x: number, y: number): PositionedTextToken {
  return { text, x, y, width: Math.max(10, text.length * 11), height: 23, confidence: 0.93 };
}
function rtok(text: string, right: number, y: number): PositionedTextToken {
  return tok(text, right - Math.max(10, text.length * 11), y);
}
const money = (n: number): string => n.toLocaleString('en-US', { minimumFractionDigits: 2 });

interface Row {
  qty: number;
  unit: string;
  batch: string;
  rate: number;
  /** How the qty and batch boxes arrive. */
  boxes?: 'apart' | 'one-box-reaching-batch' | 'one-box-in-qty' | 'batch-box-in-qty';
  expiry?: string;
}

const QTY_RIGHT = 1005;
const BATCH_X = 1030;

/** A header page with made-up products; each row's qty and batch arrive as the row says. */
function page(rows: Row[]): PositionedTextToken[] {
  const t: PositionedTextToken[] = [];
  let y = 150;
  t.push(
    tok('Sr.No', 250, y),
    tok('Description of Goods', 330, y),
    tok('Quantity', 910, y),
    tok('Batch', BATCH_X, y),
    tok('Expiry', 1146, y),
    tok('Rate', 1330, y),
    tok('Amount', 1510, y),
    tok('Tax', 1650, y),
  );
  rows.forEach((r, i) => {
    y = 200 + i * 31;
    const qty = `${String(r.qty)} ${r.unit}`;
    t.push(tok(String(i + 1), 262, y), tok(`Zorvilex Tab ${String(i + 1)}`, 320, y));
    const boxes = r.boxes ?? 'apart';
    if (boxes === 'apart') t.push(rtok(qty, QTY_RIGHT, y), tok(r.batch, BATCH_X, y));
    else if (boxes === 'one-box-reaching-batch') {
      // the qty part ends at the qty column's edge; the batch part runs into the batch column
      t.push(tok(`${qty} ${r.batch}`, QTY_RIGHT - qty.length * 11, y));
    } else if (boxes === 'one-box-in-qty') {
      t.push(rtok(`${qty} ${r.batch}`, QTY_RIGHT, y));
    } else {
      // two boxes, both inside the qty column
      const b = rtok(r.batch, QTY_RIGHT, y);
      t.push(rtok(qty, b.x - 8, y), b);
    }
    if (r.expiry !== '') t.push(tok(r.expiry ?? '30-Nov-29', 1146, y));
    t.push(rtok(money(r.rate), 1382, y), rtok(money(r.rate * r.qty), 1587, y), tok('0 %', 1650, y));
  });
  return t;
}

const read = (rows: Row[]) =>
  reconstructInvoiceFromPages([{ tokens: page(rows), width: 1920 }], 'T1_OCR', {
    flags: DEFAULT_READER_FLAGS,
  }).lines;

describe('batch cells of other shapes', () => {
  it('keeps a batch of digits only in its own column', () => {
    const lines = read([
      { qty: 3, unit: 'Pcs', batch: '418', rate: 4700 },
      { qty: 30, unit: 'Sct', batch: '073', rate: 650 },
      { qty: 6, unit: 'Rol', batch: '73950418', rate: 2150 },
    ]);
    expect(lines.map((l) => [l.invoicedQty, l.batchNo])).toEqual([
      [3, '418'],
      [30, '073'],
      [6, '73950418'],
    ]);
  });

  it('keeps a letter prefix printed apart from a dotted number', () => {
    expect(cleanBatchCell('RV 07.41').value).toBe('RV07.41');
    expect(read([{ qty: 4, unit: 'Bot', batch: 'RV 07.41', rate: 4150 }])[0]?.batchNo).toBe(
      'RV07.41',
    );
  });

  it('never takes a dotted number alone as a batch: it reads as a date', () => {
    expect(cleanBatchCell('07.41').value).toBe('');
  });

  it('splits a qty box that runs into the batch column', () => {
    const lines = read([
      { qty: 7, unit: 'Pkt', batch: '5183', rate: 3300, boxes: 'one-box-reaching-batch' },
      { qty: 9, unit: 'Pcs', batch: 'TM48K207R', rate: 1450, boxes: 'one-box-reaching-batch' },
      { qty: 30, unit: 'Sct', batch: '073', rate: 650, boxes: 'one-box-reaching-batch' },
    ]);
    expect(lines.map((l) => [l.invoicedQty, l.batchNo])).toEqual([
      [7, '5183'],
      [9, 'TM48K207R'],
      [30, '073'],
    ]);
  });

  it('moves a batch box that sits in the qty column when the batch column is empty', () => {
    const lines = read([
      { qty: 30, unit: 'Sct', batch: '073', rate: 650, boxes: 'batch-box-in-qty' },
      { qty: 3, unit: 'Pkt', batch: 'KM2611', rate: 2350, boxes: 'batch-box-in-qty' },
      { qty: 6, unit: 'Pkt', batch: 'AB1234', rate: 1000 },
    ]);
    expect(lines.map((l) => [l.invoicedQty, l.batchNo])).toEqual([
      [30, '073'],
      [3, 'KM2611'],
      [6, 'AB1234'],
    ]);
  });

  it('splits one box inside the qty column only for a batch-shaped tail and an expiry', () => {
    const lines = read([
      { qty: 40, unit: 'Unt', batch: '480317', rate: 350, boxes: 'one-box-in-qty' },
      { qty: 11, unit: 'Rol', batch: 'WD83154', rate: 950, boxes: 'one-box-in-qty' },
      // 4 digits inside the qty column with nothing else to go on: left as read
      { qty: 2, unit: 'Box', batch: '1000', rate: 700, boxes: 'one-box-in-qty' },
      // no expiry on the row: left as read
      { qty: 7, unit: 'Unt', batch: '554433', rate: 100, boxes: 'one-box-in-qty', expiry: '' },
    ]);
    expect(lines.map((l) => l.batchNo)).toEqual(['480317', 'WD83154', '', '']);
    expect(lines.slice(0, 2).map((l) => l.invoicedQty)).toEqual([40, 11]);
  });

  it('never moves a box when the qty left over does not agree with the rate and amount', () => {
    const tokens = page([
      { qty: 30, unit: 'Sct', batch: '073', rate: 650, boxes: 'batch-box-in-qty' },
    ]).map((t) => (t.text === money(30 * 650) ? { ...t, text: money(23 * 650) } : t));
    const lines = reconstructInvoiceFromPages([{ tokens, width: 1920 }], 'T1_OCR', {
      flags: DEFAULT_READER_FLAGS,
    }).lines;
    expect(lines[0]?.batchNo).toBe('');
  });

  it('never takes an expiry or a price that sits in the qty column as the batch', () => {
    for (const stray of ['30-Nov-29', '2,350.00']) {
      const tokens = page([{ qty: 3, unit: 'Pkt', batch: '', rate: 2350, expiry: '' }]);
      const q = tokens.find((t) => t.text === '3 Pkt');
      if (!q) throw new Error('no qty box');
      q.x = 840;
      tokens.push(tok(stray, 900, q.y));
      const lines = reconstructInvoiceFromPages([{ tokens, width: 1920 }], 'T1_OCR', {
        flags: DEFAULT_READER_FLAGS,
      }).lines;
      expect(lines[0]?.batchNo).toBe('');
    }
  });
});

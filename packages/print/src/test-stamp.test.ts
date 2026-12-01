import { describe, expect, it } from 'vitest';
import { describeEscPos } from './escpos.js';
import {
  formatEscPosLabel,
  formatLabelText,
  formatLabelsHtml,
  LABEL_SIZES,
  paginateLabel,
} from './label.js';
import {
  formatEscPosReceipt,
  formatReceiptHtml,
  formatReceiptText,
  layoutReceipt,
} from './receipt.js';
import { longDoseLabel, pilotReceipt } from './test-fixtures.js';
import { formatTsplLabelText } from './tspl.js';

const STAMP = 'TEST — NOT FOR SALE';

/** ADR-016: a test build stamps every document; a production document is byte-for-byte unchanged. */
describe('the TEST stamp on printed documents', () => {
  it('is on top and at the bottom of a receipt, in text, ESC/POS and HTML', () => {
    const doc = { ...pilotReceipt, stamp: STAMP };
    const text = formatReceiptText(doc);
    const lines = text.trimEnd().split('\n');
    expect(lines[0]?.trim()).toBe(STAMP);
    expect(lines[lines.length - 1]?.trim()).toBe(STAMP);
    expect(formatReceiptText(doc, { dose: 'tearOff' }).split(STAMP).length - 1).toBeGreaterThan(2);
    expect(describeEscPos(formatEscPosReceipt(doc))).toContain('NOT FOR SALE');
    expect(formatReceiptHtml(doc)).toContain('NOT FOR SALE');
  });

  it('is on every tear-off slip', () => {
    const { slips } = layoutReceipt({ ...pilotReceipt, stamp: STAMP }, { dose: 'tearOff' });
    expect(slips.length).toBeGreaterThan(0);
    for (const slip of slips) expect(slip.some((l) => l.text.includes(STAMP))).toBe(true);
  });

  it('is on every label page, in every size and format', () => {
    const doc = { ...longDoseLabel, stamp: STAMP };
    for (const size of LABEL_SIZES) {
      const pages = paginateLabel(doc, size);
      expect(pages.length).toBeGreaterThan(0);
      for (const page of pages) {
        expect(page.some((l) => l.text.includes('NOT FOR SALE'))).toBe(true);
      }
      expect(formatLabelText(doc, size)).toContain('NOT FOR SALE');
      expect(describeEscPos(formatEscPosLabel(doc, size))).toContain('NOT FOR SALE');
      expect(formatTsplLabelText(doc, size)).toContain('NOT FOR SALE');
      expect(formatLabelsHtml([doc], size)).toContain('data-field="test-stamp"');
    }
  });

  it('never loses the dose to the stamp: all dose text still prints', () => {
    const plain = paginateLabel(longDoseLabel, '50x30')
      .flat()
      .map((l) => l.text)
      .join(' ');
    const stamped = paginateLabel({ ...longDoseLabel, stamp: STAMP }, '50x30')
      .flat()
      .map((l) => l.text)
      .join(' ');
    for (const word of longDoseLabel.instructions.split(/\s+/).filter(Boolean)) {
      expect(plain).toContain(word);
      expect(stamped).toContain(word);
    }
  });

  it('production documents carry no stamp at all (null, undefined or blank)', () => {
    const base = formatReceiptText(pilotReceipt);
    expect(base).not.toContain('TEST');
    expect(formatReceiptText({ ...pilotReceipt, stamp: null })).toBe(base);
    expect(formatReceiptText({ ...pilotReceipt, stamp: '  ' })).toBe(base);
    const label = formatLabelsHtml([longDoseLabel], '50x30');
    expect(label).not.toContain('test-stamp');
    expect(formatLabelsHtml([{ ...longDoseLabel, stamp: null }], '50x30')).toBe(label);
  });
});

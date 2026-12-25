import { describe, expect, it } from 'vitest';
import { batchOK, parseDate, parseSpeech, printedFields } from './fields.js';
import {
  confirmedCountFields,
  editableExpiry,
  expiryLabel,
  readExpiry,
} from '../stock/opening-model.js';

const row = (text: string, y = 0, confidence = 0.95, x = 0) => ({
  text,
  y,
  confidence,
  x,
  width: 100,
  height: 20,
});
describe('printed pack fields', () => {
  it('ignores manufacture dates and keeps leading zeros, case and separators', () => {
    expect(
      printedFields([row('MFG 03/22'), row('B.No. 00B-x7', 30), row('EXP 10/28', 60)]),
    ).toEqual({ batch: '00B-x7', expiry: '10/2028' });
  });
  it('joins close fragments only when they share a baseline', () => {
    expect(printedFields([row('EXP'), row('10/28', 3, 0.97, 115)])).toEqual({ expiry: '10/2028' });
    expect(printedFields([row('EXP'), row('10/28', 3, 0.97, 400)])).toEqual({});
    expect(printedFields([row('LOT'), row('P47', 30)])).toEqual({});
  });
  it('refuses duplicates and ambiguous or faint text', () => {
    expect(printedFields([row('LOT P47'), row('LOT P48', 40), row('EXP 04/06/29', 70)])).toEqual(
      {},
    );
    expect(printedFields([row('LOT A111', 0, 0.5), row('EXP 02/29', 50, 0.5)])).toEqual({});
    expect(printedFields([row('EXP 2028-04-06')])).toEqual({ expiry: '06/04/2028' });
    expect(printedFields([row('LOT P47 EXP 10/28')])).toEqual({});
  });
  it('never promotes an unlabelled date or a product code', () => {
    expect(printedFields([row('10/28'), row('2000000000046', 40), row('MFD 10/23', 70)])).toEqual(
      {},
    );
  });
});
describe('spoken suggestions', () => {
  it('distinguishes digits, letters and punctuation', () => {
    expect(parseSpeech('batch', 'oscar zero one dash india slash x ray')).toBe('O01-I/X');
    expect(parseSpeech('batch', 'papa four eight')).toBe('P48');
    expect(parseSpeech('batch', 'papa [unk] seven')).toBeNull();
    expect(parseSpeech('batch', 'papa thirty')).toBeNull();
    expect(batchOK('UNKNOWN')).toBe(false);
  });
  it('requires a clear month and complete year', () => {
    expect(parseSpeech('expiry', 'october twenty twenty eight')).toBe('10/2028');
    expect(parseSpeech('expiry', 'fourteen october two thousand and twenty eight')).toBe(
      '14/10/2028',
    );
    expect(parseSpeech('expiry', 'zero five june two zero two nine')).toBe('05/06/2029');
    for (const text of [
      'may',
      'may twenty',
      'may twenty eight',
      'march nineteen ninety',
      'thirty february twenty twenty eight',
      'zero may two zero two nine',
      '[unk] may two zero two nine',
    ])
      expect(parseSpeech('expiry', text)).toBeNull();
  });
});
describe('count line dates', () => {
  it('keeps printed precision during confirmation and checks real dates', () => {
    expect(parseDate('02/28')?.iso).toBe('2028-02-29');
    expect(parseDate('29/02/27')).toBeNull();
    expect(parseDate('31/04/28')).toBeNull();
    expect(parseDate('10/2028')?.display).toBe('October 2028');
    expect(parseDate('14/10/2028')?.display).toBe('14 October 2028');
  });
  it.each(['2028-10-14', '2028-10-05', '2028-10-31', '2028-02-29'])(
    'round trips %s through the existing count editor',
    (iso) => {
      expect(readExpiry(editableExpiry(iso), '2026-01-01').iso).toBe(iso);
      expect(readExpiry(expiryLabel(iso), '2026-01-01').iso).toBe(iso);
    },
  );
  it('replaces both suggestions and clears old source flags', () => {
    expect(confirmedCountFields({ batch: 'P47', expiry: '10/28' })).toEqual({
      batch: 'P47',
      expiry: '10/28',
      noExpiry: false,
      batchFromPack: false,
      expiryFromPack: false,
      batchFromPhoto: false,
      expiryFromPhoto: false,
      packGuessed: false,
    });
  });
});

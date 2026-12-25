import { describe, expect, it } from 'vitest';
import { asCountWords } from './voice-count-text.js';
import { readStockSpeech, resolveStockLine } from '../label-capture/stock-speech.js';

const units = [
  { level: 'box', name: 'Box', baseQty: 100 },
  { level: 'piece', name: 'Tablet', baseQty: 1 },
];
const item = (id: string, name: string, strength = '') => ({
  id,
  name,
  genericName: null,
  strength,
  form: 'tablet',
  units,
  barcodes: [],
});
const list = [
  item('a', 'Paracetamol 500mg Tabs'),
  item('b', 'Paracetamol 250mg Tabs'),
  item('c', 'Rosuvastatin', '10 mg'),
  item('d', 'Atorvastatin', '10 mg'),
];
const read = (heard: string) => readStockSpeech(asCountWords(heard), list, true);
const line = (heard: string, id: string) => resolveStockLine(read(heard), id);

describe('a stock line written freely by the larger model', () => {
  it.each([
    'Paracetamol 500 mg, 3 boxes and 10 loose tablets, batch P48, expiry December 2028.',
    'Paracetamol 500mg, three boxes and ten loose tablets. BatchP48. Expiry December 2028.',
    'Paracetamol five hundred milligrams, 3 boxes and 10 loose tablets, Batch P4 8, Expiree December 20 28',
    'Paracetamol 500 mg. 3 boxes and 10 loose tablets. Batch papa four eight. Expiry date: December twenty twenty eight.',
  ])('reads %s', (heard) => {
    expect(read(heard).near).toBeUndefined();
    expect(line(heard, 'a')).toMatchObject({
      batch: 'P48',
      iso: '2028-12-31',
      count: { total: 310 },
    });
  });
  it('keeps large counts, long codes and days', () => {
    expect(
      line('Paracetamol 500 mg, 1,262 tablets, batch X-Ray 7, 401, expiry 5th May 2029', 'a'),
    ).toMatchObject({ batch: 'X7401', iso: '2029-05-05', count: { total: 1262 } });
  });
  it('knows the other spellings of code words, also written onto "batch"', () => {
    expect(line('Paracetamol 500 mg, 3 boxes. Batch Alfa 32. Expiry March 2027.', 'a')?.batch).toBe(
      'A32',
    );
    expect(
      line('Paracetamol 500 mg, 3 boxes. Batchtango 172, expiry April 2030.', 'a')?.batch,
    ).toBe('T172');
  });
  it('lists near names of the strength that was heard, and marks them as a choice', () => {
    const got = read('Rosso Vastatin 10 mg, 15 boxes, batch Q4 6407, expiry October 2030.');
    expect(got.near).toBe('rosso vastatin');
    expect(got.candidates.map((p) => p.id)).toEqual(['c', 'd']);
    // Another strength of the very same name is never offered.
    expect(() => read('Paracetmol 100 mg, 15 boxes, batch Q46, expiry October 2030.')).toThrow();
    expect(() => read('Zinc 10 mg, 15 boxes, batch Q46, expiry October 2030.')).toThrow();
  });
  it.each([
    ['batch mic', 'Paracetamol 500 mg, 3 boxes, batch mic 7401, expiry March 2029', 'batch'],
    [
      'a year cut short',
      'Paracetamol 500 mg, 3 boxes, batch A7401, expiry March 20, 20.',
      'expiry',
    ],
  ] as const)('leaves the field empty for %s', (_, heard, field) => {
    expect(read(heard)[field]).toBe('');
    expect(line(heard, 'a')).toBeNull();
  });
  it('does not turn a number written as a word into letters', () => {
    expect(read('Paracetamol 500 mg, 3 boxes, batch tango 17 to, expiry April 2030').batch).toBe(
      '',
    );
  });
  it('takes a month and a year as the expiry when the word was not said', () => {
    for (const said of ['June 2027', 'June twenty twenty seven', '5th June 2027'])
      expect(line(`Paracetamol 500 mg, 3 boxes, batch K195, ${said}.`, 'a')).toMatchObject({
        batch: 'K195',
        iso: said.startsWith('5') ? '2027-06-05' : '2027-06-30',
      });
    // The 5 may belong to the batch: neither is guessed as a day.
    const unclear = read('Paracetamol 500 mg, 3 boxes, batch K19 5 June 2027');
    expect([unclear.batch, unclear.expiry]).toEqual(['K195', '06/2027']);
  });
  it('keeps the rest of the line when the batch or expiry was not said', () => {
    const none = { count: { total: 300 } };
    const noDate = read('Paracetamol 500 mg, 3 boxes, batch P48.');
    expect([noDate.batch, noDate.expiry]).toEqual(['P48', '']);
    expect(resolveStockLine(noDate, 'a')).toBeNull();
    expect(resolveStockLine({ ...noDate, expiry: '12/2028' }, 'a')).toMatchObject(none);
    const noBatch = read('Paracetamol 500 mg, 3 boxes, expiry December 2028.');
    expect([noBatch.batch, noBatch.expiry]).toEqual(['', '12/2028']);
    const neither = read('Paracetamol 500 mg, 3 boxes');
    expect([neither.quantity, neither.batch, neither.expiry]).toEqual(['three boxes', '', '']);
    const swapped = read('Paracetamol 500 mg, 3 boxes, expiry December 2028, batch P48.');
    expect([swapped.batch, swapped.expiry]).toEqual(['P48', '12/2028']);
  });
  it('asks again when a part is said twice', () => {
    expect(() =>
      read('Paracetamol 500 mg, 3 boxes, batch P48, batch P49, expiry May 2029'),
    ).toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import { barcodeFromScan, guessedSentence, packFieldsFromScan } from './scan-code.js';

describe('barcodeFromScan', () => {
  it('keeps a plain barcode as it is', () => {
    expect(barcodeFromScan('6161100123456')).toBe('6161100123456');
    expect(barcodeFromScan('  6161100123456 ')).toBe('6161100123456');
  });

  it('reduces a GS1 string to the product barcode, not the batch/expiry text', () => {
    const code = barcodeFromScan('(01)06161100123456(17)281231(10)LOT7');
    expect(code).toBe('6161100123456');
    expect(code).not.toContain('LOT7');
  });

  it('leaves a typed name alone', () => {
    expect(barcodeFromScan('amox')).toBe('amox');
    expect(barcodeFromScan('3*amox')).toBe('3*amox');
    expect(barcodeFromScan('')).toBe('');
  });
});

const GS = '\u001d';

describe('packFieldsFromScan', () => {
  it('reads batch and expiry from a camera string with the ]d2 prefix and FNC1', () => {
    const f = packFieldsFromScan(`]d201061611001234561728063010B24017${GS}21SN0099887`);
    expect(f).toEqual({
      batchNo: 'B24017',
      expiryIso: '2028-06-30',
      expiryMmYyyy: '06/2028',
      expiryField: '06/2028',
      hadSerial: true,
      guessed: false,
    });
  });

  it('never takes the serial for the batch, in either order', () => {
    const a = packFieldsFromScan(`0106161100123456172806302155512${GS}10LOT9`);
    expect(a?.batchNo).toBe('LOT9');
    const onlySerial = packFieldsFromScan('01061611001234561728063021SERIAL1');
    expect(onlySerial?.batchNo).toBeNull();
    expect(onlySerial?.expiryMmYyyy).toBe('06/2028');
  });

  it('reads a USB-wedge string with no prefix, and the printed (AI) form', () => {
    expect(packFieldsFromScan(`010616110012345617270200${'10'}AB-12${GS}`)?.expiryIso).toBe(
      '2027-02-28',
    );
    expect(packFieldsFromScan('(01)06161100123456(17)281200(10)ZX9')).toMatchObject({
      batchNo: 'ZX9',
      expiryMmYyyy: '12/2028',
    });
  });

  it('resolves day 00 to the last day of the month, leap years included', () => {
    expect(packFieldsFromScan('(01)06161100123456(17)280200(10)L')?.expiryIso).toBe('2028-02-29');
  });

  it('is null for a plain barcode, a typed name, and an impossible date', () => {
    expect(packFieldsFromScan('6161100123456')).toBeNull();
    expect(packFieldsFromScan('amox')).toBeNull();
    expect(packFieldsFromScan('')).toBeNull();
    expect(packFieldsFromScan('(01)06161100123456(17)281399(10)L')).toBeNull();
  });

  it('does not trust a batch longer than GS1 allows (a lost separator ate the serial)', () => {
    const f = packFieldsFromScan('0106161100123456172806301012345678901234567890123');
    expect(f?.batchNo).toBeNull();
    expect(f?.expiryMmYyyy).toBe('06/2028');
  });

  it('barcodeFromScan survives an impossible date', () => {
    expect(barcodeFromScan('(01)06161100123456(17)281399(10)L')).toBe(
      '(01)06161100123456(17)281399(10)L',
    );
  });
});

describe('packFieldsFromScan: lost separators and exact expiry days', () => {
  it('a separator-less 10...21 string gives no batch (the serial may be glued on), keeps the expiry', () => {
    const f = packFieldsFromScan('0106161100123456172806151 0B2401721SN0099887'.replace(' ', ''));
    expect(f?.batchNo).toBeNull();
    expect(f?.expiryIso).toBe('2028-06-15');
  });

  it('a batch last in the string with no 21 inside is kept', () => {
    expect(packFieldsFromScan('01061611001234561728061510B24017')?.batchNo).toBe('B24017');
  });

  it('the expiry field keeps the exact day unless the date is a month end', () => {
    expect(packFieldsFromScan('(01)06161100123456(17)280615(10)L')?.expiryField).toBe('15/06/2028');
    expect(packFieldsFromScan('(01)06161100123456(17)280630(10)L')?.expiryField).toBe('06/2028');
    expect(packFieldsFromScan('(01)06161100123456(17)280600(10)L')?.expiryField).toBe('06/2028');
  });

  it('AI(10) before AI(17) with the separator lost: the expiry is split off and marked as a guess', () => {
    // Review R5-S6: this used to give neither batch nor expiry. Now both are read, marked "check it".
    expect(packFieldsFromScan('010616110012345610B2401717280615')).toMatchObject({
      batchNo: 'B24017',
      expiryIso: '2028-06-15',
      guessed: true,
    });
    // With the separator present the same order is read correctly, and it is not a guess.
    expect(packFieldsFromScan('010616110012345610B24017\u001d17280615')).toMatchObject({
      batchNo: 'B24017',
      expiryIso: '2028-06-15',
      guessed: false,
    });
  });
});

describe('guessedSentence (R5-S6 follow-up on Receive and Sell)', () => {
  it('names the field that was split by a guess and asks for a check against the pack', () => {
    expect(guessedSentence('batch')).toBe(
      'The scanner sent this code without its separators, so the batch number was worked out by a guess: check it against the pack.',
    );
    expect(guessedSentence('expiry')).toContain('the expiry date was worked out by a guess');
  });
});

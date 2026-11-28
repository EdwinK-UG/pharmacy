import { describe, expect, it } from 'vitest';
import { parseScanInput } from './gs1.js';

const GS = '\u001d';

function gs1(raw: string) {
  const parsed = parseScanInput(raw);
  if (parsed.kind !== 'gs1') throw new Error(`expected gs1, got ${parsed.kind}`);
  return parsed;
}

describe('GS1 raw parser: fixed-length AIs are skipped, not treated as a stop', () => {
  it('reads expiry and batch when AI(11) production date precedes AI(17)/AI(10)', () => {
    const p = gs1(`0106161100123456` + `11260101` + `17280200` + `10LOT-A1${GS}21SER9`);
    expect(p.gtin14).toBe('06161100123456');
    expect(p.expiryDateIso).toBe('2028-02-29'); // day 00 = last day of month
    expect(p.batchNo).toBe('LOT-A1');
    expect(p.serialNo).toBe('SER9');
  });

  it('skips AI 11/12/13/15/16, AI 20 and 31xx-36xx before the fields we use', () => {
    const p = gs1(
      `0106161100123456` +
        `11260101` + // production
        `12260202` + // due
        `13260303` + // packaging
        `15270400` + // best-before
        `16270500` + // sell-by
        `2007` + // variant
        `3103001500` + // net weight
        `17290600` +
        `10B77`,
    );
    expect(p.expiryDateIso).toBe('2029-06-30');
    expect(p.batchNo).toBe('B77');
    expect(p.gtin14).toBe('06161100123456');
  });

  it('handles AI(11) leading the code', () => {
    const p = gs1(`11260101` + `17271231` + `10BATCH9${GS}3012${GS}240ITEM-1`);
    expect(p.expiryDateIso).toBe('2027-12-31');
    expect(p.batchNo).toBe('BATCH9');
  });

  it('skips a variable-length AI terminated by FNC1 that precedes the batch', () => {
    const p = gs1(`0106161100123456240ITEM-1${GS}1727010110BX1`);
    expect(p.expiryDateIso).toBe('2027-01-01');
    expect(p.batchNo).toBe('BX1');
  });

  it('keeps FNC1-terminated batch followed by fixed AI(17)', () => {
    const p = gs1(`010616110012345610AMX2802${GS}17280200`);
    expect(p.batchNo).toBe('AMX2802');
    expect(p.expiryDateIso).toBe('2028-02-29');
  });

  it('stops safely on an unknown AI instead of corrupting fields', () => {
    const p = gs1(`01061611001234561728020099ZZZ`);
    expect(p.expiryDateIso).toBe('2028-02-29');
    expect(p.batchNo).toBeNull();
  });

  it('stops on malformed fixed-length data', () => {
    const p = gs1(`0106161100123456` + `11ABCDEF` + `1728020010X`);
    expect(p.gtin14).toBe('06161100123456');
    expect(p.expiryDateIso).toBeNull();
  });

  it('does not treat a plain 13-digit EAN or a short numeric code as GS1', () => {
    expect(parseScanInput('6161100123456').kind).toBe('barcode');
    expect(parseScanInput('11260101').kind).toBe('barcode');
  });

  it('parses parenthesized strings with AI(11) in front of AI(17)/AI(10)', () => {
    const p = gs1('(01)06161100123456(11)260101(17)280200(10)LOT7');
    expect(p.expiryDateIso).toBe('2028-02-29');
    expect(p.batchNo).toBe('LOT7');
  });
});

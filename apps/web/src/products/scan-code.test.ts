import { describe, expect, it } from 'vitest';
import { barcodeFromScan } from './scan-code.js';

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

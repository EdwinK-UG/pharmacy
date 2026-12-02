import { DEMO_STAMP, TEST_STAMP } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import { buildReceiptDocument } from './print/documents.js';
import { stampForMode, testStamp } from './test-build.js';

describe('test build helpers (ADR-016)', () => {
  it('stamp only in test mode', () => {
    expect(stampForMode(true)).toBe(TEST_STAMP);
    expect(stampForMode(false)).toBeNull();
  });

  it('this (production-mode) unit-test build is not a test build and prints no stamp', () => {
    expect(__DAWA_TEST_MODE__).toBe(false);
    expect(__DAWA_BUILD_ENV__).toBe('production');
    expect(__DAWA_BUILD_LABEL__).toBeNull();
    expect(testStamp()).toBeNull();
    const doc = buildReceiptDocument({
      tenant: {
        legalName: 'X LTD',
        tradingName: 'X',
        premisesLicenceNo: 'N/1',
        address: 'Kampala',
        tin: null,
      },
      receiptNumber: 'R1',
      issuedAtIso: '2026-12-01T08:00:00.000Z',
      cashierName: 'C',
      customerLabel: '',
      settings: { dispenserInitials: '', labelSize: 'off' } as never,
      lines: [],
      subtotalUgx: 0,
      discountUgx: 0,
      roundingUgx: 0,
      totalUgx: 0,
      payments: [],
      changeUgx: 0,
    });
    expect(doc.stamp).toBeNull();
  });
});

describe('demo stamp (S2)', () => {
  it('a demo build stamps "DEMO, NOT A REAL RECEIPT"; production none; other test builds TEST', () => {
    expect(DEMO_STAMP).toBe('DEMO, NOT A REAL RECEIPT');
    expect(stampForMode(true, true)).toBe(DEMO_STAMP);
    expect(stampForMode(true)).toBe('TEST — NOT FOR SALE');
    expect(stampForMode(false)).toBeNull();
    expect(stampForMode(false, true)).toBeNull();
  });
});

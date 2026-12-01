import { formatReceiptText, labelDocumentsFromReceipt } from '@dawa/print';
import type { TenantIdentity } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import {
  buildReceiptDocument,
  doseInstructionsFor,
  doseUnitWord,
  patientNameFrom,
  receiptOptionsFor,
  type PrintableCartLine,
} from './documents.js';
import {
  DEFAULT_PRINT_SETTINGS,
  sanitizePrintSettings,
  type PrintSettings,
} from './print-settings.js';

const PILOT: TenantIdentity = {
  legalName: 'TITANIUM FAMILY MEDICARE LIMITED',
  tradingName: 'Titanium Family Medicare',
  premisesLicenceNo: 'NDA/PRE/WHP/0020',
  address: 'Masanafu, Sentema Road, Kampala',
  tin: null,
};

const line = (over: Partial<PrintableCartLine> = {}): PrintableCartLine => ({
  brandName: 'Amoxil',
  strengthLabel: '500mg',
  genericName: 'Amoxicillin',
  dosageForm: 'capsule',
  unitName: 'capsule',
  qty: 15,
  unitPriceUgx: 400,
  discountUgx: 0,
  dosageShorthand: '1x3x5',
  labelInstructions: null,
  ...over,
});

const build = (
  over: Partial<{
    tenant: TenantIdentity;
    settings: PrintSettings;
    lines: PrintableCartLine[];
    customerLabel: string;
  }> = {},
) =>
  buildReceiptDocument({
    tenant: over.tenant ?? PILOT,
    receiptNumber: 'RCP-T1-000001',
    issuedAtIso: '2026-11-28T09:15:00.000Z',
    cashierName: 'Counter Cashier',
    customerLabel: over.customerLabel ?? '',
    settings: over.settings ?? DEFAULT_PRINT_SETTINGS,
    lines: over.lines ?? [line()],
    subtotalUgx: 6000,
    discountUgx: 0,
    roundingUgx: 0,
    totalUgx: 6000,
    payments: [{ method: 'cash', amountUgx: 6000 }],
    changeUgx: 0,
  });

describe('dose instructions come from the 1x3x5 shorthand', () => {
  it('generates the text from the shorthand and the dosage form', () => {
    expect(doseInstructionsFor(line())).toBe('Take 1 capsule 3 times a day for 5 days');
    expect(doseInstructionsFor(line({ dosageShorthand: '2x2x7' }))).toBe(
      'Take 2 capsules twice a day for 7 days',
    );
    expect(doseInstructionsFor(line({ dosageForm: 'syrup', dosageShorthand: '5x3x5' }))).toBe(
      'Take 5 ml 3 times a day for 5 days',
    );
    expect(doseUnitWord('suspension')).toBe('ml');
  });

  it('prefers what the pharmacist typed over stale stored text', () => {
    expect(
      doseInstructionsFor(line({ dosageShorthand: '1x2x5', labelInstructions: 'Take 9 tablets' })),
    ).toBe('Take 1 capsule twice a day for 5 days');
  });

  it('falls back to stored text without a valid shorthand, and to nothing (no label)', () => {
    expect(doseInstructionsFor(line({ dosageShorthand: '', labelInstructions: 'As stored' }))).toBe(
      'As stored',
    );
    expect(
      doseInstructionsFor(line({ dosageShorthand: 'abc', labelInstructions: null })),
    ).toBeNull();
    expect(
      labelDocumentsFromReceipt(build({ lines: [line({ dosageShorthand: '' })] })),
    ).toHaveLength(0);
  });
});

describe('identity comes only from the tenant source', () => {
  it('prints name and address, and no TIN for the pilot', () => {
    const text = formatReceiptText(build(), { dose: 'tearOff' });
    expect(text).toContain('TITANIUM FAMILY MEDICARE');
    expect(text).toContain('Masanafu, Sentema Road, Kampala');
    expect(text).not.toContain('TIN');
  });

  it('prints the TIN when the licence has one', () => {
    const text = formatReceiptText(build({ tenant: { ...PILOT, tin: '1000123456' } }), {
      dose: 'tearOff',
    });
    expect(text.match(/TIN: 1000123456/g)).toHaveLength(2); // receipt header and the slip
  });
});

describe('what goes on a pack', () => {
  it('always adds "keep out of reach", then the dispenser\'s choices', () => {
    const doc = build({ lines: [line({ labelWarnings: ['complete_course'] })] });
    const text = formatReceiptText(doc, { dose: 'tearOff' });
    expect(text).toContain('! Keep out of reach of children');
    expect(text).toContain('! Complete the course');
    expect(text).not.toContain('Shake well');
  });

  it('prints a patient name but never a bare phone number', () => {
    expect(patientNameFrom('Nakato Sarah')).toBe('Nakato Sarah');
    expect(patientNameFrom('0772 123456')).toBeNull();
    expect(patientNameFrom('+256772123456')).toBeNull();
    expect(patientNameFrom('  ')).toBeNull();
  });

  it('strips phone-like digit runs typed after a name (M09 carry-over)', () => {
    expect(patientNameFrom('Mary 0772123456')).toBe('Mary');
    expect(patientNameFrom('Mary 0772 123 456')).toBe('Mary');
    expect(patientNameFrom('Mary (0701-234567)')).toBe('Mary');
    expect(patientNameFrom('0772123456 Mary')).toBe('Mary');
    expect(patientNameFrom('Mary, +256 772 123 456')).toBe('Mary');
    expect(patientNameFrom('Mary Nakato / 0772.123.456')).toBe('Mary Nakato');
    // a name that has short numbers in it keeps them: only phone-length runs go
    expect(patientNameFrom('Baby of Jane 2')).toBe('Baby of Jane 2');
    expect(patientNameFrom('Ward 4 bed 12')).toBe('Ward 4 bed 12');
    // nothing left but digits and punctuation: nothing prints
    expect(patientNameFrom('(0772) 123-456')).toBeNull();
    expect(patientNameFrom('tel')).toBe('tel');
    expect(
      formatReceiptText(build({ customerLabel: '0772123456' }), { dose: 'tearOff' }),
    ).not.toContain('0772123456');
  });

  it('prints the configured initials, or a write-in line', () => {
    const withInitials = build({
      settings: { ...DEFAULT_PRINT_SETTINGS, dispenserInitials: 'EK' },
    });
    expect(formatReceiptText(withInitials, { dose: 'tearOff' })).toContain('Dispensed by: EK');
    expect(formatReceiptText(build(), { dose: 'tearOff' })).toContain('Dispensed by: ____');
  });
});

describe('print setup', () => {
  it('tears off on the receipt without a label printer, and keeps a backup list with one', () => {
    expect(receiptOptionsFor({ ...DEFAULT_PRINT_SETTINGS, labelSize: 'off' })).toEqual({
      dose: 'tearOff',
    });
    expect(receiptOptionsFor({ ...DEFAULT_PRINT_SETTINGS, labelSize: '50x30' })).toEqual({
      dose: 'list',
    });
  });

  it('sanitises stored settings', () => {
    expect(sanitizePrintSettings(null)).toEqual(DEFAULT_PRINT_SETTINGS);
    expect(sanitizePrintSettings({ labelSize: '99x99', dispenserInitials: 5 })).toEqual(
      DEFAULT_PRINT_SETTINGS,
    );
    expect(
      sanitizePrintSettings({ labelSize: '60x40', dispenserInitials: ' E.K<script> ' }),
    ).toEqual({ ...DEFAULT_PRINT_SETTINGS, labelSize: '60x40', dispenserInitials: 'E.Kscr' });
  });

  it('keeps a printer name for direct printing, cleaned, and defaults to the print dialog', () => {
    expect(DEFAULT_PRINT_SETTINGS.receiptPrinter).toBe('');
    expect(DEFAULT_PRINT_SETTINGS.labelPrinter).toBe('');
    expect(DEFAULT_PRINT_SETTINGS.labelLanguage).toBe('tspl');
    const s = sanitizePrintSettings({
      receiptPrinter: '  EPSON TM-T20\u0000\n ',
      labelPrinter: 'Xprinter XP-365B',
      labelLanguage: 'escpos',
    });
    expect(s.receiptPrinter).toBe('EPSON TM-T20');
    expect(s.labelPrinter).toBe('Xprinter XP-365B');
    expect(s.labelLanguage).toBe('escpos');
    expect(sanitizePrintSettings({ labelLanguage: 'zpl' }).labelLanguage).toBe('tspl');
    expect(sanitizePrintSettings({ receiptPrinter: 'x'.repeat(400) }).receiptPrinter).toHaveLength(
      256,
    );
    expect(sanitizePrintSettings({ receiptPrinter: 5 }).receiptPrinter).toBe('');
  });
});

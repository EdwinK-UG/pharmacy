import { describe, expect, it } from 'vitest';
import { CODE_PAGES, describeEscPos, EscPosBuilder } from './escpos.js';
import { LABEL_SIZES } from './label.js';
import {
  GENERIC_LABEL,
  GENERIC_RECEIPT_58,
  GENERIC_RECEIPT_80,
  LABEL_PRESETS,
  labelPresetById,
  RECEIPT_PRESETS,
  receiptPresetById,
  UNSUPPORTED_LABEL_LANGUAGES,
} from './printer-presets.js';
import { clampCols, COLS_80MM, formatEscPosReceipt, formatReceiptText } from './receipt.js';
import { pilotReceipt } from './test-fixtures.js';
import { dotsPerMm, formatTsplLabels, formatTsplTestLabel } from './tspl.js';
import { labelDocumentsFromReceipt, type LabelDocument } from './index.js';

describe('printer presets', () => {
  it('lists the models the pilot market uses, each with a unique id', () => {
    const ids = [...RECEIPT_PRESETS, ...LABEL_PRESETS].map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of [
      'portable-58',
      'xprinter-xp-58',
      'xprinter-xp-80',
      'xprinter-xp-q80',
      'epson-tm-t20',
      'epson-tm-t82',
      'rongta-rp80',
      'rongta-rp58',
      'gprinter-gp-58',
      'gprinter-gp-80',
      'hprt-tp805',
      'generic-58',
      'generic-80',
    ]) {
      expect(receiptPresetById(id), id).toBeDefined();
    }
    for (const id of ['xprinter-xp-365b', 'xprinter-xp-420b', 'tsc-te200', 'gprinter-gp-1324d']) {
      expect(labelPresetById(id), id).toBeDefined();
    }
    expect(UNSUPPORTED_LABEL_LANGUAGES.map((l) => l.id)).toContain('zebra-zpl');
  });

  it('every preset value is one the engine supports', () => {
    for (const p of RECEIPT_PRESETS) {
      expect(p.cols, p.id).toBe(clampCols(p.cols));
      expect(p.paperMm === 58 ? p.cols <= 36 : p.cols >= 40, p.id).toBe(true);
      expect(CODE_PAGES, p.id).toContain(p.codePage);
      expect(['partial', 'full', 'none'], p.id).toContain(p.cut);
      expect(['off', 'pin2', 'pin5'], p.id).toContain(p.drawer);
    }
    for (const p of LABEL_PRESETS) {
      expect(LABEL_SIZES, p.id).toContain(p.size);
      expect([203, 300], p.id).toContain(p.dpi);
      expect(['tspl', 'escpos'], p.id).toContain(p.language);
    }
  });

  it('the generic 80 mm preset equals what the app printed before presets existed', () => {
    expect(GENERIC_RECEIPT_80.cols).toBe(COLS_80MM);
    expect(GENERIC_RECEIPT_80.cut).toBe('partial');
    expect(GENERIC_RECEIPT_80.codePage).toBe('cp437');
    expect(GENERIC_RECEIPT_80.drawer).toBe('off');
    expect(GENERIC_LABEL.dpi).toBe(203);
  });
});

describe('receipt options from a preset', () => {
  it('no options = the same bytes as before (partial cut, cp437, no drawer)', () => {
    const plain = describeEscPos(formatEscPosReceipt(pilotReceipt, { dose: 'tearOff' }));
    const generic = describeEscPos(
      formatEscPosReceipt(pilotReceipt, {
        dose: 'tearOff',
        cols: GENERIC_RECEIPT_80.cols,
        codePage: GENERIC_RECEIPT_80.codePage,
        cut: GENERIC_RECEIPT_80.cut,
        drawer: GENERIC_RECEIPT_80.drawer,
      }),
    );
    expect(generic).toBe(plain);
    expect(plain).toContain('<CP437>');
    expect(plain.trimEnd().endsWith('<CUT>')).toBe(true);
  });

  it('a 58 mm printer: 32 columns, no cutter (no cut bytes at all)', () => {
    const text = formatReceiptText(pilotReceipt, { dose: 'none', cols: GENERIC_RECEIPT_58.cols });
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(32);
    const bytes = describeEscPos(
      formatEscPosReceipt(pilotReceipt, { dose: 'none', cols: 32, cut: 'none' }),
    );
    expect(bytes).not.toContain('<CUT');
  });

  it('a full 80 mm printer uses 48 columns and a full cut when asked', () => {
    const text = formatReceiptText(pilotReceipt, { dose: 'none', cols: 48 });
    expect(Math.max(...text.split('\n').map((l) => l.length))).toBeLessThanOrEqual(48);
    expect(Math.max(...text.split('\n').map((l) => l.length))).toBeGreaterThan(42);
    expect(
      describeEscPos(formatEscPosReceipt(pilotReceipt, { dose: 'none', cols: 48, cut: 'full' })),
    ).toContain('<CUT-FULL>');
  });

  it('the code page is sent once at the start', () => {
    for (const [cp, tag] of [
      ['cp850', '<CP850>'],
      ['cp858', '<CP858>'],
      ['cp1252', '<CP1252>'],
    ] as const) {
      const out = describeEscPos(formatEscPosReceipt(pilotReceipt, { dose: 'none', codePage: cp }));
      expect(out.startsWith(`<INIT>${tag}`), cp).toBe(true);
    }
  });

  it('the cash drawer opens only for a sale that includes cash', () => {
    const cash = {
      ...pilotReceipt,
      payments: [{ method: 'cash', amountUgx: pilotReceipt.totalUgx }],
    };
    const momo = {
      ...pilotReceipt,
      payments: [{ method: 'mobile_money', amountUgx: pilotReceipt.totalUgx }],
    };
    expect(describeEscPos(formatEscPosReceipt(cash, { dose: 'none', drawer: 'pin2' }))).toContain(
      '<DRAWER-2>',
    );
    expect(describeEscPos(formatEscPosReceipt(cash, { dose: 'none', drawer: 'pin5' }))).toContain(
      '<DRAWER-5>',
    );
    expect(
      describeEscPos(formatEscPosReceipt(momo, { dose: 'none', drawer: 'pin2' })),
    ).not.toContain('<DRAWER');
    expect(describeEscPos(formatEscPosReceipt(cash, { dose: 'none' }))).not.toContain('<DRAWER');
    // a cash payment of nothing does not open it
    const zero = { ...pilotReceipt, payments: [{ method: 'cash', amountUgx: 0 }] };
    expect(
      describeEscPos(formatEscPosReceipt(zero, { dose: 'none', drawer: 'pin2' })),
    ).not.toContain('<DRAWER');
  });

  it('a footer prints above "Thank you" and an empty one prints nothing', () => {
    const withFooter = formatReceiptText(pilotReceipt, {
      dose: 'none',
      footer: 'Open Mon-Sat 8am-8pm',
    });
    expect(withFooter).toContain('Open Mon-Sat 8am-8pm');
    expect(formatReceiptText(pilotReceipt, { dose: 'none', footer: '   ' })).toBe(
      formatReceiptText(pilotReceipt, { dose: 'none' }),
    );
  });

  it('columns are kept between 24 and 64', () => {
    expect(clampCols(undefined)).toBe(42);
    expect(clampCols(10)).toBe(24);
    expect(clampCols(200)).toBe(64);
    expect(clampCols(Number.NaN)).toBe(42);
  });
});

describe('a 58 mm (32 column) receipt never loses text', () => {
  const doc = {
    ...pilotReceipt,
    receiptNumber: 'RCP-XXXX-000123',
    lines: [
      {
        ...(pilotReceipt.lines[0] as (typeof pilotReceipt.lines)[number]),
        name: 'Septrin forte',
        qty: 3,
        unitLabel: 'vial',
        unitPriceUgx: 145_000,
        lineTotalUgx: 435_000,
      },
    ],
    payments: [{ method: 'momo_mtn', amountUgx: 435_000, ref: 'TX12345678901' }],
  };

  it('prints the whole receipt number, unit price and payment reference', () => {
    const text = formatReceiptText(doc, { dose: 'none', cols: 32 });
    for (const line of text.split('\n')) expect(line.length).toBeLessThanOrEqual(32);
    expect(text).toContain('RCP-XXXX-000123');
    expect(text).toContain('UGX 145,000');
    expect(text).toContain('UGX 435,000');
    expect(text).toContain('TX12345678901');
    // the amount is right-aligned on its own line
    expect(text.split('\n').some((l) => /^ +UGX 435,000$/.test(l))).toBe(true);
  });

  it('42 columns still print on one line each, exactly as before', () => {
    const text = formatReceiptText(doc, { dose: 'none' });
    expect(text).toMatch(/Receipt: RCP-XXXX-000123 +\d\d\/\d\d\/\d{4} \d\d:\d\d/);
    expect(text).toMatch(/3 vial x UGX 145,000 +UGX 435,000/);
  });
});

describe('the receipt footer is never cut short', () => {
  it('a 120-character footer prints in full at 32 columns', () => {
    const footer =
      'Open Monday to Saturday from 8 am to 8 pm, Sunday 10 am to 4 pm. Call 0700 123 456 for delivery in town.';
    for (const cols of [32, 42, 48]) {
      const text = formatReceiptText(pilotReceipt, { dose: 'none', cols, footer });
      expect(text.replace(/\s+/g, ' ')).toContain('delivery in town.');
      expect(text.replace(/\s+/g, ' ')).toContain('0700 123 456');
    }
  });
});

describe('label resolution', () => {
  const doc = labelDocumentsFromReceipt(pilotReceipt)[0] as LabelDocument;
  const text = (b: Uint8Array) => new TextDecoder().decode(b);

  it('203 dpi is unchanged; 300 dpi keeps the millimetres', () => {
    expect(dotsPerMm(undefined)).toBe(8);
    expect(dotsPerMm(203)).toBe(8);
    expect(dotsPerMm(300)).toBe(12);
    expect(text(formatTsplLabels([doc], '50x30', { dpi: 203 }))).toBe(
      text(formatTsplLabels([doc], '50x30')),
    );
    const t300 = text(formatTsplTestLabel('50x30', { dpi: 300 }));
    expect(t300).toContain('BOX 2,2,597,357,2'); // 50 mm x 12 = 600, 30 mm x 12 = 360 dots
    expect(text(formatTsplTestLabel('50x30'))).toContain('BOX 2,2,397,237,2');
  });
});

describe('EscPosBuilder', () => {
  it('cut none and drawer off add nothing', () => {
    const a = new EscPosBuilder().init().cut('none').drawer('off').build();
    expect(describeEscPos(a)).toBe('<INIT><CP437>');
  });
});

import { describe, expect, it } from 'vitest';
import {
  applyLabelPreset,
  applyPaperWidth,
  applyReceiptPreset,
  DEFAULT_PRINT_SETTINGS,
  paperWidth,
  sanitizePrintSettings,
} from './print-settings.js';
import { receiptOptionsFor } from './documents.js';
import { testLabelBytes, testReceiptBytes } from './test-prints.js';
import { describeEscPos } from '@dawa/print';

describe('printer model presets in the print settings', () => {
  it('the defaults are the old fixed behaviour (80 mm, 42 columns, cut, no drawer, 203 dpi)', () => {
    expect(DEFAULT_PRINT_SETTINGS).toMatchObject({
      receiptModel: '',
      labelModel: '',
      receiptCols: 42,
      receiptCodePage: 'cp437',
      receiptCut: 'partial',
      cashDrawer: 'off',
      labelDpi: 203,
      receiptFooter: '',
    });
    // and a stored value from before presets existed still loads
    const old = sanitizePrintSettings({ labelSize: '50x30', dispenserInitials: 'EK' });
    expect(old).toMatchObject({ labelSize: '50x30', receiptCols: 42, receiptCut: 'partial' });
  });

  it('picking a receipt model fills the receipt fields and keeps everything else', () => {
    const start = sanitizePrintSettings({ receiptPrinter: 'POS-80', dispenserInitials: 'EK' });
    const s58 = applyReceiptPreset(start, 'xprinter-xp-58');
    expect(s58).toMatchObject({
      receiptModel: 'xprinter-xp-58',
      receiptCols: 32,
      receiptCut: 'none',
      cashDrawer: 'off',
      receiptPrinter: 'POS-80',
      dispenserInitials: 'EK',
    });
    const t20 = applyReceiptPreset(s58, 'epson-tm-t20');
    expect(t20).toMatchObject({ receiptCols: 48, receiptCut: 'partial', cashDrawer: 'pin2' });
    // every value stays editable, and the model id survives the edit
    const edited = sanitizePrintSettings({ ...t20, receiptCols: 44 });
    expect(edited.receiptCols).toBe(44);
    expect(edited.receiptModel).toBe('epson-tm-t20');
    // an unknown id clears the model, nothing else
    expect(applyReceiptPreset(t20, 'nope').receiptModel).toBe('');
    expect(applyReceiptPreset(t20, 'nope').receiptCols).toBe(48);
  });

  it('the paper width can change without the rest of the printer', () => {
    const epson = {
      ...applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'epson-tm-t20'),
      receiptPrinter: 'network:192.168.1.50',
    };
    expect(paperWidth(epson)).toBe(80);
    const narrow = applyPaperWidth(epson, 58);
    expect(paperWidth(narrow)).toBe(58);
    expect(narrow).toEqual({ ...epson, receiptCols: 32 });
    expect(applyPaperWidth(narrow, 80)).toEqual(epson);
    // choosing what it already is keeps a figure someone typed
    expect(applyPaperWidth({ ...epson, receiptCols: 44 }, 80).receiptCols).toBe(44);
  });

  it('a 58 mm printer cannot take the wide roll, so it becomes another printer', () => {
    const small = applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'portable-58');
    expect(small).toMatchObject({ receiptCols: 32, receiptCut: 'none', cashDrawer: 'off' });
    const wide = applyPaperWidth({ ...small, cashDrawer: 'pin2' }, 80);
    expect(wide).toMatchObject({
      receiptModel: 'generic-80',
      receiptCols: 42,
      receiptCut: 'partial',
      cashDrawer: 'pin2',
    });
    expect(applyPaperWidth(wide, 58)).toMatchObject({
      receiptModel: 'generic-58',
      receiptCols: 32,
      receiptCut: 'none',
      cashDrawer: 'pin2',
    });
    // no model chosen yet
    expect(applyPaperWidth(DEFAULT_PRINT_SETTINGS, 58).receiptModel).toBe('generic-58');
  });

  it('picking a label model fills language, resolution and size', () => {
    const s = applyLabelPreset(DEFAULT_PRINT_SETTINGS, 'tsc-te200');
    expect(s).toMatchObject({
      labelModel: 'tsc-te200',
      labelLanguage: 'tspl',
      labelDpi: 203,
      labelSize: '50x30',
    });
  });

  it('nonsense in a stored value falls back to safe values', () => {
    const s = sanitizePrintSettings({
      receiptModel: 'x',
      receiptCols: 9999,
      receiptCodePage: 'klingon',
      receiptCut: 'sideways',
      cashDrawer: 'pin9',
      labelDpi: 600,
      receiptFooter: `  Open\n\tMon ${'x'.repeat(300)} `,
    });
    expect(s).toMatchObject({
      receiptModel: '',
      receiptCols: 64,
      receiptCodePage: 'cp437',
      receiptCut: 'partial',
      cashDrawer: 'off',
      labelDpi: 203,
    });
    expect(s.receiptFooter.startsWith('Open Mon x')).toBe(true);
    expect(s.receiptFooter.length).toBe(120);
  });

  it('receipt options carry a setting only when it differs from the old behaviour', () => {
    expect(receiptOptionsFor(DEFAULT_PRINT_SETTINGS)).toEqual({ dose: 'tearOff' });
    const s = applyReceiptPreset(
      { ...DEFAULT_PRINT_SETTINGS, receiptFooter: 'Thanks for coming' },
      'xprinter-xp-58',
    );
    expect(receiptOptionsFor(s)).toEqual({
      dose: 'tearOff',
      cols: 32,
      cut: 'none',
      footer: 'Thanks for coming',
    });
  });

  it('the test receipt follows the model: width, cut and drawer', () => {
    const plain = describeEscPos(testReceiptBytes());
    expect(plain.trimEnd().endsWith('<CUT>')).toBe(true);
    const s = applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'epson-tm-t82');
    const text = describeEscPos(testReceiptBytes(s));
    expect(text).toContain('<DRAWER-2>');
    const s58 = applyReceiptPreset(DEFAULT_PRINT_SETTINGS, 'rongta-rp58');
    const t58 = describeEscPos(testReceiptBytes(s58));
    expect(t58).not.toContain('<CUT');
    for (const line of t58.split('\n')) expect(line.length).toBeLessThanOrEqual(32 + 16);
  });

  it('the test label follows the resolution', () => {
    const text = (b: Uint8Array) => new TextDecoder().decode(b);
    const s = {
      ...applyLabelPreset(DEFAULT_PRINT_SETTINGS, 'generic-tspl'),
      labelDpi: 300 as const,
    };
    expect(text(testLabelBytes({ ...s, labelSize: '50x30' }))).toContain('BOX 2,2,597,357,2');
  });
});

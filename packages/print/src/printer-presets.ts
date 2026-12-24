import type { CodePage, CutMode, DrawerPulse } from './escpos.js';
import type { LabelSize } from './label.js';
import type { LabelDpi } from './tspl.js';

/**
 * Printer model presets. Choosing a model fills in sensible defaults for paper width, code page,
 * cut and cash-drawer pulse (receipt printers) or language, resolution and label size (label
 * printers); every value stays editable afterwards. The figures are the models' published or
 * usual ones, to be CONFIRMED with the Test receipt / Test label on the real printer (RUNBOOK §7):
 * a preset saves typing, it does not replace the test.
 */

export interface ReceiptPreset {
  id: string;
  brand: string;
  model: string;
  paperMm: 58 | 80;
  /** Characters per line in font A. 58 mm is 32; a full-width 80 mm printer 48. */
  cols: number;
  codePage: CodePage;
  cut: CutMode;
  drawer: DrawerPulse;
  /** Shown under the picker. */
  note: string;
}

export interface LabelPreset {
  id: string;
  brand: string;
  model: string;
  language: 'tspl' | 'escpos';
  dpi: LabelDpi;
  size: LabelSize;
  note: string;
}

const NO_CUTTER =
  'Many 58 mm printers have no cutter: the receipt is torn off by hand, so no cut is sent.';
const DRAWER_NOTE = 'Has a cash-drawer port (RJ11); the drawer opens on a sale with cash in it.';

export const GENERIC_RECEIPT_58: ReceiptPreset = {
  id: 'generic-58',
  brand: 'Other',
  model: 'Generic 58 mm',
  paperMm: 58,
  cols: 32,
  codePage: 'cp437',
  cut: 'none',
  drawer: 'off',
  note: NO_CUTTER,
};

export const GENERIC_RECEIPT_80: ReceiptPreset = {
  id: 'generic-80',
  brand: 'Other',
  model: 'Generic 80 mm',
  paperMm: 80,
  cols: 42,
  codePage: 'cp437',
  cut: 'partial',
  drawer: 'off',
  note: '42 characters per line is the safe figure for cheap 80 mm printers; raise it to 48 if the test receipt has room.',
};

export const RECEIPT_PRESETS: readonly ReceiptPreset[] = [
  {
    id: 'xprinter-xp-58',
    brand: 'Xprinter',
    model: 'XP-58',
    paperMm: 58,
    cols: 32,
    codePage: 'cp437',
    cut: 'none',
    drawer: 'off',
    note: NO_CUTTER,
  },
  {
    id: 'xprinter-xp-80',
    brand: 'Xprinter',
    model: 'XP-80 / XP-80C',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'xprinter-xp-q80',
    brand: 'Xprinter',
    model: 'XP-Q80',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'epson-tm-t20',
    brand: 'Epson',
    model: 'TM-T20',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'epson-tm-t82',
    brand: 'Epson',
    model: 'TM-T82',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'rongta-rp80',
    brand: 'Rongta',
    model: 'RP80',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'rongta-rp58',
    brand: 'Rongta',
    model: 'RP58',
    paperMm: 58,
    cols: 32,
    codePage: 'cp437',
    cut: 'none',
    drawer: 'off',
    note: NO_CUTTER,
  },
  {
    id: 'gprinter-gp-80',
    brand: 'Gprinter',
    model: 'GP-80',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'gprinter-gp-58',
    brand: 'Gprinter',
    model: 'GP-58',
    paperMm: 58,
    cols: 32,
    codePage: 'cp437',
    cut: 'none',
    drawer: 'off',
    note: NO_CUTTER,
  },
  {
    id: 'hprt-tp805',
    brand: 'HPRT',
    model: 'TP805',
    paperMm: 80,
    cols: 48,
    codePage: 'cp437',
    cut: 'partial',
    drawer: 'pin2',
    note: DRAWER_NOTE,
  },
  {
    id: 'portable-58',
    brand: 'Small Bluetooth printer',
    model: 'P58E, PT-210',
    paperMm: 58,
    cols: 32,
    codePage: 'cp437',
    cut: 'none',
    drawer: 'off',
    note: NO_CUTTER,
  },
  GENERIC_RECEIPT_58,
  GENERIC_RECEIPT_80,
];

export const GENERIC_LABEL: LabelPreset = {
  id: 'generic-tspl',
  brand: 'Other',
  model: 'Generic label printer (TSPL)',
  language: 'tspl',
  dpi: 203,
  size: '50x30',
  note: 'Most thermal label printers sold here speak TSPL at 203 dpi.',
};

export const LABEL_PRESETS: readonly LabelPreset[] = [
  {
    id: 'xprinter-xp-365b',
    brand: 'Xprinter',
    model: 'XP-365B',
    language: 'tspl',
    dpi: 203,
    size: '50x30',
    note: 'Prints the label upside down? Use the Test label and the direction note in the RUNBOOK.',
  },
  {
    id: 'xprinter-xp-420b',
    brand: 'Xprinter',
    model: 'XP-420B',
    language: 'tspl',
    dpi: 203,
    size: '50x30',
    note: 'Takes wider labels than 60 mm; only 50 x 30 and 60 x 40 mm are offered here.',
  },
  {
    id: 'tsc-te200',
    brand: 'TSC',
    model: 'TE200',
    language: 'tspl',
    dpi: 203,
    size: '50x30',
    note: 'A TSC printer speaks TSPL natively.',
  },
  {
    id: 'gprinter-gp-1324d',
    brand: 'Gprinter',
    model: 'GP-1324D',
    language: 'tspl',
    dpi: 203,
    size: '50x30',
    note: 'Takes wider labels than 60 mm; only 50 x 30 and 60 x 40 mm are offered here.',
  },
  GENERIC_LABEL,
];

/** Languages we know of but cannot print yet: shown in the picker, disabled. */
export const UNSUPPORTED_LABEL_LANGUAGES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'zebra-zpl', label: 'Zebra (ZPL): not supported yet' },
];

export function receiptPresetById(id: string): ReceiptPreset | undefined {
  return RECEIPT_PRESETS.find((p) => p.id === id);
}

export function labelPresetById(id: string): LabelPreset | undefined {
  return LABEL_PRESETS.find((p) => p.id === id);
}

/** The picker's text for a preset. */
export function presetLabel(p: { brand: string; model: string }): string {
  return p.brand === 'Other' ? p.model : `${p.brand} ${p.model}`;
}

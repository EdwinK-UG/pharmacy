import {
  CODE_PAGES,
  GENERIC_LABEL,
  GENERIC_RECEIPT_58,
  GENERIC_RECEIPT_80,
  LABEL_SIZES,
  clampCols,
  labelPresetById,
  receiptPresetById,
  type CodePage,
  type CutMode,
  type DrawerPulse,
  type LabelDpi,
  type LabelPreset,
  type LabelSize,
  type ReceiptPreset,
} from '@dawa/print';

/** `off` = no label printer on this device: dose instructions print as tear-off slips instead. */
export type LabelMode = 'off' | LabelSize;

/**
 * Print setup of THIS device. Printers belong to a counter, not to the pharmacy, so this is
 * device configuration (browser storage), not a ledger record: it never syncs and holds no
 * business data.
 */
export interface PrintSettings {
  labelSize: LabelMode;
  /** Printed after "Dispensed by"; blank leaves a write-in line (user initials arrive with M10). */
  dispenserInitials: string;
  /**
   * Windows name of the receipt printer for DIRECT (raw ESC/POS) printing in the desktop app.
   * Blank = use the Windows print dialog (the default, and always the fallback).
   */
  receiptPrinter: string;
  /** Windows name of the label printer for direct printing; blank = the print dialog. */
  labelPrinter: string;
  /** What the label printer speaks: `tspl` (Xprinter XP-365B, TSC and most label printers) or `escpos`. */
  labelLanguage: 'tspl' | 'escpos';
  /** Printer model presets (PRINT1): the picked model ids, '' = none picked. Editing a field below keeps the id. */
  receiptModel: string;
  labelModel: string;
  /** Receipt printer: characters per line (58 mm about 32, 80 mm 42 to 48), code page, end-of-receipt cut, cash drawer. */
  receiptCols: number;
  receiptCodePage: CodePage;
  receiptCut: CutMode;
  cashDrawer: DrawerPulse;
  /** Label printer resolution: 203 (almost all) or 300 dpi. */
  labelDpi: LabelDpi;
  /** The pharmacy's own words printed above "Thank you" on the receipt (at most 120 characters). */
  receiptFooter: string;
}

export const DEFAULT_PRINT_SETTINGS: PrintSettings = {
  labelSize: 'off',
  dispenserInitials: '',
  receiptPrinter: '',
  labelPrinter: '',
  labelLanguage: 'tspl',
  receiptModel: '',
  labelModel: '',
  receiptCols: GENERIC_RECEIPT_80.cols,
  receiptCodePage: GENERIC_RECEIPT_80.codePage,
  receiptCut: GENERIC_RECEIPT_80.cut,
  cashDrawer: GENERIC_RECEIPT_80.drawer,
  labelDpi: GENERIC_LABEL.dpi,
  receiptFooter: '',
};

/** A footer line: printable characters only, one line, at most 120. */
function sanitizeFooter(v: unknown): string {
  if (typeof v !== 'string') return '';
  let out = '';
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 0;
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out.replace(/\s+/g, ' ').trim().slice(0, 120);
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
}

/** Picking a receipt printer model fills in its defaults; every value can still be edited. */
export function applyReceiptPreset(settings: PrintSettings, id: string): PrintSettings {
  const p: ReceiptPreset | undefined = receiptPresetById(id);
  if (!p) return { ...settings, receiptModel: '' };
  return sanitizePrintSettings({
    ...settings,
    receiptModel: p.id,
    receiptCols: p.cols,
    receiptCodePage: p.codePage,
    receiptCut: p.cut,
    cashDrawer: p.drawer,
  });
}

/** The roll the receipts are laid out for. 32 characters fit on 58 mm, 42 or 48 on 80 mm. */
export function paperWidth(settings: PrintSettings): 58 | 80 {
  return settings.receiptCols <= 36 ? 58 : 80;
}

/**
 * Changing only the paper. Most 80 mm printers also take a 58 mm roll, so the model, cutter and
 * drawer stay. A 58 mm printer cannot take the wide roll, so then it must be another printer.
 */
export function applyPaperWidth(settings: PrintSettings, mm: 58 | 80): PrintSettings {
  if (paperWidth(settings) === mm) return settings;
  const model = receiptPresetById(settings.receiptModel);
  const known = model?.brand === 'Other' ? undefined : model;
  if (known && (mm === 58 || known.paperMm === 80))
    return { ...settings, receiptCols: mm === 58 ? GENERIC_RECEIPT_58.cols : known.cols };
  const other = mm === 58 ? GENERIC_RECEIPT_58 : GENERIC_RECEIPT_80;
  return {
    ...settings,
    receiptModel: other.id,
    receiptCols: other.cols,
    receiptCut: other.cut,
  };
}

/** Picking a label printer model fills in its language, resolution and label size. */
export function applyLabelPreset(settings: PrintSettings, id: string): PrintSettings {
  const p: LabelPreset | undefined = labelPresetById(id);
  if (!p) return { ...settings, labelModel: '' };
  return sanitizePrintSettings({
    ...settings,
    labelModel: p.id,
    labelLanguage: p.language,
    labelDpi: p.dpi,
    labelSize: p.size,
  });
}

/** A Windows printer name: printable characters only, as Windows allows, at most 256. */
function sanitizePrinterName(v: unknown): string {
  if (typeof v !== 'string') return '';
  let out = '';
  for (const ch of v) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) out += ch;
  }
  return out.trim().slice(0, 256);
}

const KEY = 'dawa.print.settings.v1';

export function sanitizePrintSettings(raw: unknown): PrintSettings {
  const r = (raw ?? {}) as Record<string, unknown>;
  const size = r['labelSize'];
  const labelSize: LabelMode =
    typeof size === 'string' && (LABEL_SIZES as readonly string[]).includes(size)
      ? (size as LabelSize)
      : 'off';
  const initials =
    typeof r['dispenserInitials'] === 'string'
      ? r['dispenserInitials']
          .replace(/[^\p{L}\p{N}.\s-]/gu, '')
          .trim()
          .slice(0, 6)
      : '';
  return {
    labelSize,
    dispenserInitials: initials,
    receiptPrinter: sanitizePrinterName(r['receiptPrinter']),
    labelPrinter: sanitizePrinterName(r['labelPrinter']),
    labelLanguage: r['labelLanguage'] === 'escpos' ? 'escpos' : 'tspl',
    receiptModel: receiptPresetById(String(r['receiptModel'] ?? ''))?.id ?? '',
    labelModel: labelPresetById(String(r['labelModel'] ?? ''))?.id ?? '',
    receiptCols: clampCols(typeof r['receiptCols'] === 'number' ? r['receiptCols'] : undefined),
    receiptCodePage: oneOf(
      r['receiptCodePage'],
      CODE_PAGES,
      DEFAULT_PRINT_SETTINGS.receiptCodePage,
    ),
    receiptCut: oneOf(r['receiptCut'], ['partial', 'full', 'none'] as const, 'partial'),
    cashDrawer: oneOf(r['cashDrawer'], ['off', 'pin2', 'pin5'] as const, 'off'),
    labelDpi: r['labelDpi'] === 300 ? 300 : 203,
    receiptFooter: sanitizeFooter(r['receiptFooter']),
  };
}

/** Storage can be blocked or empty (private window, cleared site data): fall back to defaults. */
export function loadPrintSettings(): PrintSettings {
  try {
    const text = globalThis.localStorage.getItem(KEY);
    return text ? sanitizePrintSettings(JSON.parse(text)) : DEFAULT_PRINT_SETTINGS;
  } catch {
    return DEFAULT_PRINT_SETTINGS;
  }
}

export function savePrintSettings(settings: PrintSettings): void {
  try {
    globalThis.localStorage.setItem(KEY, JSON.stringify(sanitizePrintSettings(settings)));
  } catch {
    // Not persisted; the settings still apply until the tab closes.
  }
}

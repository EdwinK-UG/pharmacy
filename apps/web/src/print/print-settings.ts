import { LABEL_SIZES, type LabelSize } from '@dawa/print';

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
}

export const DEFAULT_PRINT_SETTINGS: PrintSettings = { labelSize: 'off', dispenserInitials: '' };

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
  return { labelSize, dispenserInitials: initials };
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

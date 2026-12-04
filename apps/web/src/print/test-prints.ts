import { EscPosBuilder, formatTsplTestLabel, type LabelSize } from '@dawa/print';
import { DEFAULT_PRINT_SETTINGS, type PrintSettings } from './print-settings.js';

/** What a test receipt prints: no patient, no sale, nothing from the ledger. */
export function testReceiptBytes(settings: PrintSettings = DEFAULT_PRINT_SETTINGS): Uint8Array {
  const cols = settings.receiptCols;
  const b = new EscPosBuilder()
    .init(settings.receiptCodePage)
    .line('DawaTill', { bold: true })
    .line('Test print')
    .line('-'.repeat(cols))
    .line(`${String(cols)} characters per line: this line fits exactly.`.slice(0, cols))
    .line('1234567890'.repeat(Math.ceil(cols / 10)).slice(0, cols))
    .line('If you can read this, direct printing works.'.slice(0, cols))
    .feed(4)
    .cut(settings.receiptCut);
  // The drawer test: a test receipt also opens the drawer when one is set up, so it can be checked.
  return b.drawer(settings.cashDrawer).build();
}

/** A label printer in ESC/POS mode gets a small text label; in TSPL mode the outlined test label. */
export function testLabelBytes(settings: PrintSettings): Uint8Array {
  const size: LabelSize = settings.labelSize === 'off' ? '50x30' : settings.labelSize;
  if (settings.labelLanguage === 'tspl')
    return formatTsplTestLabel(size, { dpi: settings.labelDpi });
  return new EscPosBuilder()
    .init()
    .font('B')
    .line('DawaTill test label')
    .line(`${size} mm`)
    .formFeed()
    .build();
}

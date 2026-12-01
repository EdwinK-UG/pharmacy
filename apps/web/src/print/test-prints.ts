import { EscPosBuilder, formatTsplTestLabel, type LabelSize } from '@dawa/print';
import type { PrintSettings } from './print-settings.js';

/** What a test receipt prints: no patient, no sale, nothing from the ledger. */
export function testReceiptBytes(): Uint8Array {
  return new EscPosBuilder()
    .init()
    .line('DawaTill', { bold: true })
    .line('Test print')
    .line('------------------------------------------')
    .line('If you can read this, direct printing works.')
    .feed(4)
    .cut()
    .build();
}

/** A label printer in ESC/POS mode gets a small text label; in TSPL mode the outlined test label. */
export function testLabelBytes(settings: PrintSettings): Uint8Array {
  const size: LabelSize = settings.labelSize === 'off' ? '50x30' : settings.labelSize;
  if (settings.labelLanguage === 'tspl') return formatTsplTestLabel(size);
  return new EscPosBuilder()
    .init()
    .font('B')
    .line('DawaTill test label')
    .line(`${size} mm`)
    .formFeed()
    .build();
}

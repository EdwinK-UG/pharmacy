import { App } from './App.js';
import type { SaveExportFile } from './model/types.js';

export type { SaveExportFile } from './model/types.js';

/**
 * The Invoice Reader as DawaTill's desktop app shows it before the computer is activated
 * (apps/web/src/licence/FreeInvoiceReader.tsx). This is the only entry DawaTill imports.
 *
 * Always device-only: photos are read on this computer, with no licence, no cloud reading and no
 * reading-mode choice. Its data stays in the reader's own browser database (`storage/idb.ts`),
 * never in the pharmacy's records, and clearing it never touches DawaTill's own settings.
 */
export function DeviceOnlyInvoiceReader({
  onClose,
  saveExportFile,
}: {
  onClose: () => void;
  saveExportFile?: SaveExportFile;
}) {
  return <App deviceOnly onClose={onClose} {...(saveExportFile ? { saveExportFile } : {})} />;
}

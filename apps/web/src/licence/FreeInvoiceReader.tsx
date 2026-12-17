import { lazy, Suspense } from 'react';
import { describeSaved, saveFile } from '../files/save-file.js';

/**
 * The free Invoice Reader, the one screen the desktop app opens before activation
 * (LicenceGate). It is the standalone reader's device-only entry (apps/invoice-reader): photos are
 * read on this computer only, with no cloud reading, and it has no access to the pharmacy's
 * records, sign-in, sync or backup. Its data lives in the reader's own browser database.
 *
 * Loaded on demand, so the reader's code is not part of the till's start-up.
 */
const DeviceOnlyInvoiceReader = lazy(async () => {
  const m = await import('../../../invoice-reader/src/embedded.js');
  return { default: m.DeviceOnlyInvoiceReader };
});

/** Exported files go where every other DawaTill file goes (desktop: Downloads\DawaTill). */
async function saveExportFile(bytes: Uint8Array, filename: string, mime: string) {
  const saved = await saveFile(filename, bytes, mime);
  return saved.savedTo
    ? { savedTo: saved.savedTo }
    : { savedTo: null, note: `Saved as ${describeSaved(saved)}.` };
}

export function FreeInvoiceReader({ onClose }: { onClose: () => void }) {
  return (
    <div data-testid="free-invoice-reader" className="min-h-screen bg-slate-50 text-slate-900">
      <Suspense
        fallback={
          <div className="p-8 text-center text-sm text-slate-600">Opening the reader&hellip;</div>
        }
      >
        <DeviceOnlyInvoiceReader onClose={onClose} saveExportFile={saveExportFile} />
      </Suspense>
    </div>
  );
}

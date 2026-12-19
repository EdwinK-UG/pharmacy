import { useState, type ReactNode } from 'react';
import { AuthProvider } from '../auth/AuthProvider.js';
import { LedgerOpenError } from '../db/LedgerOpenError.js';
import { OpenProgressLine } from '../db/OpenProgressLine.js';
import { isTauriRuntime } from '../pwa.js';
import { ActivationScreen, RecoveryScreen } from './ActivationScreen.js';
import { useLicence } from './context.js';
import { FreeInvoiceReader } from './FreeInvoiceReader.js';
import { freeReaderOffered, gateView } from './gate-view.js';

/**
 * Before anything else (first-run setup, sign-in): a usable licence for this device, then the
 * agreement. A damaged or edited licence, or a lapsed subscription, does NOT lock the app: it
 * stays open (read-only where the licence says so) with a banner, and the core refuses sales.
 *
 * Before activation the desktop app can also open the free Invoice Reader (FreeInvoiceReader):
 * that one screen only, reading on this computer, with nothing of the pharmacy behind it.
 */
export function LicenceGate({ children }: { children: ReactNode }) {
  const licence = useLicence();
  const [freeReaderOpen, setFreeReaderOpen] = useState(false);
  const desktop = isTauriRuntime();
  const view = gateView(licence, freeReaderOpen, desktop);
  switch (view) {
    case 'load-error':
      return <LedgerOpenError detail={licence.loadError ?? ''} />;
    case 'opening':
      return (
        <div className="ds-fullscreen text-sm text-fg-3">
          <div className="flex flex-col items-center">
            <p>Opening the ledger&hellip;</p>
            <OpenProgressLine />
          </div>
        </div>
      );
    case 'recovery':
      return (
        <AuthProvider>
          <RecoveryScreen />
        </AuthProvider>
      );
    case 'free-reader':
      return <FreeInvoiceReader onClose={() => setFreeReaderOpen(false)} />;
    case 'activation':
      return (
        <ActivationScreen
          step="licence"
          {...(freeReaderOffered(view, desktop)
            ? { onOpenInvoiceReader: () => setFreeReaderOpen(true) }
            : {})}
        />
      );
    case 'eula':
      return <ActivationScreen step="eula" />;
    case 'app':
      return <>{children}</>;
  }
}

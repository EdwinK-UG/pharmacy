import type { ReactNode } from 'react';
import { AuthProvider } from '../auth/AuthProvider.js';
import { LedgerOpenError } from '../db/LedgerOpenError.js';
import { OpenProgressLine } from '../db/OpenProgressLine.js';
import { ActivationScreen, RecoveryScreen } from './ActivationScreen.js';
import { useLicence } from './context.js';

/**
 * Before anything else (first-run setup, sign-in): a usable licence for this device, then the
 * agreement. A damaged or edited licence, or a lapsed subscription, does NOT lock the app: it
 * stays open (read-only where the licence says so) with a banner, and the core refuses sales.
 */
export function LicenceGate({ children }: { children: ReactNode }) {
  const { status, eulaAccepted, hasUsers, loadError } = useLicence();
  if (loadError) return <LedgerOpenError detail={loadError} />;
  if (!status) {
    return (
      <div className="ds-fullscreen text-sm text-fg-3">
        <div className="flex flex-col items-center">
          <p>Opening the ledger&hellip;</p>
          <OpenProgressLine />
        </div>
      </div>
    );
  }
  const needsLicence =
    status.state === 'unlicensed' ||
    status.state === 'unactivated' ||
    // A brand-new copy needs a working licence before anyone can even be created.
    ((status.state === 'invalid' || status.state === 'read_only') && !hasUsers);
  if (needsLicence) {
    // A brand-new copy activates openly. A pharmacy that already has users must sign in first:
    // the core refuses a bootstrap identity once any user exists, so recovery is owner-only.
    return hasUsers ? (
      <AuthProvider>
        <RecoveryScreen />
      </AuthProvider>
    ) : (
      <ActivationScreen step="licence" />
    );
  }
  if (!eulaAccepted && !hasUsers) return <ActivationScreen step="eula" />;
  return <>{children}</>;
}

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useAlertsEngine } from '../alerts/useAlertsEngine.js';
import { getCurrentUser, subscribeCurrentUser } from '../auth/session.js';
import { useBackupScheduler } from '../backup/useBackupScheduler.js';
import { startPosCatalogue } from '../pos/catalogue-app.js';
import { BackgroundContext, type BackgroundValue } from './context.js';
import { afterFirstScreen } from './startup.js';

const ALERTS_START_FALLBACK_MS = 20_000;

const currentUserId = (): string | null => getCurrentUser()?.id ?? null;

/**
 * The alerts engine and the automatic Google Drive backup scheduler. They run as the system
 * principal and never need a signed-in person, so they start as soon as the licence is in order
 * (above `AuthProvider`, below `LicenceGate`): a till that sits locked at the sign-in screen after
 * a reboot still backs up, raises alerts and sends mail. Only the per-person unread count waits
 * for someone to sign in. The POS catalogue and search index are loaded here too, for the same
 * reason: the work overlaps with the PIN entry instead of following it (but starts behind the
 * first screen, never in front of it).
 */
export function BackgroundServices({ children }: { children: ReactNode }) {
  const signedInUserId = useSyncExternalStore(subscribeCurrentUser, currentUserId, () => null);
  const [stockVersion, setStockVersion] = useState(0);
  const [catalogVersion, setCatalogVersion] = useState(0);
  // The POS catalogue and its search index load while the PIN is typed (cold start, item 3), but
  // only once the first screen is up and the main thread is idle: started at once, its six large
  // reads queue ahead of the sign-in screen's own on the one SQLite worker (see `startup.ts`).
  // The alerts cycle scans the whole stock on that same worker, so its first pass waits for the
  // catalogue load to finish (or `ALERTS_START_FALLBACK_MS`, so a load that never settles cannot
  // keep alerts off).
  const [alertsReady, setAlertsReady] = useState(false);
  useEffect(() => {
    let alive = true;
    const ready = () => {
      if (alive) setAlertsReady(true);
    };
    const cancel = afterFirstScreen(() => void startPosCatalogue().finally(ready));
    const fallback = window.setTimeout(ready, ALERTS_START_FALLBACK_MS);
    return () => {
      alive = false;
      cancel();
      window.clearTimeout(fallback);
    };
  }, []);
  const onStockChanged = useCallback(() => setStockVersion((v) => v + 1), []);
  const alerts = useAlertsEngine(catalogVersion + stockVersion, alertsReady, signedInUserId);
  // A finished backup re-checks the alerts so "backups are overdue" clears at once.
  useBackupScheduler(true, onStockChanged);
  const value = useMemo<BackgroundValue>(
    () => ({
      alerts,
      stockVersion,
      onStockChanged,
      reportCatalogVersion: setCatalogVersion,
    }),
    [alerts, stockVersion, onStockChanged],
  );
  return <BackgroundContext.Provider value={value}>{children}</BackgroundContext.Provider>;
}

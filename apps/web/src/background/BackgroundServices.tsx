import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useAlertsEngine, type AlertsEngineState } from '../alerts/useAlertsEngine.js';
import { getCurrentUser, subscribeCurrentUser } from '../auth/session.js';
import { useBackupScheduler } from '../backup/useBackupScheduler.js';

export interface BackgroundValue {
  alerts: AlertsEngineState;
  /** Bumps on every stock-moving action; views use it to refresh. */
  stockVersion: number;
  onStockChanged: () => void;
  /** AppShell reports catalogue changes so alerts are re-checked. */
  reportCatalogVersion: (version: number) => void;
}

const BackgroundContext = createContext<BackgroundValue | null>(null);

export function useBackground(): BackgroundValue {
  const v = useContext(BackgroundContext);
  if (!v) throw new Error('useBackground must be used inside BackgroundServices');
  return v;
}

const currentUserId = (): string | null => getCurrentUser()?.id ?? null;

/**
 * The alerts engine and the automatic Google Drive backup scheduler. They run as the system
 * principal and never need a signed-in person, so they start as soon as the licence is in order
 * (above `AuthProvider`, below `LicenceGate`): a till that sits locked at the sign-in screen after
 * a reboot still backs up, raises alerts and sends mail. Only the per-person unread count waits
 * for someone to sign in.
 */
export function BackgroundServices({ children }: { children: ReactNode }) {
  const signedInUserId = useSyncExternalStore(subscribeCurrentUser, currentUserId, () => null);
  const [stockVersion, setStockVersion] = useState(0);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const onStockChanged = useCallback(() => setStockVersion((v) => v + 1), []);
  const alerts = useAlertsEngine(catalogVersion + stockVersion, true, signedInUserId);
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

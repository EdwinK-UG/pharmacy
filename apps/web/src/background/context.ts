import { createContext, useContext } from 'react';
import type { AlertsEngineState } from '../alerts/useAlertsEngine.js';

export interface BackgroundValue {
  alerts: AlertsEngineState;
  /** Bumps on every stock-moving action; views use it to refresh. */
  stockVersion: number;
  onStockChanged: () => void;
  /** AppShell reports catalogue changes so alerts are re-checked. */
  reportCatalogVersion: (version: number) => void;
}

export const BackgroundContext = createContext<BackgroundValue | null>(null);

export function useBackground(): BackgroundValue {
  const v = useContext(BackgroundContext);
  if (!v) throw new Error('useBackground must be used inside BackgroundServices');
  return v;
}

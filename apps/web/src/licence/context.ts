import type { LicenceStatus } from '@dawa/licensing';
import { createContext, useContext } from 'react';

export interface LicenceContextValue {
  /** Null until the ledger has opened. */
  status: LicenceStatus | null;
  eulaAccepted: boolean;
  hasUsers: boolean;
  deviceId: string | null;
  /** How far the PC clock is behind the newest recorded activity (ms). */
  clockBehindMs: number;
  /**
   * The desktop app runs on a computer other than the one its licence lists for this device (a copy
   * of the app's files, or the licence set up before a change of computer). Only a warning.
   */
  otherComputer: boolean;
  /** The code to send the vendor to activate THIS device. */
  requestCode: string;
  loadError: string | null;
  refresh: () => Promise<void>;
  /** Installs a licence file or DAWA-LIC code. Throws an Error with a plain message. */
  install: (input: string) => Promise<void>;
  acceptEula: (acceptedByName: string) => Promise<void>;
}

export const LicenceContext = createContext<LicenceContextValue | null>(null);

export function useLicence(): LicenceContextValue {
  const v = useContext(LicenceContext);
  if (!v) throw new Error('useLicence must be used inside <LicenceProvider>');
  return v;
}

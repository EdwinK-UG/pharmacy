import { useSyncExternalStore } from 'react';
import { loadDriveState, loadKeyset } from './keystore.js';

/**
 * What the Backups page and the header chip show about the Drive worker. Kept outside React so the
 * scheduler (which runs while the till is locked) and the views read the same facts.
 */
/** `driveErrorKind` when this pass's segments went up but the daily snapshot is still owed. */
export const SNAPSHOT_OWED = 'snapshot-owed';

export interface BackupStatus {
  keysReady: boolean;
  driveRunning: boolean;
  driveError: string | null;
  driveErrorKind: string | null;
  drivePending: number | null;
  driveLastOkMs: number | null;
  /** Bumped after every finished backup so views re-read the ledger. */
  changed: number;
}

let current: BackupStatus = {
  keysReady: false,
  driveRunning: false,
  driveError: null,
  driveErrorKind: null,
  drivePending: null,
  driveLastOkMs: null,
  changed: 0,
};
let initialised = false;
const listeners = new Set<() => void>();

function init(): void {
  if (initialised) return;
  initialised = true;
  const st = loadDriveState();
  current = {
    ...current,
    keysReady: loadKeyset() !== null,
    driveError: st.lastError,
    driveLastOkMs: st.lastOkAtMs,
  };
}

export function publishBackupStatus(patch: Partial<BackupStatus>): void {
  init();
  current = { ...current, ...patch };
  for (const l of listeners) l();
}

export function getBackupStatus(): BackupStatus {
  init();
  return current;
}

export function useBackupStatus(): BackupStatus {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    getBackupStatus,
    getBackupStatus,
  );
}

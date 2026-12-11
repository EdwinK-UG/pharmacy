import { useEffect, useRef } from 'react';
import type { DriveCycleResult } from '@dawa/backup';
import {
  dropHeldDriveSnapshot,
  hasBackupKeys,
  isDriveConnected,
  readBackupSettings,
  runDriveBackup,
} from './actions.js';

const CHECK_MS = 60_000;

/**
 * One scheduled Drive check. While the computer knows it is offline it does nothing at all (the
 * database is not read); the `online` event runs a check as soon as the connection is back. Online,
 * the pass itself probes Google cheaply before any heavy work, and backs off a failing snapshot.
 */
export async function scheduledDriveBackup(): Promise<DriveCycleResult | null> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return null;
  if (!hasBackupKeys() || !isDriveConnected()) {
    dropHeldDriveSnapshot();
    return null;
  }
  const settings = await readBackupSettings();
  if (!settings.drive.enabled) {
    // A snapshot held for a retry is not needed while Drive backup is off.
    dropHeldDriveSnapshot();
    return null;
  }
  return runDriveBackup(settings.drive);
}

/**
 * Automatic backups (PLAN §3.4 `gdrive`): while the app is open and Drive backup is on, every
 * minute it checks whether an encrypted segment (new ops) or the daily snapshot is due and
 * uploads it. Offline it just waits and tries again, on the next tick or when the connection
 * returns; it runs whether or not the till is locked (as the system principal).
 * `onDone` lets the alerts engine re-evaluate "backup overdue" right after a backup.
 */
export function useBackupScheduler(enabled: boolean, onDone: () => void): void {
  const busy = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const tick = async () => {
      if (busy.current || stopped) return;
      busy.current = true;
      try {
        const res = await scheduledDriveBackup();
        if (res && (res.snapshot || res.segments > 0)) onDoneRef.current();
      } catch {
        // Offline or signed out of Google: the status line shows it; the next tick retries.
      } finally {
        busy.current = false;
      }
    };
    const first = window.setTimeout(() => void tick(), 5_000);
    const id = window.setInterval(() => void tick(), CHECK_MS);
    const online = () => void tick();
    window.addEventListener('online', online);
    return () => {
      stopped = true;
      window.clearTimeout(first);
      window.clearInterval(id);
      window.removeEventListener('online', online);
    };
  }, [enabled]);
}

import { useEffect, useRef } from 'react';
import { isDriveConnected, readBackupSettings, runDriveBackup } from './actions.js';
import { hasBackupKeys } from './actions.js';

const CHECK_MS = 60_000;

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
      if (!hasBackupKeys() || !isDriveConnected()) return;
      busy.current = true;
      try {
        const settings = await readBackupSettings();
        if (!settings.drive.enabled) return;
        const res = await runDriveBackup(settings.drive);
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

import { getTauriInvoke } from '../db/client.js';
import { isAndroidShell } from '../android-shell.js';

/**
 * The desktop app's update commands (src-tauri/src/update.rs), called with plain `invoke` like the
 * rest of the shell. In a browser (or an older shell without the commands) every call says
 * "not available" instead of throwing, so the screens simply hide.
 */
export interface UpdateStatus {
  /** False when this build has no update feed (nothing to check). */
  configured: boolean;
  currentVersion: string;
}

export interface UpdateCheck {
  available: boolean;
  currentVersion: string;
  version: string | null;
  notes: string | null;
  date: string | null;
}

export interface UpdateProgress {
  phase: 'idle' | 'downloading' | 'installing' | 'failed';
  downloaded: number;
  total: number | null;
  error: string | null;
}

export interface UpdateApi {
  status(): Promise<UpdateStatus | null>;
  check(): Promise<UpdateCheck>;
  install(): Promise<void>;
  progress(): Promise<UpdateProgress>;
}

/** The real shell, or null in a browser and in the Android phone app (updates come as a new APK). */
export function desktopUpdateApi(): UpdateApi | null {
  const invoke = getTauriInvoke();
  if (!invoke || isAndroidShell()) return null;
  return {
    status: async () => {
      try {
        return await invoke<UpdateStatus>('update_status');
      } catch {
        return null; // An older shell without the command.
      }
    },
    check: () => invoke<UpdateCheck>('update_check'),
    install: async () => {
      await invoke('update_install', { backupConfirmed: true });
    },
    progress: () => invoke<UpdateProgress>('update_progress'),
  };
}

/** Rust sends plain-English messages as strings; anything else gets a safe default. */
export function updateErrorText(err: unknown): string {
  if (typeof err === 'string' && err.trim() !== '') return err;
  if (err instanceof Error && err.message.trim() !== '') return err.message;
  return 'Something went wrong while updating. Your till is unchanged. Please try again.';
}

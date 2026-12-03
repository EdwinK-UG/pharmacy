import { useSyncExternalStore } from 'react';
import { desktopUpdateApi, type UpdateApi } from './api.js';

/**
 * What the rest of the app knows about updates: the version the last check found (if any), so a
 * small "New version available" button can show in the header. Kept outside React so the silent
 * start-up check and the Updates screen share it.
 */
interface NoticeState {
  availableVersion: string | null;
}
let current: NoticeState = { availableVersion: null };
const listeners = new Set<() => void>();

export function setAvailableVersion(version: string | null): void {
  if (current.availableVersion === version) return;
  current = { availableVersion: version };
  for (const l of [...listeners]) l();
}

export function useAvailableVersion(): string | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current.availableVersion,
    () => null,
  );
}

const NOTIFY_KEY = 'dawa.update.notify';

/** "Tell me when an update is available": on unless the owner turned it off. */
export function notifyEnabled(): boolean {
  try {
    return window.localStorage.getItem(NOTIFY_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setNotifyEnabled(on: boolean): void {
  try {
    window.localStorage.setItem(NOTIFY_KEY, on ? 'on' : 'off');
  } catch {
    // Private mode: the choice just is not remembered.
  }
}

/**
 * The silent check after sign-in. It only runs in the desktop app, only when a feed is set up,
 * only when the owner has not turned it off and only when the computer is online. It never shows
 * an error, never blocks anything and never installs anything: a found update just lights the
 * header button. Returns the version found, or null.
 */
export async function silentUpdateCheck(
  deps: { api: UpdateApi | null; online: boolean; enabled: boolean } = {
    api: desktopUpdateApi(),
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    enabled: notifyEnabled(),
  },
): Promise<string | null> {
  if (!deps.api || !deps.enabled || !deps.online) return null;
  try {
    const status = await deps.api.status();
    if (!status?.configured) return null;
    const found = await deps.api.check();
    const version = found.available ? found.version : null;
    setAvailableVersion(version);
    return version;
  } catch {
    return null; // Offline, server down, anything: stay quiet.
  }
}

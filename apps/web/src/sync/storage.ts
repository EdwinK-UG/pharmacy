/**
 * Keeping the browser's copy of the pharmacy (ADR-025 §6, PLAN §3.2). A PWA's storage can be cleared
 * by the browser; on a device that syncs, unsent sales would be lost with it. So:
 *  - ask the browser once to keep the data (`navigator.storage.persist()`);
 *  - say plainly when it may not: Safari on an iPhone deletes a website's data after 7 days without
 *    use unless the app is added to the Home Screen.
 * The desktop app keeps its database in a file, so none of this applies there.
 */
import { useEffect, useState } from 'react';
import { isTauriRuntime } from '../pwa.js';

export interface StorageFacts {
  desktopShell: boolean;
  ios: boolean;
  standalone: boolean;
  persisted: boolean | null;
}

/** The warning to show, or null when the data is as safe as this platform allows. */
export function storageWarning(f: StorageFacts): string | null {
  if (f.desktopShell) return null;
  if (f.ios && !f.standalone) {
    return 'On an iPhone, add DawaTill to the Home Screen (Share, then "Add to Home Screen") and use it from there. Opened in Safari, the iPhone deletes its data after 7 days without use, including changes not sent yet.';
  }
  if (f.persisted === false) {
    return 'This browser may clear the app’s data when the device is short of space. Keep this device syncing, install the app, and do not clear the browser’s data.';
  }
  return null;
}

export function detectIos(ua: string, platform: string, maxTouchPoints: number): boolean {
  // iPadOS reports itself as a Mac with touch.
  return /iPhone|iPad|iPod/.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1);
}

let persistAsked: Promise<boolean | null> | null = null;

/** Asks once per page load; resolves to whether the browser will keep the data (null: unknown). */
export function askPersistentStorage(): Promise<boolean | null> {
  persistAsked ??= (async () => {
    const s = typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!s?.persist) return null;
    try {
      if (await s.persisted()) return true;
      return await s.persist();
    } catch {
      return null;
    }
  })();
  return persistAsked;
}

export function useStorageSafety(): { warning: string | null; persisted: boolean | null } {
  const [persisted, setPersisted] = useState<boolean | null>(null);
  useEffect(() => {
    if (isTauriRuntime()) return;
    void askPersistentStorage().then(setPersisted);
  }, []);
  const nav = typeof navigator === 'undefined' ? null : navigator;
  const facts: StorageFacts = {
    desktopShell: isTauriRuntime(),
    ios: nav ? detectIos(nav.userAgent, nav.platform, nav.maxTouchPoints) : false,
    standalone:
      typeof window !== 'undefined' &&
      (window.matchMedia?.('(display-mode: standalone)').matches ||
        (nav as (Navigator & { standalone?: boolean }) | null)?.standalone === true),
    persisted,
  };
  return { warning: storageWarning(facts), persisted };
}

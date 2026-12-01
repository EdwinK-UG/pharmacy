import { useCallback, useEffect, useRef, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';

export interface ServiceWorkerState {
  /** True when running inside Tauri (bundled local assets) or when a PWA SW controls the page. */
  offlineReady: boolean;
  /** True when running inside the Tauri desktop shell. */
  isTauri: boolean;
  /** True when a newer PWA service worker is waiting to activate at an idle moment. */
  updateAvailable: boolean;
  /** Applies a waiting service worker update only when the app is idle (never mid-sale). */
  applyUpdateIfIdle: () => void;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function useServiceWorker(isIdle: boolean): ServiceWorkerState {
  const isTauri = isTauriRuntime();
  const [offlineReady, setOfflineReady] = useState<boolean>(
    () =>
      isTauri || (typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller)),
  );
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const updateFnRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    // Do not register a service worker inside Tauri: assets are bundled locally and a SW can
    // serve stale assets after an installer update (ADR-001).
    if (isTauri || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    const syncControllerState = () => {
      setOfflineReady(Boolean(navigator.serviceWorker.controller));
    };

    navigator.serviceWorker.addEventListener('controllerchange', syncControllerState);

    const updateSW = registerSW({
      immediate: true,
      onOfflineReady() {
        syncControllerState();
      },
      onNeedRefresh() {
        setUpdateAvailable(true);
      },
      onRegisteredSW() {
        void navigator.serviceWorker.ready.then(() => {
          syncControllerState();
        });
      },
    });

    updateFnRef.current = updateSW;

    void navigator.serviceWorker.ready.then(() => {
      syncControllerState();
    });

    return () => {
      navigator.serviceWorker.removeEventListener('controllerchange', syncControllerState);
    };
  }, [isTauri]);

  const applyUpdateIfIdle = useCallback(() => {
    // PLAN §13: PWA service-worker updates take effect at the next idle moment, never mid-sale.
    if (isTauri || !isIdle || !updateAvailable || !updateFnRef.current) {
      return;
    }
    void updateFnRef.current(true);
  }, [isTauri, isIdle, updateAvailable]);

  return { offlineReady, isTauri, updateAvailable, applyUpdateIfIdle };
}

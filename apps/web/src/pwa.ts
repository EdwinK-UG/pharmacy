import { useCallback, useEffect, useRef, useState } from 'react';
import { registerSW } from 'virtual:pwa-register';

export interface ServiceWorkerState {
  /** True only when an active service worker is controlling the page. */
  swActive: boolean;
  /** True when a newer service worker is waiting to activate at an idle moment. */
  updateAvailable: boolean;
  /** Applies a waiting service worker update only when the app is idle (never mid-sale). */
  applyUpdateIfIdle: () => void;
}

export function useServiceWorker(isIdle: boolean): ServiceWorkerState {
  const [swActive, setSwActive] = useState<boolean>(
    () => typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller),
  );
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const updateFnRef = useRef<((reloadPage?: boolean) => Promise<void>) | null>(null);

  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }

    const syncControllerState = () => {
      setSwActive(Boolean(navigator.serviceWorker.controller));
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
  }, []);

  const applyUpdateIfIdle = useCallback(() => {
    // PLAN §13: PWA service-worker updates take effect at the next idle moment, never mid-sale.
    if (!isIdle || !updateAvailable || !updateFnRef.current) {
      return;
    }
    void updateFnRef.current(true);
  }, [isIdle, updateAvailable]);

  return { swActive, updateAvailable, applyUpdateIfIdle };
}

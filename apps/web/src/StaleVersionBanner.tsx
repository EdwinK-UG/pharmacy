import { useSyncExternalStore } from 'react';
import { Banner, Button } from './ui/components.js';
import {
  hasUnsavedWork,
  reloadOntoNewVersion,
  staleVersionState,
  subscribeStaleVersion,
  type StaleVersionState,
} from './stale-version.js';

/** What the notice says, by why the till did not move onto the new version by itself. */
function staleVersionText(state: StaleVersionState): string | null {
  switch (state) {
    case 'unsaved-work':
      return 'A newer version of DawaTill is on this site, and part of this screen could not load. Finish or save what you are doing, then press Reload.';
    case 'offline':
      return 'Part of this screen could not load: it belongs to a newer version of DawaTill. Selling still works. Connect to the internet, then press Reload.';
    case 'already-tried':
      return 'Part of this screen still could not load after DawaTill updated. Press Reload to try again; if it keeps happening, tell your DawaTill contact.';
    case 'unreachable':
      return 'Part of this screen could not be downloaded. Check the internet connection, then press Reload.';
    case 'reloading':
      return null;
  }
}

/**
 * Shown when a screen's code could not load and the till did not reload by itself (stale-version.ts).
 * Reload asks before it throws away unsaved work.
 */
export function StaleVersionBanner() {
  const state = useSyncExternalStore(subscribeStaleVersion, staleVersionState, () => null);
  if (state === null) return null;
  const text = staleVersionText(state);
  if (text === null) return null;
  const reload = () => {
    if (
      hasUnsavedWork() &&
      !window.confirm('Reload now? Anything not yet saved on this screen will be lost.')
    ) {
      return;
    }
    void reloadOntoNewVersion();
  };
  return (
    <Banner tone="low" role="status" data-testid="stale-version-banner">
      <span>{text}</span>
      <Button size="sm" className="ml-2" data-testid="stale-version-reload" onClick={reload}>
        Reload
      </Button>
    </Banner>
  );
}

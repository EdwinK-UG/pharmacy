import { useSyncExternalStore } from 'react';
import { getActiveTenantIdentity } from '../licence/store.js';
import { loadCloudIdentity } from '../reading/identity.js';
import { isTauriRuntime } from '../pwa.js';
import { phoneHub } from './hub.js';
import { PcLink, type LinkState, type SocketLike } from './pc-link.js';
import { phoneLinkBase, PRODUCTION_APP_ORIGIN, STAGING_APP_ORIGIN } from './mode.js';
import { relayBaseUrl } from './relay-url.js';

let link: PcLink | null = null;

/** The one phone link of this PC page: it survives moving between screens. */
export function getPcLink(): PcLink {
  link ??= new PcLink({
    fetch: (...a) => fetch(...a),
    makeSocket:
      typeof WebSocket === 'undefined'
        ? null
        : (url) => new WebSocket(url) as unknown as SocketLike,
    baseUrl: relayBaseUrl(),
    appBase: phoneLinkBase(
      window.location.origin,
      isTauriRuntime(),
      __DAWA_TEST_MODE__ ? STAGING_APP_ORIGIN : PRODUCTION_APP_ORIGIN,
    ),
    now: () => Date.now(),
    identity: loadCloudIdentity,
    pharmacyName: () => getActiveTenantIdentity().tradingName,
    storage: (() => {
      try {
        return window.sessionStorage;
      } catch {
        return null;
      }
    })(),
    onItem: (item) => phoneHub.deliver(item),
  });
  return link;
}

export function usePcLinkState(): LinkState {
  const l = getPcLink();
  return useSyncExternalStore(l.subscribe, l.getState, l.getState);
}

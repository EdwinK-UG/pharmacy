import type { RemoteOpsSummary } from '@dawa/sync';
import { getAppLedger } from '../db/client.js';
import { notifyRemoteChanges } from '../sync/service.js';
import { createWorkerSearchPort, PosCatalogueStore } from './catalogue.js';

let appStore: PosCatalogueStore | null = null;

/** The one catalogue of this tab. Created on first use; opens the ledger through `getAppLedger`. */
export function getPosCatalogue(): PosCatalogueStore {
  if (!appStore) {
    appStore = new PosCatalogueStore({
      getDb: async () => (await getAppLedger()).db,
      createSearch: createWorkerSearchPort,
    });
    if (__DAWA_ENABLE_SPIKES__ && typeof window !== 'undefined') installTestHooks(appStore);
  }
  return appStore;
}

/**
 * Test builds only (the bundler drops this from production): how many full loads the Sell
 * catalogue made, and a way to send the app's "other devices' changes arrived" notice exactly as a
 * sync pull does, for the measurements and tests of review R3-M4.
 */
function installTestHooks(store: PosCatalogueStore): void {
  (
    window as unknown as {
      __DAWA_TEST_POS_STORE__?: {
        fullLoads: () => number;
        remoteChange: (change: RemoteOpsSummary | null) => void;
        productIdOfBarcode: (code: string) => string | null;
        remoteEditOwed: () => boolean;
      };
    }
  ).__DAWA_TEST_POS_STORE__ = {
    fullLoads: () => store.fullLoads,
    remoteChange: (change) => notifyRemoteChanges(change),
    productIdOfBarcode: (code) => store.snapshot().barcodeToProductId.get(code) ?? null,
    remoteEditOwed: () => store.remoteEditOwed,
  };
}

/**
 * Begins loading the catalogue and building the search index in the background. Called once the
 * first screen is up (`background/startup.ts`), so the work overlaps with the PIN entry. Resolves
 * when the load has finished, failed or not.
 */
export function startPosCatalogue(): Promise<void> {
  return getPosCatalogue()
    .ensureLoaded()
    .then(
      () => undefined,
      () => undefined,
    );
}

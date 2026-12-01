import { getAppLedger } from '../db/client.js';
import { createWorkerSearchPort, PosCatalogueStore } from './catalogue.js';

let appStore: PosCatalogueStore | null = null;

/** The one catalogue of this tab. Created on first use; opens the ledger through `getAppLedger`. */
export function getPosCatalogue(): PosCatalogueStore {
  appStore ??= new PosCatalogueStore({
    getDb: async () => (await getAppLedger()).db,
    createSearch: createWorkerSearchPort,
  });
  return appStore;
}

/**
 * Begins loading the catalogue and building the search index in the background. Called as soon as
 * the ledger is usable (the sign-in screen), so the work overlaps with the PIN entry.
 */
export function startPosCatalogue(): void {
  void getPosCatalogue()
    .ensureLoaded()
    .catch(() => undefined);
}

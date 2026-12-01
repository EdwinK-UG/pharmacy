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

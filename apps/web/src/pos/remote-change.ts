import type { RemoteOpsSummary } from '@dawa/sync';

/**
 * What other devices' changes mean for the Sell catalogue (review R3-M4):
 *  - `catalogue`: what the till shows besides stock changed (a product, a unit or its price, a
 *    barcode, a generic), or it is not known what changed (a replay rebuilt everything): a full
 *    load is owed, made when no cart is open;
 *  - `stock`: the ops name products or batches (a sale, a receipt, a count, a status change): only
 *    those products are read again;
 *  - `none`: nothing the till shows (a patient, a user, a shift, an alert).
 */
export type RemoteCatalogueEffect = 'catalogue' | 'stock' | 'none';

/** Op types that change the catalogue itself, not only stock (`ledger.*`: a restore, a start-over). */
const CATALOGUE_OPS = /^(product\w*|generic|ledger)\./;

export function remoteCatalogueEffect(change: RemoteOpsSummary | null): RemoteCatalogueEffect {
  if (!change) return 'catalogue';
  if (change.opTypes.some((t) => CATALOGUE_OPS.test(t))) return 'catalogue';
  if (change.productIds.length > 0 || change.batchIds.length > 0) return 'stock';
  return 'none';
}

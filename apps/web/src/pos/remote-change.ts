import type { RemoteOpsSummary } from '@dawa/sync';

/**
 * What other devices' changes mean for the Sell catalogue (review R3-M4):
 *  - `catalogue`: what the till shows besides stock may have changed (a product, a unit or its
 *    price, a barcode, a generic, a goods receipt that can set a new sell price), or the change
 *    cannot be told precisely (an op that moves stock without naming it, a replay, an op type this
 *    list does not know): a full load is owed, made when no cart is open;
 *  - `stock`: only ops that move stock AND name every product or batch they move: only those
 *    products are read again;
 *  - `none`: only ops that touch nothing the till shows (a patient, a user, a shift, an alert).
 *
 * A stale price or stock figure at the counter is worse than a reload, so anything not known to
 * be stock-only or nothing is a catalogue edit (review of #185).
 */
export type RemoteCatalogueEffect = 'catalogue' | 'stock' | 'none';

/**
 * Ops that move stock and whose payload names the product or batch of every movement, so reading
 * those products again is exact. NOT here: `grn.posted` (a line can set a new sell price),
 * `opening_stock.voided` (names only its count entry), `wholesale.return_posted` (names its
 * original lines and a quarantine batch, not the products).
 */
const STOCK_ONLY_OPS = new Set([
  'sale.completed',
  'sale.voided',
  'sale.refunded',
  'stock.moved',
  'batch.received',
  'batch.status_changed',
  'opening_stock.counted',
  'wholesale.invoice_issued',
]);

/** Ops that change nothing the Sell catalogue shows (no product, unit, price, barcode or stock). */
const NOTHING_FOR_THE_TILL = new RegExp(
  '^(' +
    [
      'alert',
      'alert_rule',
      'backup',
      'customer',
      'duty',
      'eula',
      'expiry',
      'guided_sale',
      'licence',
      'notification_pref',
      'opening_section',
      'outbox',
      'patient',
      'price_list',
      'price_list_item',
      'receipt',
      'role',
      'setting',
      'shift',
      'supplier',
      'sync',
      'user',
      'voice_sale',
    ].join('|') +
    ')\\.|^(prescription\\.(recorded|items_matched|dispensed)|wholesale\\.(payment_received|signed_order_received))$',
);

export function remoteCatalogueEffect(change: RemoteOpsSummary | null): RemoteCatalogueEffect {
  if (!change) return 'catalogue';
  let stock = false;
  for (const t of change.opTypes) {
    if (NOTHING_FOR_THE_TILL.test(t)) continue;
    if (!STOCK_ONLY_OPS.has(t)) return 'catalogue';
    stock = true;
  }
  if (!stock) return 'none';
  // A stock op that names nothing cannot be read again precisely.
  return change.productIds.length > 0 || change.batchIds.length > 0 ? 'stock' : 'catalogue';
}

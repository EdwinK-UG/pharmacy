import type { LedgerDatabase } from '@dawa/db';
import type { Kysely, Transaction } from 'kysely';
import type { LedgerOpPayloadMap } from './ops.js';
import { NO_EXPIRY_DATE } from './product-kind.js';

/**
 * Removing, discontinuing and reactivating a product (P1c).
 *
 * The ledger is append-only and stock comes only from movements, so a product is never deleted from
 * the database. Instead one of three ops sets its `lifecycle`:
 *  - `product.removed`: only for a product that never had any history. It drops out of search, Sell,
 *    Receive matching, counts and reports. The op stays in the ledger and the hash chain is intact.
 *  - `product.discontinued`: for a product with history. Hidden from search, Sell, Receive matching
 *    and new counts, but its history and reports are untouched, and it can be reactivated.
 *  - `product.reactivated`: puts a discontinued product back.
 * Both of the first two set `products.active = 0`, which every list and search already respects.
 */

type Trx = Transaction<LedgerDatabase>;
type Db = Kysely<LedgerDatabase> | Trx;

export type ProductLifecycle = 'active' | 'discontinued' | 'removed';

export class ProductLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProductLifecycleError';
  }
}

/**
 * Every projection table that records something that HAPPENED to a product. A product with a row in
 * any of them has history and can only be discontinued. (A test checks this list against the schema,
 * so a new table with a `product_id` cannot be forgotten.)
 */
export const PRODUCT_HISTORY_TABLES = [
  'batches',
  'stock_movements',
  'unallocated_stock_movements',
  'sale_lines',
  'grn_lines',
  'credit_note_lines',
  'opening_count_entries',
  // A prescription line the pharmacist matched to this product (PT1 part B).
  'prescription_items',
] as const;

/** `product_id` tables that are catalogue set-up, not history (they go with the product). */
export const PRODUCT_SETUP_TABLES = [
  'product_units',
  'product_barcodes',
  'supplier_aliases',
  'price_list_items',
  'alerts',
  'stock_levels',
] as const;

export interface ProductHistory {
  /** Rows per history table, only the non-zero ones. */
  tables: Record<string, number>;
  hasHistory: boolean;
}

export async function productHistory(db: Db, productId: string): Promise<ProductHistory> {
  const tables: Record<string, number> = {};
  for (const t of PRODUCT_HISTORY_TABLES) {
    const row = await db
      .selectFrom(t)
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('product_id', '=', productId)
      .executeTakeFirst();
    const n = Number(row?.n ?? 0);
    if (n > 0) tables[t] = n;
  }
  return { tables, hasHistory: Object.keys(tables).length > 0 };
}

/** Stock on hand across all batches, in base units (a negative balance counts as it is). */
export async function stockOnHandBase(db: Db, productId: string): Promise<number> {
  const row = await db
    .selectFrom('stock_levels')
    .select((eb) => eb.fn.sum<number>('qty_base').as('qty'))
    .where('product_id', '=', productId)
    .executeTakeFirst();
  return Number(row?.qty ?? 0);
}

/** Base units on hand in batches that have no expiry date (9999-12-31). */
export async function noExpiryStockBase(db: Db, productId: string): Promise<number> {
  const row = await db
    .selectFrom('stock_levels as s')
    .innerJoin('batches as b', 'b.id', 's.batch_id')
    .select((eb) => eb.fn.sum<number>('s.qty_base').as('qty'))
    .where('s.product_id', '=', productId)
    .where('b.expiry_date', '=', NO_EXPIRY_DATE)
    .where('s.qty_base', '>', 0)
    .executeTakeFirst();
  return Number(row?.qty ?? 0);
}

/** Checks a remove / discontinue / reactivate command (command bus). */
export async function guardProductLifecycle(
  trx: Trx,
  type: 'product.removed' | 'product.discontinued' | 'product.reactivated',
  p: { productId: string },
): Promise<void> {
  const product = await trx
    .selectFrom('products')
    .select(['id', 'brand_name', 'lifecycle'])
    .where('id', '=', p.productId)
    .executeTakeFirst();
  if (!product) throw new ProductLifecycleError(`Unknown product ${p.productId}`);
  const name = product.brand_name;
  if (product.lifecycle === 'removed') {
    throw new ProductLifecycleError(`${name} has already been removed and cannot be changed`);
  }
  if (type === 'product.reactivated') {
    if (product.lifecycle !== 'discontinued') {
      throw new ProductLifecycleError(`${name} is not discontinued`);
    }
    return;
  }
  if (product.lifecycle === 'discontinued') {
    throw new ProductLifecycleError(`${name} is already discontinued`);
  }
  const history = await productHistory(trx, p.productId);
  if (type === 'product.removed' && history.hasHistory) {
    throw new ProductLifecycleError(
      `${name} has history (${Object.keys(history.tables).join(', ')}), so it cannot be removed. Discontinue it instead: its history and reports stay intact.`,
    );
  }
  if (type === 'product.discontinued' && !history.hasHistory) {
    throw new ProductLifecycleError(
      `${name} has no history, so remove it instead of discontinuing it`,
    );
  }
}

/**
 * Editing the kind of an existing product: a medicine always needs a real expiry, so a product that
 * holds stock with no expiry cannot become a medicine until that stock is gone.
 */
export async function guardProductKindChange(
  trx: Trx,
  p: LedgerOpPayloadMap['product.upserted'],
): Promise<void> {
  const state = await trx
    .selectFrom('products')
    .select(['brand_name', 'lifecycle'])
    .where('id', '=', p.productId)
    .executeTakeFirst();
  if (state?.lifecycle === 'removed') {
    throw new ProductLifecycleError(`${state.brand_name} was removed and cannot be edited`);
  }
  if (p.fields.kind !== 'medicine') return;
  const product = await trx
    .selectFrom('products')
    .select(['kind', 'brand_name'])
    .where('id', '=', p.productId)
    .executeTakeFirst();
  if (!product || product.kind === 'medicine') return;
  const qty = await noExpiryStockBase(trx, p.productId);
  if (qty > 0) {
    throw new ProductLifecycleError(
      `${product.brand_name} cannot become a medicine while it has stock with no expiry date (${String(qty)} on hand). A medicine always needs an expiry. Sell, adjust or write off that stock first, or keep it as it is.`,
    );
  }
}

/** Selling, receiving or counting a discontinued or removed product is refused. */
export async function guardProductsActive(
  trx: Trx,
  productIds: readonly string[],
  what: string,
): Promise<void> {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) return;
  const rows = await trx
    .selectFrom('products')
    .select(['id', 'brand_name', 'lifecycle'])
    .where('id', 'in', ids)
    .where('lifecycle', '<>', 'active')
    .execute();
  const bad = rows[0];
  if (!bad) return;
  throw new ProductLifecycleError(
    bad.lifecycle === 'removed'
      ? `${what}: ${bad.brand_name} was removed from the catalogue`
      : `${what}: ${bad.brand_name} is a discontinued product. Reactivate it on the Products screen first.`,
  );
}

/** Barcode, unit and supplier-alias ops cannot attach anything to a product that was removed. */
export async function guardProductNotRemoved(
  trx: Trx,
  productId: string,
  what: string,
): Promise<void> {
  const row = await trx
    .selectFrom('products')
    .select(['brand_name', 'lifecycle'])
    .where('id', '=', productId)
    .executeTakeFirst();
  if (row?.lifecycle === 'removed') {
    throw new ProductLifecycleError(`${what}: ${row.brand_name} was removed from the catalogue`);
  }
}

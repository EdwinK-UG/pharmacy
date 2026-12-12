import {
  baseQty,
  checkBatchSellable,
  ugx,
  type BatchCandidate,
  type BatchStatus,
  type OrderProductInput,
  type PriceBreak,
} from '@dawa/core';
import type { CustomersTable } from '@dawa/db';
import { getAppLedger } from '../db/client.js';
import { barcodeFromScan } from '../products/scan-code.js';

export interface WsProduct extends OrderProductInput {
  genericName: string;
  strengthLabel: string;
  dosageForm: string;
  haystack: string;
  sellableBase: number;
  /** The product's barcodes, so a scanner on the desk's search box finds it (review R4-S4). */
  barcodes: readonly string[];
}

export type WsCustomer = CustomersTable;

/**
 * Batches that hold stock, with their level: the only ones an invoice can take from. Empty and
 * historical batches were read too, with every column: 21 MB of rows on a 20,000-product ledger,
 * after every invoice and every sync (review R4-P5).
 */
async function loadStockedBatches(): Promise<Map<string, BatchCandidate[]>> {
  const { db } = await getAppLedger();
  const rows = await db
    .selectFrom('batches as b')
    .innerJoin('stock_levels as s', 's.batch_id', 'b.id')
    .select([
      'b.id',
      'b.product_id',
      'b.batch_no',
      'b.expiry_date',
      'b.status',
      'b.cost_per_base_unit',
      's.qty_base',
    ])
    .where('s.qty_base', '>', 0)
    .execute();
  const byProduct = new Map<string, BatchCandidate[]>();
  for (const b of rows) {
    const list = byProduct.get(b.product_id) ?? [];
    list.push({
      id: b.id,
      productId: b.product_id,
      batchNo: b.batch_no,
      expiryDate: b.expiry_date,
      status: b.status as BatchStatus,
      qtyBase: baseQty(b.qty_base),
      costPerBaseUnit: ugx(b.cost_per_base_unit),
    });
    byProduct.set(b.product_id, list);
  }
  return byProduct;
}

function sellableOf(batches: readonly BatchCandidate[], todayIso: string): number {
  return batches
    .filter((b) => checkBatchSellable(b, todayIso).sellable)
    .reduce((acc, b) => acc + (b.qtyBase as number), 0);
}

/** Loads every active product with its units and stocked batches (stock from the movement projection). */
export async function loadWholesaleCatalogue(todayIso: string): Promise<WsProduct[]> {
  const { db } = await getAppLedger();
  // Only the columns the desk reads (review R4-P5): the rows cross from the SQLite worker by copy.
  const [products, generics, units, barcodeRows, batchesByProduct] = await Promise.all([
    db
      .selectFrom('products')
      .select([
        'id',
        'brand_name',
        'generic_id',
        'strength_value',
        'strength_unit',
        'dosage_form',
        'reg_class',
      ])
      .where('active', '=', 1)
      .execute(),
    db.selectFrom('generics').select(['id', 'inn_name', 'synonyms']).execute(),
    db
      .selectFrom('product_units')
      .select(['product_id', 'level', 'name', 'base_qty', 'sell_price', 'splittable'])
      .execute(),
    db.selectFrom('product_barcodes').select(['code', 'product_id']).execute(),
    loadStockedBatches(),
  ]);
  const genericById = new Map(generics.map((g) => [g.id, g]));
  const barcodesByProduct = new Map<string, string[]>();
  for (const b of barcodeRows) {
    const list = barcodesByProduct.get(b.product_id) ?? [];
    list.push(b.code);
    barcodesByProduct.set(b.product_id, list);
  }

  const unitsByProduct = new Map<string, WsProduct['units'][number][]>();
  for (const u of units) {
    const list = unitsByProduct.get(u.product_id) ?? [];
    list.push({
      level: u.level,
      name: u.name,
      baseQty: u.base_qty,
      sellPriceUgx: u.sell_price,
      splittable: u.splittable === 1,
    });
    unitsByProduct.set(u.product_id, list);
  }

  return products.map((p) => {
    const g = p.generic_id ? genericById.get(p.generic_id) : undefined;
    const pUnits = (unitsByProduct.get(p.id) ?? []).sort((a, b) => b.baseQty - a.baseQty);
    const pBatches = batchesByProduct.get(p.id) ?? [];
    const strengthLabel = p.strength_value
      ? `${p.strength_value} ${p.strength_unit ?? ''}`.trim()
      : '';
    const synonyms = g ? (JSON.parse(g.synonyms) as string[]) : [];
    return {
      id: p.id,
      brandName: p.brand_name,
      regClass: p.reg_class,
      units: pUnits,
      batches: pBatches,
      priceBreaks: [],
      genericName: g?.inn_name ?? '',
      strengthLabel,
      dosageForm: p.dosage_form ?? '',
      sellableBase: sellableOf(pBatches, todayIso),
      barcodes: barcodesByProduct.get(p.id) ?? [],
      haystack: [p.brand_name, g?.inn_name ?? '', ...synonyms, strengthLabel, p.dosage_form ?? '']
        .join(' ')
        .toLowerCase(),
    };
  });
}

/**
 * After a change that only moved stock (an invoice, a return, another device's sale): only the
 * stocked batches are read again; names, units and prices are kept (review R4-P5).
 */
export async function reloadWholesaleStock(
  products: readonly WsProduct[],
  todayIso: string,
): Promise<WsProduct[]> {
  const batchesByProduct = await loadStockedBatches();
  return products.map((p) => {
    const batches = batchesByProduct.get(p.id) ?? [];
    return { ...p, batches, sellableBase: sellableOf(batches, todayIso) };
  });
}

const barcodeIndexes = new WeakMap<readonly WsProduct[], Map<string, WsProduct[]>>();

/**
 * The products a scanned code belongs to (a GS1 pack code is read down to its GTIN, as on the
 * Products screen). Usually one; empty when no product has that barcode.
 */
export function productsByBarcode(products: readonly WsProduct[], scanned: string): WsProduct[] {
  const code = barcodeFromScan(scanned);
  if (!code) return [];
  let index = barcodeIndexes.get(products);
  if (!index) {
    index = new Map();
    for (const p of products) {
      for (const bc of p.barcodes) {
        const list = index.get(bc) ?? [];
        list.push(p);
        index.set(bc, list);
      }
    }
    barcodeIndexes.set(products, index);
  }
  return index.get(code) ?? [];
}

/**
 * Simple all-terms substring search (wholesale desk; the 20k retail search lives in the POS worker).
 * A whole barcode, typed or from a USB scanner, finds its product first (review R4-S4).
 */
export function searchProducts(
  products: readonly WsProduct[],
  query: string,
  limit = 8,
): WsProduct[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
  if (terms.length === 1) {
    const scanned = productsByBarcode(products, query);
    if (scanned.length > 0) return scanned.slice(0, limit);
  }
  const hits: { p: WsProduct; score: number }[] = [];
  for (const p of products) {
    if (!terms.every((t) => p.haystack.includes(t))) continue;
    const brand = p.brandName.toLowerCase();
    const score =
      (brand.startsWith(terms[0] ?? '') ? 0 : 2) +
      (p.sellableBase > 0 ? 0 : 5) +
      brand.length / 100;
    hits.push({ p, score });
  }
  return hits
    .sort((a, b) => a.score - b.score)
    .slice(0, limit)
    .map((h) => h.p);
}

export async function loadCustomers(): Promise<WsCustomer[]> {
  const { db } = await getAppLedger();
  return db
    .selectFrom('customers')
    .selectAll()
    .where('active', '=', 1)
    .orderBy('name', 'asc')
    .execute();
}

export async function loadPriceBreaks(
  priceListId: string | null,
): Promise<Map<string, PriceBreak[]>> {
  const map = new Map<string, PriceBreak[]>();
  if (!priceListId) return map;
  const { db } = await getAppLedger();
  const rows = await db
    .selectFrom('price_list_items')
    .selectAll()
    .where('price_list_id', '=', priceListId)
    .execute();
  for (const r of rows) {
    const list = map.get(r.product_id) ?? [];
    list.push({ unitLevel: r.unit_level, minQty: r.min_qty, priceUgx: r.price });
    map.set(r.product_id, list);
  }
  return map;
}

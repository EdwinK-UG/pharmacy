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

export interface WsProduct extends OrderProductInput {
  genericName: string;
  strengthLabel: string;
  dosageForm: string;
  haystack: string;
  sellableBase: number;
}

export type WsCustomer = CustomersTable;

/** Loads every active product with its units and batches (stock from the movement projection). */
export async function loadWholesaleCatalogue(todayIso: string): Promise<WsProduct[]> {
  const { db } = await getAppLedger();
  const [products, generics, units, batches, levels] = await Promise.all([
    db.selectFrom('products').selectAll().where('active', '=', 1).execute(),
    db.selectFrom('generics').selectAll().execute(),
    db.selectFrom('product_units').selectAll().execute(),
    db.selectFrom('batches').selectAll().execute(),
    db.selectFrom('stock_levels').selectAll().execute(),
  ]);
  const genericById = new Map(generics.map((g) => [g.id, g]));
  const stockByBatch = new Map(levels.map((l) => [l.batch_id, l.qty_base]));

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
  const batchesByProduct = new Map<string, BatchCandidate[]>();
  for (const b of batches) {
    const list = batchesByProduct.get(b.product_id) ?? [];
    list.push({
      id: b.id,
      productId: b.product_id,
      batchNo: b.batch_no,
      expiryDate: b.expiry_date,
      status: b.status as BatchStatus,
      qtyBase: baseQty(stockByBatch.get(b.id) ?? 0),
      costPerBaseUnit: ugx(b.cost_per_base_unit),
    });
    batchesByProduct.set(b.product_id, list);
  }

  return products.map((p) => {
    const g = p.generic_id ? genericById.get(p.generic_id) : undefined;
    const pUnits = (unitsByProduct.get(p.id) ?? []).sort((a, b) => b.baseQty - a.baseQty);
    const pBatches = batchesByProduct.get(p.id) ?? [];
    const sellableBase = pBatches
      .filter((b) => checkBatchSellable(b, todayIso).sellable)
      .reduce((acc, b) => acc + (b.qtyBase as number), 0);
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
      sellableBase,
      haystack: [p.brand_name, g?.inn_name ?? '', ...synonyms, strengthLabel, p.dosage_form ?? '']
        .join(' ')
        .toLowerCase(),
    };
  });
}

/** Simple all-terms substring search (wholesale desk; the 20k retail search lives in the POS worker). */
export function searchProducts(
  products: readonly WsProduct[],
  query: string,
  limit = 8,
): WsProduct[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];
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

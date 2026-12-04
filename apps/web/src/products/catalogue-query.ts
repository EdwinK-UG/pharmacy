import {
  isInternalBarcode,
  isNonMedicine,
  PRODUCT_KIND_LABELS,
  type ProductKind,
} from '@dawa/core';
import { getAppLedger } from '../db/client.js';
import { barcodeFromScan } from './scan-code.js';

export interface ProductListItem {
  id: string;
  brandName: string;
  genericName: string | null;
  strengthLabel: string;
  dosageForm: string;
  regClass: string;
  packPriceUgx: number;
  barcode: string | null;
  /** The barcode is one of this shop's own (EAN-13 starting 20 to 29), not the manufacturer's. */
  inStoreBarcode: boolean;
  /** Total on hand, in base units (tablets, ml ...). */
  onHandBase: number;
  /** `active`, or `discontinued` (only listed when "Show discontinued" is on). */
  lifecycle: 'active' | 'discontinued';
}

/**
 * The Products list: active products (and the discontinued ones on request), newest names first by brand, 50 at a time. A search matches the
 * brand name, the generic (INN) name or an exact barcode (any unit), so a scanned pack finds its row.
 */
export async function searchProducts(
  query: string,
  limit = 50,
  options: { includeDiscontinued?: boolean } = {},
): Promise<ProductListItem[]> {
  const q = query.trim();
  // A scanned pack finds its product by barcode: a GS1 string is reduced to its GTIN first.
  const code = barcodeFromScan(q);
  const { db } = await getAppLedger();
  // A removed product is never listed; a discontinued one only when asked for.
  let sel = db.selectFrom('products').selectAll();
  sel = options.includeDiscontinued
    ? sel.where('lifecycle', '<>', 'removed')
    : sel.where('active', '=', 1);
  if (q) {
    // A literal, case-insensitive substring match (instr), not LIKE: "50%" or "a_b" must match as typed.
    const needle = q.toLowerCase();
    sel = sel.where((eb) =>
      eb.or([
        eb(eb.fn('instr', [eb.fn('lower', [eb.ref('brand_name')]), eb.val(needle)]), '>', 0),
        eb(
          'generic_id',
          'in',
          eb
            .selectFrom('generics')
            .select('id')
            .where((g) =>
              g(g.fn('instr', [g.fn('lower', [g.ref('inn_name')]), g.val(needle)]), '>', 0),
            ),
        ),
        eb(
          'id',
          'in',
          eb.selectFrom('product_barcodes').select('product_id').where('code', '=', code),
        ),
        eb(
          'id',
          'in',
          eb.selectFrom('product_units').select('product_id').where('barcode', '=', code),
        ),
      ]),
    );
  }
  const products = await sel.orderBy('brand_name', 'asc').limit(limit).execute();
  if (products.length === 0) return [];

  const ids = products.map((p) => p.id);
  const genericIds = [
    ...new Set(products.map((p) => p.generic_id).filter((id): id is string => id !== null)),
  ];
  const [units, barcodes, generics, stock] = await Promise.all([
    db.selectFrom('product_units').selectAll().where('product_id', 'in', ids).execute(),
    db.selectFrom('product_barcodes').selectAll().where('product_id', 'in', ids).execute(),
    genericIds.length > 0
      ? db.selectFrom('generics').selectAll().where('id', 'in', genericIds).execute()
      : Promise.resolve([]),
    db
      .selectFrom('stock_levels')
      .select(['product_id', (eb) => eb.fn.sum<number>('qty_base').as('qty')])
      .where('product_id', 'in', ids)
      .groupBy('product_id')
      .execute(),
  ]);
  const genericById = new Map(generics.map((g) => [g.id, g.inn_name]));
  const onHand = new Map(stock.map((s) => [s.product_id, Number(s.qty)]));
  // Who holds each code. A unit's own barcode field is only a fallback for display: when another
  // product holds that code (two devices gave it to two products, ADR-025), this one has none.
  const holderOf = new Map(barcodes.map((b) => [b.code, b.product_id]));
  return products.map((p) => {
    const primary = units
      .filter((u) => u.product_id === p.id)
      .sort((a, b) => b.base_qty - a.base_qty)[0];
    const mine = barcodes.filter((b) => b.product_id === p.id);
    // A manufacturer's code is the one to show; the shop's own only when it is all there is.
    const bc = mine.find((b) => !isInternalBarcode(b.code)) ?? mine[0];
    const unitCode =
      primary?.barcode && (holderOf.get(primary.barcode) ?? p.id) === p.id ? primary.barcode : null;
    const code = bc?.code ?? unitCode;
    return {
      id: p.id,
      brandName: p.brand_name,
      genericName: p.generic_id ? (genericById.get(p.generic_id) ?? null) : null,
      strengthLabel: p.strength_value ? `${p.strength_value} ${p.strength_unit ?? ''}`.trim() : '',
      dosageForm: isNonMedicine(p.kind)
        ? PRODUCT_KIND_LABELS[p.kind as ProductKind]
        : (p.dosage_form ?? 'tablet'),
      regClass: p.reg_class,
      packPriceUgx: primary?.sell_price ?? 0,
      barcode: code,
      inStoreBarcode: code !== null && isInternalBarcode(code),
      onHandBase: onHand.get(p.id) ?? 0,
      lifecycle: p.lifecycle === 'discontinued' ? 'discontinued' : 'active',
    };
  });
}

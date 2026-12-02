import {
  assignInternalBarcode,
  assignInternalBarcodesToAll,
  isInternalBarcode,
  isValidEan13,
  productsWithoutBarcode,
} from '@dawa/core';
import type { BarcodeStickerDoc, LabelSize, ScanBookEntry } from '@dawa/print';
import { getAppLedger } from '../db/client.js';
import { actorId } from '../auth/session.js';
import { testStamp } from '../test-build.js';
import type { LabelMode } from '../print/print-settings.js';

/**
 * In-store barcodes for products that arrive with none (P1): giving them out, and printing them as
 * shelf stickers or as the A4 scan book. The rules are in `@dawa/core` (the code, its check digit,
 * uniqueness) and `@dawa/print` (the drawing); this file only reads the catalogue and calls them.
 */

export interface BarcodeSummary {
  /** Active products with no barcode of any kind. */
  withoutBarcode: number;
  /** Active products that carry an in-store barcode. */
  inStore: number;
}

function ctxFor(deviceId: string) {
  return { tenantId: 'ten-local', branchId: 'br-main', deviceId, actorUserId: actorId() };
}

export async function barcodeSummary(): Promise<BarcodeSummary> {
  const { db } = await getAppLedger();
  const without = await productsWithoutBarcode(db);
  const codes = await db
    .selectFrom('product_barcodes as b')
    .innerJoin('products as p', 'p.id', 'b.product_id')
    .select(['b.code', 'b.product_id'])
    .where('p.active', '=', 1)
    .execute();
  const internal = new Set(codes.filter((c) => isInternalBarcode(c.code)).map((c) => c.product_id));
  return { withoutBarcode: without.length, inStore: internal.size };
}

/** Gives ONE product an in-store barcode. Returns the code. */
export async function makeBarcodeFor(productId: string): Promise<string> {
  const { bus, db, deviceId } = await getAppLedger();
  const units = await db
    .selectFrom('product_units')
    .select(['level', 'base_qty'])
    .where('product_id', '=', productId)
    .execute();
  const best = [...units].sort((a, b) => b.base_qty - a.base_qty)[0];
  if (!best) throw new Error('That product has no unit to put a barcode on');
  return assignInternalBarcode(bus, db, { id: productId, unitLevel: best.level }, ctxFor(deviceId));
}

/** Gives every product without a barcode one. Returns the product ids that got a code. */
export async function makeBarcodesForAll(
  onProgress?: (done: number, total: number) => void,
): Promise<string[]> {
  const { bus, db, deviceId } = await getAppLedger();
  const done = await assignInternalBarcodesToAll(bus, db, ctxFor(deviceId), {
    ...(onProgress ? { onProgress } : {}),
  });
  return done.map((d) => d.productId);
}

interface Row {
  id: string;
  name: string;
  detail: string | null;
  code: string;
}

/**
 * Products with a printable EAN-13 (in-store ones only, unless `all`), one row each: the in-store
 * code is preferred when a product has several. `onlyProducts` limits it (stickers for the products
 * just given a code).
 */
export async function printableBarcodes(options: {
  all?: boolean;
  onlyProducts?: readonly string[];
}): Promise<Row[]> {
  const { db } = await getAppLedger();
  const rows = await db
    .selectFrom('product_barcodes as b')
    .innerJoin('products as p', 'p.id', 'b.product_id')
    .leftJoin('generics as g', 'g.id', 'p.generic_id')
    .select([
      'b.code',
      'p.id as id',
      'p.brand_name',
      'p.strength_value',
      'p.strength_unit',
      'p.dosage_form',
      'g.inn_name',
    ])
    .where('p.active', '=', 1)
    .execute();
  const only = options.onlyProducts ? new Set(options.onlyProducts) : null;
  const byProduct = new Map<string, Row>();
  for (const r of rows) {
    if (only && !only.has(r.id)) continue;
    if (!isValidEan13(r.code)) continue;
    const internal = isInternalBarcode(r.code);
    if (!options.all && !internal) continue;
    const prev = byProduct.get(r.id);
    if (prev && (isInternalBarcode(prev.code) || !internal)) continue;
    const strength = r.strength_value
      ? ` ${r.strength_value}${r.strength_unit ? ` ${r.strength_unit}` : ''}`.trimEnd()
      : '';
    byProduct.set(r.id, {
      id: r.id,
      name: `${r.brand_name}${strength}`,
      detail: [r.dosage_form, r.inn_name].filter(Boolean).join(' · ') || null,
      code: r.code,
    });
  }
  return [...byProduct.values()];
}

export function toStickers(rows: readonly Row[]): BarcodeStickerDoc[] {
  const stamp = testStamp();
  return rows.map((r) => ({ name: r.name, detail: r.detail, code: r.code, stamp }));
}

export function toScanBook(rows: readonly Row[]): ScanBookEntry[] {
  return rows.map((r) => ({ name: r.name, detail: r.detail, code: r.code }));
}

/** The label size stickers print at: the label printer's size, else the 50 x 30 mm stock. */
export function stickerSize(mode: LabelMode): LabelSize {
  return mode === 'off' ? '50x30' : mode;
}

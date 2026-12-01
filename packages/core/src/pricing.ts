import { mulUgx, percentBpsUgx, ugx, type Ugx } from './money.js';

/**
 * Wholesale price lists with quantity breaks (PLAN §10.4). Integer UGX only.
 */

export interface PriceBreak {
  unitLevel: string;
  /** Minimum quantity in `unitLevel` units at which the price applies. */
  minQty: number;
  priceUgx: number;
}

export interface ResolvedUnitPrice {
  priceUgx: Ugx;
  source: 'price_list' | 'unit_default';
  /** The break that applied (NULL when the product's own unit price was used). */
  minQtyApplied: number | null;
}

/**
 * Picks the highest quantity break whose `minQty` is <= `qty` for the given unit level.
 * Falls back to the product's own selling price for that unit when no break applies.
 */
export function resolveUnitPrice(
  breaks: readonly PriceBreak[],
  unitLevel: string,
  qty: number,
  fallbackPriceUgx: number,
): ResolvedUnitPrice {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw new RangeError(`Quantity must be a positive integer, received: ${String(qty)}`);
  }
  let best: PriceBreak | null = null;
  for (const b of breaks) {
    if (b.unitLevel !== unitLevel || b.minQty > qty) continue;
    if (!best || b.minQty > best.minQty) best = b;
  }
  if (best) {
    return { priceUgx: ugx(best.priceUgx), source: 'price_list', minQtyApplied: best.minQty };
  }
  return { priceUgx: ugx(fallbackPriceUgx), source: 'unit_default', minQtyApplied: null };
}

/** Lowest unit price that still earns `marginPercent` over batch cost (integer half-up). */
export function minimumMarginPriceUgx(
  costPerBaseUnitUgx: number,
  unitBaseQty: number,
  marginPercent: number,
): Ugx {
  const cost = mulUgx(ugx(costPerBaseUnitUgx), unitBaseQty);
  if (marginPercent <= 0) return cost;
  return ugx((cost as number) + (percentBpsUgx(cost, marginPercent * 100) as number));
}

/**
 * Minimum-margin guard (Q07): true when the net unit price (after the line discount spread over
 * the quantity) is below cost + X%. A margin setting of 0 disables the guard.
 */
export function isBelowMinimumMargin(params: {
  unitPriceUgx: number;
  discountUgx: number;
  qty: number;
  costPerBaseUnitUgx: number;
  unitBaseQty: number;
  marginPercent: number;
}): boolean {
  if (params.marginPercent <= 0) return false;
  const floorPerUnit = minimumMarginPriceUgx(
    params.costPerBaseUnitUgx,
    params.unitBaseQty,
    params.marginPercent,
  ) as number;
  const netLine = params.unitPriceUgx * params.qty - params.discountUgx;
  return netLine < floorPerUnit * params.qty;
}

/** Adds whole calendar months to an ISO date, clamping to the last day of the target month. */
export function addMonthsIso(dateIso: string, months: number): string {
  const [yRaw, mRaw, dRaw] = dateIso.split('-').map(Number);
  if (!yRaw || !mRaw || !dRaw) throw new Error(`Invalid ISO date: ${dateIso}`);
  const total = yRaw * 12 + (mRaw - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const day = Math.min(dRaw, lastDay);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Minimum remaining shelf life for wholesale picking (PLAN §10.4, Q07). `minMonths = 0` disables
 * the guard. A batch qualifies when it expires on or after `asOf + minMonths`.
 */
export function meetsMinShelfLife(
  expiryDateIso: string,
  asOfDateIso: string,
  minMonths: number,
): boolean {
  if (minMonths <= 0) return true;
  return expiryDateIso >= addMonthsIso(asOfDateIso, minMonths);
}

/** The effective minimum: the customer's own value if set, else the global setting. */
export function effectiveMinShelfLifeMonths(
  customerMonths: number | null | undefined,
  globalMonths: number,
): number {
  return customerMonths ?? globalMonths;
}

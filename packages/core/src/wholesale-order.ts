import { computeRemainingBatches, type CartUnitSpec } from './cart-alloc.js';
import { selectFefoBatches, type BatchCandidate, type FefoAllocation } from './fefo.js';
import { divRoundHalfUpUgx, ugx } from './money.js';
import {
  isBelowMinimumMargin,
  meetsMinShelfLife,
  resolveUnitPrice,
  type PriceBreak,
} from './pricing.js';
import { assertUnitSplittable, baseQty } from './units.js';

/**
 * Pure derivation of wholesale invoice lines from the order grid (PLAN §10.4).
 *
 * The grid holds ONE row per product ("type, Enter, qty"). This function turns each row into one
 * invoice line per allocated batch, so every line carries a real batch and expiry:
 *  - FEFO across batches, never double-allocating a batch between rows,
 *  - batches that fail the minimum-shelf-life guard are used last, and flagged `shortDated`,
 *  - price from the customer's price list (quantity breaks) or the product's unit price,
 *  - the margin guard flags lines below cost + X%.
 */

export interface OrderItemInput {
  key: string;
  productId: string;
  unitLevel: string;
  qty: number;
  /** Manually typed unit price (replaces the price-list price). */
  priceOverrideUgx?: number | null;
  /** Total discount for the whole row, in UGX. */
  discountUgx: number;
}

export interface OrderProductInput {
  id: string;
  brandName: string;
  regClass: string;
  units: readonly CartUnitSpec[];
  batches: readonly BatchCandidate[];
  priceBreaks: readonly PriceBreak[];
}

export interface DerivedInvoiceLine {
  itemKey: string;
  productId: string;
  brandName: string;
  regClass: string;
  batchId: string;
  batchNo: string;
  expiryDate: string;
  unitLevel: string;
  unitName: string;
  unitBaseQty: number;
  qty: number;
  qtyBase: number;
  unitPriceUgx: number;
  discountUgx: number;
  costBaseUgx: number;
  priceSource: 'price_list' | 'unit_default' | 'manual';
  /** True when the batch fails the minimum shelf-life guard (needs a reason to issue). */
  shortDated: boolean;
  belowMargin: boolean;
}

export interface DerivedOrder {
  lines: DerivedInvoiceLine[];
  errors: { itemKey: string; message: string }[];
}

export interface DeriveOrderParams {
  items: readonly OrderItemInput[];
  products: ReadonlyMap<string, OrderProductInput>;
  asOfDateIso: string;
  /** Effective minimum shelf life in months (customer value or global). 0 disables the guard. */
  minShelfLifeMonths: number;
  /** 0 disables the margin guard. */
  minMarginPercent: number;
}

function splitDiscount(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (total <= 0 || sum <= 0) return weights.map(() => 0);
  const out: number[] = [];
  let assigned = 0;
  weights.forEach((w, i) => {
    if (i === weights.length - 1) {
      out.push(total - assigned);
    } else {
      const part = Math.floor((total * w) / sum);
      out.push(part);
      assigned += part;
    }
  });
  return out;
}

export function deriveWholesaleOrder(params: DeriveOrderParams): DerivedOrder {
  const lines: DerivedInvoiceLine[] = [];
  const errors: DerivedOrder['errors'] = [];
  const usedByProduct = new Map<string, { batchId: string | null; qtyBase: number }[]>();

  for (const item of params.items) {
    const product = params.products.get(item.productId);
    if (!product) {
      errors.push({ itemKey: item.key, message: `Unknown product ${item.productId}` });
      continue;
    }
    const unit = product.units.find((u) => u.level === item.unitLevel);
    if (!unit) {
      errors.push({ itemKey: item.key, message: `${product.brandName}: unknown unit` });
      continue;
    }
    if (!Number.isSafeInteger(item.qty) || item.qty <= 0) {
      errors.push({
        itemKey: item.key,
        message: `${product.brandName}: quantity must be 1 or more`,
      });
      continue;
    }
    try {
      assertUnitSplittable(
        { ...unit, baseQty: baseQty(unit.baseQty), sellPrice: ugx(unit.sellPriceUgx) },
        product.units.map((u) => ({
          ...u,
          baseQty: baseQty(u.baseQty),
          sellPrice: ugx(u.sellPriceUgx),
        })),
      );
    } catch (err) {
      errors.push({
        itemKey: item.key,
        message: err instanceof Error ? err.message : 'Unit cannot be sold',
      });
      continue;
    }

    const requestedBase = item.qty * unit.baseQty;
    const alreadyUsed = usedByProduct.get(product.id) ?? [];
    const remaining = computeRemainingBatches(product.batches, alreadyUsed);
    const longDated = remaining.filter((b) =>
      meetsMinShelfLife(b.expiryDate, params.asOfDateIso, params.minShelfLifeMonths),
    );
    const shortDated = remaining.filter(
      (b) => !meetsMinShelfLife(b.expiryDate, params.asOfDateIso, params.minShelfLifeMonths),
    );

    const first = selectFefoBatches(longDated, baseQty(requestedBase), params.asOfDateIso);
    const allocations: { alloc: FefoAllocation; shortDated: boolean }[] = first.allocations.map(
      (alloc) => ({ alloc, shortDated: false }),
    );
    let shortfall = first.shortfallBase as number;
    if (shortfall > 0 && shortDated.length > 0) {
      const second = selectFefoBatches(shortDated, baseQty(shortfall), params.asOfDateIso);
      for (const alloc of second.allocations) allocations.push({ alloc, shortDated: true });
      shortfall = second.shortfallBase as number;
    }
    if (shortfall > 0) {
      errors.push({
        itemKey: item.key,
        message: `${product.brandName}: only ${String(requestedBase - shortfall)} of ${String(requestedBase)} base units are available in sellable batches`,
      });
      continue;
    }

    const baseUnit = product.units.find((u) => u.baseQty === 1);
    const resolved = resolveUnitPrice(
      product.priceBreaks,
      item.unitLevel,
      item.qty,
      unit.sellPriceUgx,
    );
    const manual = item.priceOverrideUgx !== undefined && item.priceOverrideUgx !== null;
    const unitPrice = manual ? (item.priceOverrideUgx as number) : (resolved.priceUgx as number);
    const priceSource: DerivedInvoiceLine['priceSource'] = manual ? 'manual' : resolved.source;

    const itemLines: DerivedInvoiceLine[] = [];
    let failed = false;
    for (const { alloc, shortDated: isShort } of allocations) {
      const allocBase = alloc.qtyBase as number;
      // Whole packs first; any remainder (a pack split at a batch boundary) in single units.
      const wholeQty = Math.floor(allocBase / unit.baseQty);
      const remainderBase = allocBase - wholeQty * unit.baseQty;
      if (remainderBase > 0 && !baseUnit) {
        errors.push({
          itemKey: item.key,
          message: `${product.brandName}: a batch boundary splits a pack but the product has no single-unit level`,
        });
        failed = true;
        break;
      }
      if (remainderBase > 0 && baseUnit) {
        // The remainder is sold loose, so the pack must be allowed to be broken (a bottle or
        // inhaler cannot be split across two batches).
        try {
          assertUnitSplittable(
            {
              ...baseUnit,
              baseQty: baseQty(baseUnit.baseQty),
              sellPrice: ugx(baseUnit.sellPriceUgx),
            },
            product.units.map((u) => ({
              ...u,
              baseQty: baseQty(u.baseQty),
              sellPrice: ugx(u.sellPriceUgx),
            })),
          );
        } catch {
          errors.push({
            itemKey: item.key,
            message: `${product.brandName}: batch ${alloc.batchNo} would split a non-splittable pack; choose a quantity that matches the batches or receive whole packs`,
          });
          failed = true;
          break;
        }
      }
      const parts: { lineUnit: CartUnitSpec; qty: number; price: number }[] = [];
      if (wholeQty > 0) parts.push({ lineUnit: unit, qty: wholeQty, price: unitPrice });
      if (remainderBase > 0 && baseUnit) {
        parts.push({
          lineUnit: baseUnit,
          qty: remainderBase,
          price: divRoundHalfUpUgx(ugx(unitPrice), unit.baseQty) as number,
        });
      }
      for (const part of parts) {
        itemLines.push({
          itemKey: item.key,
          productId: product.id,
          brandName: product.brandName,
          regClass: product.regClass,
          batchId: alloc.batchId,
          batchNo: alloc.batchNo,
          expiryDate: alloc.expiryDate,
          unitLevel: part.lineUnit.level,
          unitName: part.lineUnit.name,
          unitBaseQty: part.lineUnit.baseQty,
          qty: part.qty,
          qtyBase: part.qty * part.lineUnit.baseQty,
          unitPriceUgx: part.price,
          discountUgx: 0,
          costBaseUgx: alloc.costPerBaseUnit as number,
          priceSource,
          shortDated: isShort,
          belowMargin: false,
        });
      }
    }
    if (failed) continue;

    const discounts = splitDiscount(
      Math.min(
        item.discountUgx,
        itemLines.reduce((a, l) => a + l.qty * l.unitPriceUgx, 0),
      ),
      itemLines.map((l) => l.qty * l.unitPriceUgx),
    );
    itemLines.forEach((l, i) => {
      l.discountUgx = discounts[i] ?? 0;
      l.belowMargin = isBelowMinimumMargin({
        unitPriceUgx: l.unitPriceUgx,
        discountUgx: l.discountUgx,
        qty: l.qty,
        costPerBaseUnitUgx: l.costBaseUgx,
        unitBaseQty: l.unitBaseQty,
        marginPercent: params.minMarginPercent,
      });
    });
    usedByProduct.set(product.id, [
      ...alreadyUsed,
      ...itemLines.map((l) => ({ batchId: l.batchId, qtyBase: l.qtyBase })),
    ]);
    lines.push(...itemLines);
  }
  return { lines, errors };
}

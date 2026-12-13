import { ugx, type Ugx } from './money.js';

/** Integer quantity in a product's smallest base unit (e.g. tablet, ml). */
export type BaseQty = number & { readonly __brand: 'BaseQty' };

export const ZERO_BASE_QTY = 0 as BaseQty;

export function baseQty(qty: number): BaseQty {
  if (!Number.isSafeInteger(qty)) {
    throw new RangeError(`BaseQty must be a safe integer, received: ${String(qty)}`);
  }
  return qty as BaseQty;
}

export function positiveBaseQty(qty: number): BaseQty {
  const q = baseQty(qty);
  if ((q as number) <= 0) {
    throw new RangeError(`BaseQty must be positive, received: ${String(qty)}`);
  }
  return q;
}

export interface ProductUnitLevel {
  level: string;
  name: string;
  /** Number of base units in 1 of this unit level (e.g. box=100, strip=10, tablet=1). */
  baseQty: BaseQty;
  sellPrice: Ugx;
  barcode?: string | null;
  /** False for bottles/tubes/inhalers that cannot be broken into smaller units. */
  splittable: boolean;
}

export function toBaseUnits(qty: number, unit: Pick<ProductUnitLevel, 'baseQty'>): BaseQty {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw new RangeError(`Unit quantity must be a positive integer, received: ${String(qty)}`);
  }
  return baseQty(qty * (unit.baseQty as number));
}

/**
 * Validates whether selling a given unit level is permitted.
 * Non-splittable packs (e.g. a syrup bottle) cannot be broken to sell a smaller sub-unit.
 */
export function assertUnitSplittable(
  selectedUnit: ProductUnitLevel,
  allLevels: readonly ProductUnitLevel[],
): void {
  const smallest = allLevels.reduce<ProductUnitLevel | null>(
    (min, cur) => (!min || (cur.baseQty as number) < (min.baseQty as number) ? cur : min),
    null,
  );
  if (!smallest) return;

  // If the selected unit is smaller than a non-splittable container directly above it, reject.
  for (const level of allLevels) {
    if (
      (level.baseQty as number) > (selectedUnit.baseQty as number) &&
      !level.splittable &&
      (level.baseQty as number) % (selectedUnit.baseQty as number) === 0
    ) {
      throw new Error(
        `Cannot sell "${selectedUnit.name}" from non-splittable unit "${level.name}"`,
      );
    }
  }
}

/** A unit level as far as choosing the default sale unit needs it. */
export interface SaleUnitChoice {
  baseQty: number;
  /** False for a container that cannot be broken into the smaller units it holds. */
  splittable: boolean;
}

/** True when `unit` can be sold on its own: no unbreakable container above it holds it. */
function sellableAlone(unit: SaleUnitChoice, levels: readonly SaleUnitChoice[]): boolean {
  return levels.every(
    (l) => !(l.baseQty > unit.baseQty && !l.splittable && l.baseQty % unit.baseQty === 0),
  );
}

/**
 * The unit the till adds when a product is searched or picked without a unit (ADR-032).
 * - `strip`: the smallest level above a single unit that is not the whole pack (a strip of 10 in
 *   a box of 100); a product with no such level sells by the whole pack, as before.
 * - `pack`: the whole pack (the biggest level).
 * - `single`: the smallest level that can be sold on its own.
 * Any choice that cannot be sold on its own falls back to the whole pack. Undefined only when the
 * product has no units.
 */
export function defaultSaleUnit<U extends SaleUnitChoice>(
  units: readonly U[],
  choice: 'strip' | 'pack' | 'single',
): U | undefined {
  if (units.length === 0) return undefined;
  const bigFirst = [...units].sort((a, b) => b.baseQty - a.baseQty);
  const pack = bigFirst[0];
  if (choice === 'pack' || bigFirst.length === 1) return pack;
  const smallFirst = [...bigFirst].reverse();
  const candidate =
    choice === 'single' ? smallFirst[0] : smallFirst.find((u) => u.baseQty > 1 && u !== pack);
  return candidate && sellableAlone(candidate, units) ? candidate : pack;
}

/**
 * Decomposes a base-unit total into largest-first display units (e.g. 347 tabs -> 3 boxes, 4 strips, 7 tabs).
 */
export function decomposeBaseUnits(
  totalBase: BaseQty,
  levels: readonly Pick<ProductUnitLevel, 'level' | 'name' | 'baseQty'>[],
): Array<{ level: string; name: string; qty: number }> {
  if ((totalBase as number) < 0) {
    throw new RangeError(`Cannot decompose negative BaseQty: ${String(totalBase)}`);
  }
  const sorted = [...levels].sort((a, b) => (b.baseQty as number) - (a.baseQty as number));
  let remaining = totalBase as number;
  const result: Array<{ level: string; name: string; qty: number }> = [];

  for (const lvl of sorted) {
    const factor = lvl.baseQty as number;
    if (factor <= 0) continue;
    const qty = Math.floor(remaining / factor);
    if (qty > 0) {
      result.push({ level: lvl.level, name: lvl.name, qty });
      remaining -= qty * factor;
    }
  }
  return result;
}

/**
 * Composes mixed-unit stock count entries (e.g. 3 boxes + 4 strips + 7 tabs) into integer base units.
 */
export function composeMixedUnits(
  entries: readonly { qty: number; unit: Pick<ProductUnitLevel, 'baseQty'> }[],
): BaseQty {
  let total = 0;
  for (const entry of entries) {
    if (!Number.isSafeInteger(entry.qty) || entry.qty < 0) {
      throw new RangeError(
        `Mixed-unit entry qty must be a non-negative integer, received: ${String(entry.qty)}`,
      );
    }
    total += entry.qty * (entry.unit.baseQty as number);
  }
  return baseQty(total);
}

/**
 * Computes integer cost per base unit (half-up) from a pack cost in UGX and base units per pack.
 */
export function costPerBaseUnitUgx(packCost: Ugx, unitsPerPack: BaseQty): Ugx {
  const denom = BigInt(positiveBaseQty(unitsPerPack as number));
  const num = BigInt(packCost);
  if (num < 0n) {
    throw new RangeError(`Pack cost cannot be negative: ${String(packCost)}`);
  }
  const perUnit = (num + denom / 2n) / denom;
  return ugx(Number(perUnit));
}

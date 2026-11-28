import { selectFefoBatches, type BatchCandidate, type FefoAllocation } from './fefo.js';
import { ugx } from './money.js';
import { assertUnitSplittable, baseQty, type BaseQty } from './units.js';

export interface CartUnitSpec {
  level: string;
  name: string;
  baseQty: number;
  sellPriceUgx: number;
  splittable: boolean;
}

export interface ExistingCartBatchAllocation {
  batchId: string | null;
  qtyBase: number;
}

export interface CartAllocationResult {
  allocations: FefoAllocation[];
  shortfallBase: BaseQty;
}

/**
 * Computes remaining sellable batch quantities after subtracting units already allocated
 * to lines in the active cart (preventing double-allocation of the same batch across lines).
 */
export function computeRemainingBatches(
  batches: readonly BatchCandidate[],
  existingCartAllocations: readonly ExistingCartBatchAllocation[],
): BatchCandidate[] {
  const usedByBatch = new Map<string, number>();
  for (const alloc of existingCartAllocations) {
    if (!alloc.batchId) continue;
    usedByBatch.set(alloc.batchId, (usedByBatch.get(alloc.batchId) ?? 0) + alloc.qtyBase);
  }
  return batches.map((b) => {
    const used = usedByBatch.get(b.id) ?? 0;
    const rem = Math.max(0, (b.qtyBase as number) - used);
    return { ...b, qtyBase: baseQty(rem) };
  });
}

/**
 * Pure FEFO + splittability allocator for Retail POS cart additions, `+` increments,
 * `Set qty`, and `Tab` unit cycling. Always accounts for existing cart allocations so
 * Batch A is never oversold when Batch B is available.
 */
export function allocateProductForCart(params: {
  batches: readonly BatchCandidate[];
  units: readonly CartUnitSpec[];
  existingCartAllocations: readonly ExistingCartBatchAllocation[];
  targetUnit: CartUnitSpec;
  requestedQty: number;
  asOfDateIso: string;
  overrideBatchId?: string;
}): CartAllocationResult {
  const {
    batches,
    units,
    existingCartAllocations,
    targetUnit,
    requestedQty,
    asOfDateIso,
    overrideBatchId,
  } = params;

  if (!Number.isSafeInteger(requestedQty) || requestedQty <= 0) {
    throw new RangeError(`Requested quantity must be a positive integer: ${String(requestedQty)}`);
  }

  const allUnitLevels = units.map((u) => ({
    ...u,
    baseQty: baseQty(u.baseQty),
    sellPrice: ugx(u.sellPriceUgx),
  }));
  const targetUnitLevel = {
    ...targetUnit,
    baseQty: baseQty(targetUnit.baseQty),
    sellPrice: ugx(targetUnit.sellPriceUgx),
  };

  // Enforce splittable rule before allocating
  assertUnitSplittable(targetUnitLevel, allUnitLevels);

  const remainingBatches = computeRemainingBatches(batches, existingCartAllocations);
  const requestedBase = baseQty(requestedQty * targetUnit.baseQty);

  const fefo = selectFefoBatches(remainingBatches, requestedBase, asOfDateIso, {
    ...(overrideBatchId ? { overrideBatchId } : {}),
  });

  // If a batch boundary splits a pack into fractional base units, verify pack is splittable
  for (const alloc of fefo.allocations) {
    if ((alloc.qtyBase as number) % targetUnit.baseQty !== 0 && !targetUnit.splittable) {
      throw new Error(
        `Unit "${targetUnit.name}" is not splittable and cannot be split across batch boundaries`,
      );
    }
  }

  return fefo;
}

/** One priced part of an allocation: `qty` units of the requested pack or of the base unit. */
export interface PricedSegment {
  /** `requested` = the pack the cashier asked for; `base` = the smallest unit. */
  unit: 'requested' | 'base';
  qty: number;
  qtyBase: number;
  /** Integer UGX per `unit`. */
  unitPriceUgx: number;
}

/**
 * Prices the pieces one cart request was split into (FEFO batch boundaries, the no-stock rest).
 *
 * A piece that is a whole number of the requested pack stays a pack line at the pack price. The
 * pieces that are not (a pack straddling two batches) share the price of the packs they make up,
 * pro-rated per base unit with the largest-remainder rule, so the lines add up to exactly
 * `packs x pack price` and never to loose-unit prices (final review A, item 10). A piece gets at
 * most two segments (one price and the next UGX up), so every line stays `qty x integer price`.
 *
 * Without a splittable pack (`packBaseQty` 1) every piece is a plain base-unit line at the pack
 * price.
 */
export function priceSplitPieces(params: {
  packBaseQty: number;
  packPriceUgx: number;
  piecesBase: readonly number[];
}): PricedSegment[][] {
  const { packBaseQty: n, packPriceUgx: price, piecesBase } = params;
  if (!Number.isSafeInteger(n) || n < 1)
    throw new RangeError('packBaseQty must be an integer >= 1');
  for (const b of piecesBase) {
    if (!Number.isSafeInteger(b) || b <= 0)
      throw new RangeError('Every piece must be a positive integer');
  }
  const fractional = piecesBase.reduce((a, b) => a + (b % n === 0 ? 0 : b), 0);
  // The request is a whole number of packs and the whole-pack pieces are too, so the rest is.
  const packsInRest = fractional / n;
  if (!Number.isInteger(packsInRest)) {
    throw new RangeError('The pieces do not add up to a whole number of packs');
  }
  const perBase = Math.floor(price / n);
  let extraLeft = packsInRest * (price - perBase * n);

  return piecesBase.map((b) => {
    if (b % n === 0) {
      return [{ unit: 'requested', qty: b / n, qtyBase: b, unitPriceUgx: price }];
    }
    const upper = Math.min(b, extraLeft);
    extraLeft -= upper;
    const segments: PricedSegment[] = [];
    if (upper > 0)
      segments.push({ unit: 'base', qty: upper, qtyBase: upper, unitPriceUgx: perBase + 1 });
    if (b - upper > 0) {
      segments.push({ unit: 'base', qty: b - upper, qtyBase: b - upper, unitPriceUgx: perBase });
    }
    return segments;
  });
}

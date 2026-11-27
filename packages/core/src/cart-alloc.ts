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

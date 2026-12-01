import type { Ugx } from './money.js';
import { baseQty, positiveBaseQty, ZERO_BASE_QTY, type BaseQty } from './units.js';

export type BatchStatus = 'available' | 'quarantined' | 'recalled' | 'expired' | 'damaged';

export type UnsellableBatchReason = 'expired' | 'recalled' | 'quarantined' | 'damaged' | 'empty';

export interface BatchCandidate {
  id: string;
  productId: string;
  batchNo: string;
  /** ISO date YYYY-MM-DD (last valid day of shelf life). */
  expiryDate: string;
  status: BatchStatus;
  qtyBase: BaseQty;
  costPerBaseUnit: Ugx;
}

export interface FefoAllocation {
  batchId: string;
  batchNo: string;
  expiryDate: string;
  qtyBase: BaseQty;
  costPerBaseUnit: Ugx;
}

export interface FefoSelectionResult {
  allocations: FefoAllocation[];
  shortfallBase: BaseQty;
}

export class SafetyBlockError extends Error {
  constructor(
    public readonly reason: Exclude<UnsellableBatchReason, 'empty'>,
    public readonly batchId: string,
    message: string,
  ) {
    super(message);
    this.name = 'SafetyBlockError';
  }
}

const KAMPALA_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Kampala',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Formats a timestamp, Date, or ISO string as YYYY-MM-DD in Africa/Kampala (EAT, UTC+3).
 * Used for expiry "as of" checks so batches expiring yesterday are blocked immediately at 00:00 EAT.
 */
export function toKampalaIsoDate(input: Date | string | number): string {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date input for toKampalaIsoDate: ${String(input)}`);
  }
  return KAMPALA_DATE_FORMATTER.format(date);
}

/**
 * Built-in patient-safety stock check (HANDOFF §4 rule 4 & rule 6):
 * Expired, recalled, quarantined, and damaged batches are ALWAYS blocked.
 * These are the ONLY built-in hard blocks; all regulatory rules are owner opt-in settings.
 */
export function checkBatchSellable(
  batch: Pick<BatchCandidate, 'status' | 'expiryDate' | 'qtyBase'>,
  asOfDateIso: string,
): { sellable: true } | { sellable: false; reason: UnsellableBatchReason } {
  if (batch.status === 'recalled') return { sellable: false, reason: 'recalled' };
  if (batch.status === 'quarantined') return { sellable: false, reason: 'quarantined' };
  if (batch.status === 'damaged') return { sellable: false, reason: 'damaged' };
  if (batch.status === 'expired' || batch.expiryDate < asOfDateIso) {
    return { sellable: false, reason: 'expired' };
  }
  if ((batch.qtyBase as number) <= 0) {
    return { sellable: false, reason: 'empty' };
  }
  return { sellable: true };
}

/**
 * Selects batches in strict FEFO order (earliest expiry first, deterministic ID tie-breaker).
 * Expired, recalled, quarantined, and damaged batches are unconditionally excluded.
 * If overrideBatchId is provided, validates that batch against built-in safety blocks first.
 */
export function selectFefoBatches(
  candidates: readonly BatchCandidate[],
  requestedBase: BaseQty,
  asOfDateIso: string,
  options?: { overrideBatchId?: string },
): FefoSelectionResult {
  const needed = positiveBaseQty(requestedBase as number) as number;

  if (options?.overrideBatchId) {
    const target = candidates.find((b) => b.id === options.overrideBatchId);
    if (!target) {
      throw new Error(`Override batch not found: ${options.overrideBatchId}`);
    }
    const check = checkBatchSellable(target, asOfDateIso);
    if (!check.sellable && check.reason !== 'empty') {
      throw new SafetyBlockError(
        check.reason,
        target.id,
        `Batch ${target.batchNo} cannot be sold (${check.reason})`,
      );
    }
    const available = Math.max(0, target.qtyBase as number);
    const take = Math.min(needed, available);
    const allocations: FefoAllocation[] =
      take > 0
        ? [
            {
              batchId: target.id,
              batchNo: target.batchNo,
              expiryDate: target.expiryDate,
              qtyBase: baseQty(take),
              costPerBaseUnit: target.costPerBaseUnit,
            },
          ]
        : [];
    return {
      allocations,
      shortfallBase: baseQty(needed - take),
    };
  }

  const sellable = candidates
    .filter((b) => checkBatchSellable(b, asOfDateIso).sellable)
    .sort((a, b) => {
      const expCmp = a.expiryDate.localeCompare(b.expiryDate);
      if (expCmp !== 0) return expCmp;
      return a.id.localeCompare(b.id);
    });

  let remaining = needed;
  const allocations: FefoAllocation[] = [];

  for (const batch of sellable) {
    if (remaining <= 0) break;
    const avail = batch.qtyBase as number;
    const take = Math.min(remaining, avail);
    if (take > 0) {
      allocations.push({
        batchId: batch.id,
        batchNo: batch.batchNo,
        expiryDate: batch.expiryDate,
        qtyBase: baseQty(take),
        costPerBaseUnit: batch.costPerBaseUnit,
      });
      remaining -= take;
    }
  }

  return {
    allocations,
    shortfallBase: remaining > 0 ? baseQty(remaining) : ZERO_BASE_QTY,
  };
}

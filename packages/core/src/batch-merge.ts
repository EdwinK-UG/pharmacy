import type { LedgerDatabase } from '@dawa/db';
import type { Transaction } from 'kysely';
import { batchNoKey } from './batch-no.js';
import type { BatchStatus } from './fefo.js';
import { divRoundHalfUpUgx, ugx } from './money.js';
import type { LedgerOpPayloadMap } from './ops.js';

/**
 * Receiving into a batch the product already has (ADR-022, part C). Before this, every line of a
 * goods received note made a brand new batch, so the same batch received twice showed as two
 * batches. A line now names the EXISTING batch id when the product already has that batch number
 * (compared with `batchNoKey`: case, spaces and dashes do not matter), and the receipt adds to that
 * batch's quantity. The product's stock is still the sum over its batches.
 */

export interface BatchMergeCandidate {
  id: string;
  productId: string;
  batchNo: string;
  /** YYYY-MM-DD */
  expiryDate: string;
  status: BatchStatus;
  /** An automatic batch id (`NB-...`) is never merged: it is unique by construction. */
  batchAuto: boolean;
}

export type BatchMergeDecision =
  /** No batch of this product has this number: a new batch, as before. */
  | { kind: 'new' }
  /** Same product, number and expiry, and the batch is available: add to it. */
  | { kind: 'merge'; batchId: string }
  /** Same number, a DIFFERENT expiry: never merged silently; staff choose. */
  | { kind: 'expiry_conflict'; existing: BatchMergeCandidate }
  /** Same number and expiry, but the batch is quarantined / recalled / damaged / expired. */
  | { kind: 'status_conflict'; existing: BatchMergeCandidate };

export function decideBatchMerge(
  batches: readonly BatchMergeCandidate[],
  line: { productId: string; batchNo: string; expiryDate: string; batchAuto?: boolean },
): BatchMergeDecision {
  const key = batchNoKey(line.batchNo);
  if (key === '' || line.batchAuto) return { kind: 'new' };
  // Oldest first (ids are time-ordered), so duplicates from before this rule resolve the same way
  // on every device.
  const same = batches
    .filter((b) => !b.batchAuto && b.productId === line.productId && batchNoKey(b.batchNo) === key)
    .sort((a, b) => a.id.localeCompare(b.id));
  if (same.length === 0) return { kind: 'new' };
  const sameExpiry = same.filter((b) => b.expiryDate === line.expiryDate);
  const available = sameExpiry.find((b) => b.status === 'available');
  if (available) return { kind: 'merge', batchId: available.id };
  const blocked = sameExpiry[0];
  if (blocked) return { kind: 'status_conflict', existing: blocked };
  return {
    kind: 'expiry_conflict',
    existing: same.find((b) => b.status === 'available') ?? (same[0] as BatchMergeCandidate),
  };
}

/**
 * The cost of a batch after more of it is received: the weighted average, by base units, of what
 * is already in the batch and this receipt. A batch of unknown cost (0) takes the new cost. Pure;
 * the same function runs live and in a rebuild, so both give the same number.
 */
export function mergedCostPerBaseUnit(
  existingCost: number,
  existingReceivedBase: number,
  newCost: number,
  newReceivedBase: number,
): number {
  if (newReceivedBase <= 0) return existingCost;
  if (existingCost <= 0 || existingReceivedBase <= 0) return newCost;
  const total = existingCost * existingReceivedBase + newCost * newReceivedBase;
  return divRoundHalfUpUgx(ugx(total), existingReceivedBase + newReceivedBase) as number;
}

/**
 * A goods received note may add to an existing batch only when it is the same batch: the id must
 * belong to the same product, carry the same number and expiry, and be available. Anything else is
 * a mistake in the caller and is refused (the receiving screen resolves such cases with staff first).
 */
export async function guardGrnBatchMerges(
  trx: Transaction<LedgerDatabase>,
  grn: LedgerOpPayloadMap['grn.posted'],
): Promise<void> {
  // Lines of this note that share a batch id (a batch made by the note itself, or one it adds to)
  // are ONE batch: they must agree on product, number and expiry, or the projection would give the
  // batch the earliest expiry and the lines would disagree with it.
  const firstOfBatch = new Map<string, LedgerOpPayloadMap['grn.posted']['lines'][number]>();
  for (const line of grn.lines) {
    if (line.qtyBaseReceived <= 0) continue;
    const first = firstOfBatch.get(line.batchId);
    if (!first) {
      firstOfBatch.set(line.batchId, line);
      continue;
    }
    if (
      first.productId !== line.productId ||
      batchNoKey(first.batchNo) !== batchNoKey(line.batchNo) ||
      first.expiryDate !== line.expiryDate
    ) {
      throw new Error(
        `Line "${line.description}": two lines of this note share batch ${line.batchNo} but differ in product, batch number or expiry (${first.expiryDate} and ${line.expiryDate}). One batch has one expiry.`,
      );
    }
  }
  for (const line of grn.lines) {
    if (line.qtyBaseReceived <= 0) continue;
    const existing = await trx
      .selectFrom('batches')
      .select(['id', 'product_id', 'batch_no', 'expiry_date', 'status', 'batch_auto'])
      .where('id', '=', line.batchId)
      .executeTakeFirst();
    if (!existing) continue;
    const what = `Line "${line.description}": batch ${line.batchNo}`;
    if (existing.product_id !== line.productId) {
      throw new Error(`${what} belongs to another product and cannot be added to`);
    }
    if (existing.batch_auto === 1 || line.batchAuto) {
      throw new Error(`${what} is an automatic batch id and cannot be added to`);
    }
    if (
      batchNoKey(existing.batch_no) !== batchNoKey(line.batchNo) ||
      batchNoKey(line.batchNo) === ''
    ) {
      throw new Error(`${what} is not the same batch number as the batch it would be added to`);
    }
    if (existing.expiry_date !== line.expiryDate) {
      throw new Error(
        `${what} has expiry ${line.expiryDate}, but the batch already has ${existing.expiry_date}. Choose the existing expiry, correct it, or receive it as a separate batch.`,
      );
    }
    if (existing.status !== 'available') {
      throw new Error(`${what} is ${existing.status} and cannot be added to`);
    }
  }
}

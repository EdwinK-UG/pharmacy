import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { CommandContext } from './command-bus.js';
import { toKampalaIsoDate } from './fefo.js';
import type { LedgerOpPayloadMap, Op } from './ops.js';
import type { Role } from './permissions.js';
import { listStockReviews, type StockReview } from './stock-review.js';
import { physicalBatchKey, STOCK_REVIEW_PREFIX, type StockCount } from './stock-review-metadata.js';
import { NO_EXPIRY_DATE } from './product-kind.js';
import { generateUlid } from './ulid.js';

export const STOCK_ADJUSTMENT_REASONS = {
  counted: 'Counted (stock take)',
  damaged: 'Damaged',
  lost: 'Lost or stolen',
  found: 'Found',
  other: 'Other',
} as const;

export const STOCK_ADJUSTMENT_APPROVAL_UGX = 50_000n;

// The pharmacist-in-charge is the existing manager role for stock approval.
export const STOCK_ADJUSTMENT_APPROVAL_ROLES: readonly Role[] = ['owner', 'pharmacist'];

export interface StockAdjustment {
  productId: string;
  reason: keyof typeof STOCK_ADJUSTMENT_REASONS;
  note?: string;
  review?: { batchId: string; token: string };
  batches: readonly { batchId: string; expectedQtyBase: number; countedQtyBase: number }[];
  found: readonly { batchNo: string; expiryDate: string | null; countedQtyBase: number }[];
}

export type StockAdjustmentType = 'stock.moved' | 'batch.received' | 'alert.resolved';
type AdjustmentCommand = {
  [T in StockAdjustmentType]: { type: T; payload: LedgerOpPayloadMap[T] };
}[StockAdjustmentType];
export type StockAdjustmentOp = Op<StockAdjustmentType>;

export async function planStockAdjustment(
  db: Kysely<LedgerDatabase>,
  input: StockAdjustment,
  ctx: CommandContext,
): Promise<{ commands: AdjustmentCommand[]; valueUgx: bigint; emptiesBatch: boolean }> {
  if (!Object.hasOwn(STOCK_ADJUSTMENT_REASONS, input.reason)) {
    throw new Error('Choose a reason for adjusting stock.');
  }
  const reason = STOCK_ADJUSTMENT_REASONS[input.reason];
  const note = input.note?.trim() || null;
  if (input.reason === 'other' && !note) throw new Error('Enter a note for Other.');
  if (note && note.length > 300) throw new Error('Keep the note to 300 characters.');

  const product = await db
    .selectFrom('products')
    .select(['brand_name', 'kind', 'lifecycle'])
    .where('id', '=', input.productId)
    .executeTakeFirst();
  if (!product || (!input.review && product.lifecycle !== 'active')) {
    throw new Error('Adjust stock on an active product.');
  }
  const productName = product.brand_name;
  let review: StockReview | undefined;
  if (input.review) {
    const [row] = await listStockReviews(db, input.review.batchId);
    if (
      !row ||
      row.productId !== input.productId ||
      row.token !== input.review.token ||
      input.batches.length !== 1 ||
      input.batches[0]?.batchId !== row.batchId ||
      input.found.length !== 0
    ) {
      throw new Error('Stock review has changed. Reopen it and check the shelf count again.');
    }
    review = row;
  }

  const batches = await db
    .selectFrom('batches as b')
    .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
    .select([
      'b.id',
      'b.batch_no',
      'b.expiry_date',
      'b.status',
      'b.cost_per_base_unit',
      's.qty_base',
    ])
    .where('b.product_id', '=', input.productId)
    .orderBy('b.received_at', 'desc')
    .orderBy('b.id', 'desc')
    .execute();
  const byId = new Map(batches.map((batch) => [batch.id, batch]));
  const seen = new Set<string>();
  const numbers = new Set(
    batches.map((b) => physicalBatchKey(input.productId, b.batch_no, b.expiry_date)),
  );
  const foundCost = batches.find((b) => b.cost_per_base_unit > 0)?.cost_per_base_unit ?? 0;
  const now = ctx.nowMs ?? Date.now();
  const today = ctx.asOfDateIso ?? toKampalaIsoDate(now);
  const commands: AdjustmentCommand[] = [];
  let valueUgx = 0n;
  let emptiesBatch = false;

  function confirm(stockCount: StockCount) {
    // A confirmation without a movement uses an existing v1 resolution record.
    commands.push({
      type: 'alert.resolved',
      payload: {
        dedupeKey: STOCK_REVIEW_PREFIX + stockCount.batchId,
        resolvedAt: new Date(now).toISOString(),
        stockCount,
      },
    });
  }

  function add(
    batchId: string,
    batchNo: string,
    before: number,
    after: number,
    cost: number,
    foundExpiry?: string,
  ) {
    const qtyBase = after - before;
    if (!Number.isSafeInteger(qtyBase)) throw new Error('The change in quantity is too large.');
    if (qtyBase === 0 && !input.review) return;
    valueUgx += BigInt(Math.abs(qtyBase)) * BigInt(cost);
    emptiesBatch ||= before > 0 && after === 0;
    const stockCount: StockCount = {
      batchId,
      productName,
      batchNo,
      beforeQtyBase: before,
      afterQtyBase: after,
      reason,
      note,
      review: review?.batchIds.length === 1,
    };
    if (qtyBase === 0) {
      confirm(stockCount);
      return;
    }

    const movementId = `mov-${generateUlid(now)}`;
    if (foundExpiry) {
      // A version 1 receipt establishes the batch and its stock on every till.
      commands.push({
        type: 'batch.received',
        payload: {
          movementId,
          batchId,
          productId: input.productId,
          batchNo,
          expiryDate: foundExpiry,
          costPerBaseUnit: cost,
          receivedAt: new Date(now).toISOString(),
          qtyBase,
          refType: 'stock_adjustment',
          stockCount,
        },
      });
      return;
    }
    commands.push({
      type: 'stock.moved',
      payload: {
        movementId,
        batchId,
        productId: input.productId,
        qtyBase,
        movementType: 'adjust',
        refType: 'stock_adjustment',
        reason,
        stockCount,
      },
    });
  }

  const groupCount = input.batches[0];
  if (review && review.batchIds.length > 1 && groupCount) {
    const { expectedQtyBase, countedQtyBase } = groupCount;
    if (!Number.isSafeInteger(countedQtyBase) || countedQtyBase < 0) {
      throw new Error('The counted quantity must be a whole number of zero or more.');
    }
    if (expectedQtyBase !== review.ledgerQtyBase) {
      throw new Error('Stock review has changed. Reopen it and check the shelf count again.');
    }

    const members = review.batchIds.map((id) => {
      const batch = byId.get(id);
      if (!batch)
        throw new Error('Stock review has changed. Reopen it and check the shelf count again.');
      const blocked = batch.status !== 'available' || batch.expiry_date < today;
      return { batch, blocked };
    });
    // Keep existing blocked units first, so reconciling a duplicate receipt does not release them.
    members.sort((a, b) => Number(b.blocked) - Number(a.blocked));
    let remaining = countedQtyBase;
    const targets = members.map(({ batch }) => {
      const keep = Math.min(remaining, Math.max(0, batch.qty_base ?? 0));
      remaining -= keep;
      return keep;
    });
    for (const [index, { batch }] of members.entries()) {
      const before = batch.qty_base ?? 0;
      const after = (targets[index] ?? 0) + (index === 0 ? remaining : 0);
      if (before !== after) add(batch.id, batch.batch_no, before, after, batch.cost_per_base_unit);
    }
    confirm({
      batchId: review.batchId,
      productName,
      batchNo: review.batchNo,
      beforeQtyBase: expectedQtyBase,
      afterQtyBase: countedQtyBase,
      reason,
      note,
      review: true,
      reviewBatchIds: review.batchIds,
    });
    return { commands, valueUgx, emptiesBatch };
  }

  // One Stock Review read for the product, not one per batch line (R1-S5): each read scans the
  // counts in the ledger and runs inside Adjust stock's write transaction.
  let productReviews: StockReview[] | undefined;
  for (const line of input.batches) {
    const batch = byId.get(line.batchId);
    const current = batch?.qty_base ?? 0;
    if (!batch || seen.has(line.batchId)) throw new Error('Choose each batch once.');
    seen.add(line.batchId);
    if (!Number.isSafeInteger(line.countedQtyBase) || line.countedQtyBase < 0)
      throw new Error('The counted quantity must be a whole number of zero or more.');
    if (current !== line.expectedQtyBase)
      throw new Error('Stock has changed. Reopen Adjust stock and check the quantities again.');
    productReviews ??= input.review
      ? []
      : await listStockReviews(db, { productId: input.productId });
    if (productReviews.some((row) => row.batchIds.includes(batch.id))) {
      throw new Error('Check this batch in Stock Review before adjusting it.');
    }
    if (
      !input.review &&
      line.countedQtyBase > Math.max(0, current) &&
      (batch.status !== 'available' || batch.expiry_date < today)
    ) {
      throw new Error(
        'Expired or blocked stock can only be adjusted down. Use Expiry review for write-offs.',
      );
    }
    add(batch.id, batch.batch_no, current, line.countedQtyBase, batch.cost_per_base_unit);
  }

  for (const line of input.found) {
    const batchNo = line.batchNo.trim();
    if (!batchNo || batchNo.length > 100)
      throw new Error('Enter a batch number (up to 100 characters).');
    const expiry = line.expiryDate || NO_EXPIRY_DATE;
    if (product.kind === 'medicine' && expiry === NO_EXPIRY_DATE)
      throw new Error('Expiry is required for medicines.');
    if (!z.iso.date().safeParse(expiry).success || expiry < today)
      throw new Error('Enter a valid expiry date for stock that has not expired.');
    if (!Number.isSafeInteger(line.countedQtyBase) || line.countedQtyBase <= 0)
      throw new Error('Enter a positive whole quantity for each found batch.');
    const key = physicalBatchKey(input.productId, batchNo, expiry);
    if (numbers.has(key)) throw new Error('That batch already exists. Adjust its existing row.');
    numbers.add(key);
    add(`batch-${generateUlid(now)}`, batchNo, 0, line.countedQtyBase, foundCost, expiry);
  }

  return { commands, valueUgx, emptiesBatch };
}

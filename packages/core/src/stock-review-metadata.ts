import { z } from 'zod';

export const StockCountSchema = z.object({
  batchId: z.string().min(1),
  productName: z.string(),
  batchNo: z.string().min(1),
  beforeQtyBase: z.number().int().safe(),
  afterQtyBase: z.number().int().safe().nonnegative(),
  reason: z.string().min(1),
  note: z.string().max(300).nullable(),
  review: z.boolean(),
  approvedByActor: z.boolean().optional(),
  reviewBatchIds: z.array(z.string().min(1)).min(2).optional(),
});

export type StockCount = z.infer<typeof StockCountSchema>;
export const StockSeenSchema = z.record(z.string(), z.number().int().safe().positive());
export type StockSeen = z.infer<typeof StockSeenSchema>;

/** Identity shared by tills that counted the same product lot independently. */
export function physicalBatchKey(productId: string, batchNo: string, expiryDate: string): string {
  return JSON.stringify([productId, batchNo.trim().toLowerCase(), expiryDate]);
}

export const STOCK_REVIEW_PREFIX = 'stock-review:';

export function isStockReviewResolution(payload: unknown): boolean {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'dedupeKey' in payload &&
    typeof payload.dedupeKey === 'string' &&
    payload.dedupeKey.startsWith(STOCK_REVIEW_PREFIX)
  );
}

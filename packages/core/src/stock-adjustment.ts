import type { LedgerDatabase } from '@dawa/db';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import type { CommandContext } from './command-bus.js';
import { toKampalaIsoDate } from './fefo.js';
import type { LedgerOpPayloadMap } from './ops.js';
import { NO_EXPIRY_DATE } from './product-kind.js';
import { generateUlid } from './ulid.js';

export const STOCK_ADJUSTMENT_REASONS = {
  counted: 'Counted (stock take)',
  damaged: 'Damaged',
  lost: 'Lost or stolen',
  found: 'Found',
  other: 'Other',
} as const;

export interface StockAdjustment {
  productId: string;
  reason: keyof typeof STOCK_ADJUSTMENT_REASONS;
  note?: string;
  batches: readonly { batchId: string; expectedQtyBase: number; countedQtyBase: number }[];
  found: readonly { batchNo: string; expiryDate: string | null; countedQtyBase: number }[];
}

type Movement = LedgerOpPayloadMap['stock.moved'];

export async function planStockAdjustment(
  db: Kysely<LedgerDatabase>,
  input: StockAdjustment,
  ctx: CommandContext,
): Promise<{ moves: Movement[]; valueUgx: bigint; emptiesBatch: boolean }> {
  const reason = Object.hasOwn(STOCK_ADJUSTMENT_REASONS, input.reason)
    ? STOCK_ADJUSTMENT_REASONS[input.reason]
    : null;
  const note = input.note?.trim() || null;
  if (!reason) throw new Error('Choose a reason for adjusting stock.');
  if (input.reason === 'other' && !note) throw new Error('Enter a note for Other.');
  if (note && note.length > 300) throw new Error('Keep the note to 300 characters.');

  const product = await db
    .selectFrom('products')
    .select(['brand_name', 'kind', 'lifecycle'])
    .where('id', '=', input.productId)
    .executeTakeFirst();
  if (product?.lifecycle !== 'active') throw new Error('Adjust stock on an active product.');
  const productName = product.brand_name;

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
    batches.map((b) => JSON.stringify([b.batch_no.toLowerCase(), b.expiry_date])),
  );
  const foundCost = batches.find((b) => b.cost_per_base_unit > 0)?.cost_per_base_unit ?? 0;
  const now = ctx.nowMs ?? Date.now();
  const today = ctx.asOfDateIso ?? toKampalaIsoDate(now);
  const moves: Movement[] = [];
  let valueUgx = 0n;
  let emptiesBatch = false;

  function add(
    batchId: string,
    batchNo: string,
    before: number,
    after: number,
    cost: number,
    found?: { expiryDate: string; costPerBaseUnit: number },
  ) {
    const qtyBase = after - before;
    if (!qtyBase) return;
    valueUgx += BigInt(Math.abs(qtyBase)) * BigInt(cost);
    emptiesBatch ||= before > 0 && after === 0;
    moves.push({
      movementId: `mov-${generateUlid(now)}`,
      batchId,
      productId: input.productId,
      qtyBase,
      movementType: 'adjust',
      reason,
      adjustment: {
        productName,
        batchNo,
        beforeQtyBase: before,
        note,
        ...(found ? { found } : {}),
      },
    });
  }

  for (const line of input.batches) {
    const batch = byId.get(line.batchId);
    const current = batch?.qty_base ?? 0;
    if (!batch || seen.has(line.batchId)) throw new Error('Choose each batch once.');
    seen.add(line.batchId);
    if (!Number.isSafeInteger(line.countedQtyBase) || line.countedQtyBase < 0)
      throw new Error('The counted quantity must be a whole number of zero or more.');
    if (current !== line.expectedQtyBase || current < 0)
      throw new Error('Stock has changed. Reopen Adjust stock and check the quantities again.');
    if (
      line.countedQtyBase > current &&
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
    const key = JSON.stringify([batchNo.toLowerCase(), expiry]);
    if (numbers.has(key)) throw new Error('That batch already exists. Adjust its existing row.');
    numbers.add(key);
    add(`batch-${generateUlid(now)}`, batchNo, 0, line.countedQtyBase, foundCost, {
      expiryDate: expiry,
      costPerBaseUnit: foundCost,
    });
  }

  return { moves, valueUgx, emptiesBatch };
}

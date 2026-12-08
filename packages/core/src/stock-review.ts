import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { LedgerOpType } from './ops.js';
import { StockCountSchema, type StockCount } from './stock-review-metadata.js';

const STOCK_ACTIVITY: ReadonlySet<LedgerOpType> = new Set([
  'batch.received',
  'stock.moved',
  'opening_stock.counted',
  'opening_stock.voided',
  'grn.posted',
  'sale.completed',
  'sale.refunded',
  'sale.voided',
  'wholesale.invoice_issued',
  'wholesale.return_posted',
]);

export function recordsStockActivity(type: LedgerOpType, payload: object): boolean {
  return STOCK_ACTIVITY.has(type) || (type === 'alert.resolved' && 'stockCount' in payload);
}

const SeenSchema = z.record(z.string(), z.number().int().safe().positive());
const ReviewPayloadSchema = z.object({
  stockCount: StockCountSchema.optional(),
  stockSeen: SeenSchema.optional(),
});

type StockSeen = z.infer<typeof SeenSchema>;

/** Capture contiguous remote device sequences without scanning the ledger on every sale. */
export async function readStockSeen(
  db: Kysely<LedgerDatabase>,
  ownDeviceId: string,
): Promise<StockSeen> {
  const { rows } = await sql<{ deviceId: string; seq: number }>`
    WITH RECURSIVE devices(id) AS (
      SELECT min(device_id) FROM ops
      UNION ALL
      SELECT (SELECT device_id FROM ops WHERE device_id > devices.id ORDER BY device_id LIMIT 1)
      FROM devices WHERE devices.id IS NOT NULL
    )
    SELECT id AS deviceId, (SELECT seq FROM ops WHERE device_id = devices.id
      ORDER BY seq DESC LIMIT 1) AS seq
    FROM devices WHERE id IS NOT NULL AND id != ${ownDeviceId}
  `.execute(db);
  return Object.fromEntries(rows.map(({ deviceId, seq }) => [deviceId, seq]));
}

interface ReviewOp {
  id: string;
  device_id: string;
  seq: number;
  hlc: string;
  type: string;
  payload: string;
}

export interface StockReviewActivity {
  opId: string;
  deviceId: string;
  hlc: string;
  type: string;
  qtyBase: number;
  countedQtyBase: number | null;
}

export interface StockReview {
  batchId: string;
  productId: string;
  productName: string;
  batchNo: string;
  observedQtyBase: number;
  ledgerQtyBase: number;
  activity: StockReviewActivity[];
  /** Changes when the count or the underlying batch history changes while a review is open. */
  token: string;
}

function reviewPayload(row: ReviewOp) {
  const parsed = ReviewPayloadSchema.safeParse(JSON.parse(row.payload));
  return parsed.success ? parsed.data : undefined;
}

function saw(writer: ReviewOp, earlier: ReviewOp, seen: StockSeen | undefined): boolean {
  const seq = writer.device_id === earlier.device_id ? writer.seq - 1 : seen?.[earlier.device_id];
  return typeof seq === 'number' && seq >= earlier.seq;
}

/**
 * A shelf count supersedes the conflicts it has seen. Activity concurrent with the latest count
 * stays open, even if two changes happened to cancel out. Legacy writers without causal metadata
 * cannot establish that their unseen activity followed a count on a different till.
 */
export async function listStockReviews(
  db: Kysely<LedgerDatabase>,
  batchId?: string,
): Promise<StockReview[]> {
  let countsQuery = db
    .selectFrom('ops')
    .select(['id', 'device_id', 'seq', 'hlc', 'type', 'payload'])
    .where('type', 'in', ['stock.moved', 'batch.received', 'alert.resolved'])
    .where(sql<boolean>`json_type(payload, '$.stockCount') = 'object'`)
    .orderBy('hlc', 'desc')
    .orderBy('id', 'desc');
  if (batchId !== undefined) {
    countsQuery = countsQuery.where(
      sql<string>`json_extract(payload, '$.stockCount.batchId')`,
      '=',
      batchId,
    );
  }
  const counts = new Map<string, { row: ReviewOp; count: StockCount; seen?: StockSeen }>();
  for (const row of await countsQuery.execute()) {
    const payload = reviewPayload(row);
    const count = payload?.stockCount;
    if (count && !counts.has(count.batchId)) {
      counts.set(count.batchId, {
        row,
        count,
        ...(payload.stockSeen ? { seen: payload.stockSeen } : {}),
      });
    }
  }

  const reviews: StockReview[] = [];
  for (const [id, latest] of counts) {
    const batch = await db
      .selectFrom('batches as b')
      .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
      .select(['b.product_id', 's.qty_base'])
      .where('b.id', '=', id)
      .executeTakeFirst();
    if (!batch) continue;

    const moves = await db
      .selectFrom('stock_movements as m')
      .innerJoin('ops as o', 'o.id', 'm.op_id')
      .select(['o.id', 'o.device_id', 'o.seq', 'o.hlc', 'o.type', 'o.payload', 'm.qty_base'])
      .where('m.batch_id', '=', id)
      .orderBy('o.hlc')
      .orderBy('o.id')
      .execute();
    const activity = new Map<string, StockReviewActivity>();
    for (const move of moves) {
      if (move.id === latest.row.id || saw(latest.row, move, latest.seen)) continue;
      const payload = reviewPayload(move);
      if (saw(move, latest.row, payload?.stockSeen)) continue;
      const existing = activity.get(move.id);
      if (existing) {
        existing.qtyBase += move.qty_base;
      } else {
        activity.set(move.id, {
          opId: move.id,
          deviceId: move.device_id,
          hlc: move.hlc,
          type: move.type,
          qtyBase: move.qty_base,
          countedQtyBase: payload?.stockCount?.afterQtyBase ?? null,
        });
      }
    }
    if (activity.size === 0) continue;
    reviews.push({
      batchId: id,
      productId: batch.product_id,
      productName: latest.count.productName,
      batchNo: latest.count.batchNo,
      observedQtyBase: latest.count.afterQtyBase,
      ledgerQtyBase: batch.qty_base ?? 0,
      activity: [...activity.values()],
      token: JSON.stringify([latest.row.id, moves.map((move) => move.id)]),
    });
  }
  return reviews;
}

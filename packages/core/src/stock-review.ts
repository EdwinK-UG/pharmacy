import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { REPLAY_DUE_KEY } from './command-bus.js';
import type { LedgerOpType } from './ops.js';
import {
  physicalBatchKey,
  StockCountSchema,
  StockSeenSchema,
  type StockCount,
  type StockSeen,
} from './stock-review-metadata.js';
import { compareOpOrder } from './sync-order.js';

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

const ReviewPayloadSchema = z.object({
  stockCount: StockCountSchema.optional(),
  stockSeen: StockSeenSchema.optional(),
});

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
  batchIds: string[];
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
  /** One batch's review, or every review of one product (one read for all its batches). */
  only?: string | { productId: string },
): Promise<StockReview[]> {
  if (db.isTransaction) return readStockReviews(db, only);
  // Outside a transaction the read takes no write lock, so a sale at the till never waits for
  // all of it (R1-S5). A sale or a synced op can then land between its queries; read again
  // until none did, so a row and its balance always come from the same ledger.
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await ledgerHead(db);
    const reviews = await readStockReviews(db, only);
    if ((await ledgerHead(db)) === before) return reviews;
  }
  // The ledger is busy: read once more, holding it still.
  return db.transaction().execute((trx) => readStockReviews(trx, only));
}

/**
 * Moves whenever an op is written or synced in (the newest op's place in the ledger) and when a
 * deferred replay rebuilds the stock it reads.
 */
async function ledgerHead(db: Kysely<LedgerDatabase>): Promise<string> {
  const { rows } = await sql<{ head: number | null; due: number }>`
    SELECT (SELECT max(rowid) FROM ops) AS head,
      EXISTS (SELECT 1 FROM sync_local WHERE key = ${REPLAY_DUE_KEY}) AS due
  `.execute(db);
  return `${rows[0]?.head ?? ''}:${rows[0]?.due ?? ''}`;
}

/**
 * The batch an op's shelf count is for. Written exactly as ledger migration 14's partial index
 * `idx_ops_stock_count_batch` (R1-P4), so the join seeks that index by batch instead of reading
 * every stock op: SQLite matches an expression index by the expression's text.
 */
const STOCK_COUNT_BATCH = sql<string>`json_extract(o.payload, '$.stockCount.batchId')`;

async function readStockReviews(
  db: Kysely<LedgerDatabase>,
  only: string | { productId: string } | undefined,
): Promise<StockReview[]> {
  const batchId = typeof only === 'string' ? only : undefined;
  // Batches first, then each batch's counts by a seek on the index (SQLite keeps the order of a
  // CROSS JOIN): read the other way, it walks every stock op, as before migration 14. `+b.id`
  // drops the column's TEXT affinity, which would otherwise be applied to the expression and keep
  // the index from being searched by it (batch ids are text, so the result is the same).
  let countsQuery = db
    .selectFrom('batches as b')
    .crossJoin('ops as o')
    .leftJoin('stock_levels as s', 's.batch_id', 'b.id')
    .where(STOCK_COUNT_BATCH, '=', sql<string>`+${sql.ref('b.id')}`)
    .select([
      'o.id',
      'o.device_id',
      'o.seq',
      'o.hlc',
      'o.type',
      'o.payload',
      'b.product_id',
      'b.batch_no',
      'b.expiry_date',
      's.qty_base',
    ])
    .where('o.type', 'in', ['stock.moved', 'batch.received', 'alert.resolved'])
    .orderBy('o.hlc', 'desc')
    .orderBy('o.id', 'desc');
  if (batchId !== undefined) {
    const batch = await db
      .selectFrom('batches')
      .select(['product_id', 'expiry_date'])
      .where('id', '=', batchId)
      .executeTakeFirst();
    if (!batch) return [];
    countsQuery = countsQuery
      .where('b.product_id', '=', batch.product_id)
      .where('b.expiry_date', '=', batch.expiry_date);
  } else if (typeof only === 'object') {
    // Batches that are one physical batch share a product and an expiry, so filtering by
    // product alone finds the same reviews for each of its batches.
    countsQuery = countsQuery.where('b.product_id', '=', only.productId);
  }
  const rows = await countsQuery.execute();
  const counts = new Map<
    string,
    Array<{
      row: (typeof rows)[number];
      count: StockCount;
      seen: StockSeen | undefined;
      physicalKey: string;
    }>
  >();
  const found = new Map<string, Set<string>>();
  for (const row of rows) {
    const payload = reviewPayload(row);
    const count = payload?.stockCount;
    if (!count) continue;
    const physicalKey = physicalBatchKey(row.product_id, row.batch_no, row.expiry_date);
    const history = counts.get(count.batchId) ?? [];
    history.push({ row, count, seen: payload.stockSeen, physicalKey });
    counts.set(count.batchId, history);
    if (row.type === 'batch.received') {
      const ids = found.get(physicalKey) ?? new Set<string>();
      ids.add(count.batchId);
      found.set(physicalKey, ids);
    }
  }

  const reviews: StockReview[] = [];
  for (const [id, history] of counts) {
    const first = history[0];
    if (!first) continue;
    const aliases = found.get(first.physicalKey);
    const batchIds = aliases?.has(id) ? [...aliases].sort() : [id];
    if (batchIds[0] !== id || (batchId !== undefined && !batchIds.includes(batchId))) continue;

    // A count of one ledger batch cannot close a review for multiple found receipts. Only
    // an explicit confirmation that covered every member supersedes the original observations.
    const latest =
      batchIds.length === 1
        ? first
        : batchIds
            .flatMap((member) => counts.get(member) ?? [])
            .sort((a, b) => compareOpOrder(b.row, a.row))
            .find(
              ({ row, count }) =>
                row.type === 'batch.received' ||
                (count.review &&
                  batchIds.every((member) => count.reviewBatchIds?.includes(member))),
            );
    if (!latest) continue;

    const moves = await db
      .selectFrom('stock_movements as m')
      .innerJoin('ops as o', 'o.id', 'm.op_id')
      .select(['o.id', 'o.device_id', 'o.seq', 'o.hlc', 'o.type', 'o.payload', 'm.qty_base'])
      .where('m.batch_id', 'in', batchIds)
      .orderBy('o.hlc')
      .orderBy('o.id')
      .orderBy('m.id')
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
      batchIds,
      productId: latest.row.product_id,
      productName: latest.count.productName,
      batchNo: latest.count.batchNo,
      observedQtyBase: latest.count.afterQtyBase,
      ledgerQtyBase: batchIds.reduce(
        (sum, member) => sum + (counts.get(member)?.[0]?.row.qty_base ?? 0),
        0,
      ),
      activity: [...activity.values()],
      token: JSON.stringify([
        latest.row.id,
        batchIds,
        moves.map((move) => [move.id, move.qty_base]),
      ]),
    });
  }
  return reviews;
}

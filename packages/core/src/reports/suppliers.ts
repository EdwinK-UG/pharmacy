import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { requireCostAccess } from './access.js';
import { rangeBounds, ratioBps, type DayRange } from './dates.js';
import { productLabel } from './sales.js';

export interface SupplierPriceRow {
  supplierId: string;
  supplier: string;
  productId: string;
  product: string;
  receipts: number;
  firstDay: string;
  lastDay: string;
  /** Cost per base unit at the first and the latest receipt in the range. */
  firstCostUgx: number;
  lastCostUgx: number;
  minCostUgx: number;
  maxCostUgx: number;
  /** Change from the first to the latest receipt, in basis points (1000 = +10.00%). */
  changeBps: number | null;
  /** How many receipts cost more than the one before. */
  increases: number;
}

export interface SupplierSummaryRow {
  supplierId: string;
  supplier: string;
  receipts: number;
  products: number;
  /** Value of goods received (cost × quantity). */
  receivedUgx: number;
  increases: number;
  /** Receipts that cost more than the previous one, as a share of those that had a previous one. */
  increaseBps: number | null;
}

export interface SupplierReceipt {
  day: string;
  batchNo: string;
  invoiceNo: string | null;
  qtyBase: number;
  costPerBaseUgx: number;
  /** Change vs the previous receipt of this product from this supplier, in basis points. */
  changeBps: number | null;
}

export interface SupplierPriceReport {
  fromDay: string;
  toDay: string;
  suppliers: SupplierSummaryRow[];
  rows: SupplierPriceRow[];
}

/**
 * Supplier price history and performance (PLAN §1.2 #6, §11.4): what each supplier charged for
 * each product over time, and how often the price went up. Cost is the point of this report, so
 * it needs `costs.view` and is refused without it.
 *
 * "Receipts" are batches that arrived through a `receive` movement (a GRN or a direct receive);
 * returned goods re-entering as a quarantine batch are not purchases and are left out.
 */
export async function supplierPriceReport(
  db: Kysely<LedgerDatabase>,
  params: DayRange & { supplierId?: string; productId?: string; actorUserId?: string | null },
): Promise<SupplierPriceReport> {
  await requireCostAccess(db, params.actorUserId);
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const supplierFilter = params.supplierId ? sql` AND p.supplier_id = ${params.supplierId}` : sql``;
  const productFilter = params.productId ? sql` AND p.product_id = ${params.productId}` : sql``;

  // One row per RECEIPT, at the price paid on that receipt. A batch that was received twice (the
  // same batch number again, ADR-022) has one batch row but two receipts: the cost on the batch is
  // their weighted average, so the receipts are read from the goods received note lines instead.
  const base = sql`
    WITH receipts AS (
      SELECT g.supplier_id AS supplier_id, l.product_id AS product_id, l.batch_id AS batch_id,
             (2 * l.total + l.qty) / (2 * l.qty) AS cost, g.posted_at AS received_at,
             substr(datetime(g.posted_at, '+3 hours'), 1, 10) AS day, l.qty AS qty
      FROM (
        SELECT grn_id, product_id, batch_id, SUM(qty_base_received) AS qty,
               SUM(line_total_ugx) AS total
        FROM grn_lines WHERE qty_base_received > 0
        GROUP BY grn_id, product_id, batch_id
      ) l
      JOIN grns g ON g.id = l.grn_id
      WHERE g.posted_at >= ${fromIso} AND g.posted_at < ${toExclusiveIso}
      UNION ALL
      SELECT b.supplier_id AS supplier_id, b.product_id AS product_id, b.id AS batch_id,
             b.cost_per_base_unit AS cost, b.received_at AS received_at,
             substr(datetime(b.received_at, '+3 hours'), 1, 10) AS day, m.qty_base AS qty
      FROM batches b
      JOIN stock_movements m ON m.batch_id = b.id AND m.type = 'receive'
        AND NOT EXISTS (
          SELECT 1 FROM grn_lines gl WHERE gl.grn_id = m.ref_id AND gl.batch_id = m.batch_id
        )
      WHERE b.supplier_id IS NOT NULL
        AND b.received_at >= ${fromIso} AND b.received_at < ${toExclusiveIso}
    ),
    priced AS (
      SELECT r.*, LAG(r.cost) OVER (PARTITION BY r.supplier_id, r.product_id ORDER BY r.received_at, r.batch_id) AS prev_cost
      FROM receipts r
    )`;

  const pairs = await sql<{
    supplier_id: string;
    supplier: string;
    product_id: string;
    brand_name: string;
    strength_value: string | null;
    strength_unit: string | null;
    dosage_form: string | null;
    receipts: number;
    first_day: string;
    last_day: string;
    first_cost: number;
    last_cost: number;
    min_cost: number;
    max_cost: number;
    increases: number;
  }>`
    ${base}
    SELECT p.supplier_id, s.name AS supplier, p.product_id, pr.brand_name, pr.strength_value,
           pr.strength_unit, pr.dosage_form,
           COUNT(*) AS receipts, MIN(p.day) AS first_day, MAX(p.day) AS last_day,
           (SELECT p2.cost FROM priced p2 WHERE p2.supplier_id = p.supplier_id AND p2.product_id = p.product_id ORDER BY p2.received_at ASC, p2.batch_id ASC LIMIT 1) AS first_cost,
           (SELECT p2.cost FROM priced p2 WHERE p2.supplier_id = p.supplier_id AND p2.product_id = p.product_id ORDER BY p2.received_at DESC, p2.batch_id DESC LIMIT 1) AS last_cost,
           MIN(p.cost) AS min_cost, MAX(p.cost) AS max_cost,
           SUM(CASE WHEN p.prev_cost IS NOT NULL AND p.cost > p.prev_cost THEN 1 ELSE 0 END) AS increases
    FROM priced p
    JOIN suppliers s ON s.id = p.supplier_id
    JOIN products pr ON pr.id = p.product_id
    WHERE 1 = 1${supplierFilter}${productFilter}
    GROUP BY p.supplier_id, p.product_id
    ORDER BY increases DESC, s.name ASC, pr.brand_name ASC, p.product_id ASC`.execute(db);

  const sums = await sql<{
    supplier_id: string;
    supplier: string;
    receipts: number;
    products: number;
    received: number;
    increases: number;
    comparable: number;
  }>`
    ${base}
    SELECT p.supplier_id, s.name AS supplier, COUNT(*) AS receipts,
           COUNT(DISTINCT p.product_id) AS products,
           SUM(p.qty * p.cost) AS received,
           SUM(CASE WHEN p.prev_cost IS NOT NULL AND p.cost > p.prev_cost THEN 1 ELSE 0 END) AS increases,
           SUM(CASE WHEN p.prev_cost IS NOT NULL THEN 1 ELSE 0 END) AS comparable
    FROM priced p JOIN suppliers s ON s.id = p.supplier_id
    WHERE 1 = 1${supplierFilter}${productFilter}
    GROUP BY p.supplier_id
    ORDER BY received DESC, s.name ASC`.execute(db);

  return {
    fromDay: params.fromDay,
    toDay: params.toDay,
    suppliers: sums.rows.map((r) => ({
      supplierId: r.supplier_id,
      supplier: r.supplier,
      receipts: r.receipts,
      products: r.products,
      receivedUgx: r.received,
      increases: r.increases,
      increaseBps: ratioBps(r.increases, r.comparable),
    })),
    rows: pairs.rows.map((r) => ({
      supplierId: r.supplier_id,
      supplier: r.supplier,
      productId: r.product_id,
      product: productLabel(r),
      receipts: r.receipts,
      firstDay: r.first_day,
      lastDay: r.last_day,
      firstCostUgx: r.first_cost,
      lastCostUgx: r.last_cost,
      minCostUgx: r.min_cost,
      maxCostUgx: r.max_cost,
      changeBps: r.first_cost > 0 ? ratioBps(r.last_cost - r.first_cost, r.first_cost) : null,
      increases: r.increases,
    })),
  };
}

/** Every receipt of one product from one supplier, oldest first, with the change between them. */
export async function supplierPriceHistory(
  db: Kysely<LedgerDatabase>,
  params: DayRange & { supplierId: string; productId: string; actorUserId?: string | null },
): Promise<SupplierReceipt[]> {
  await requireCostAccess(db, params.actorUserId);
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const res = await sql<{
    day: string;
    batch_no: string;
    invoice_no: string | null;
    qty: number;
    cost: number;
  }>`
    SELECT day, batch_no, invoice_no, qty, cost FROM (
      SELECT substr(datetime(g.posted_at, '+3 hours'), 1, 10) AS day, b.batch_no AS batch_no,
             g.invoice_no AS invoice_no, l.qty AS qty,
             (2 * l.total + l.qty) / (2 * l.qty) AS cost, g.posted_at AS at, b.id AS bid
      FROM (
        SELECT grn_id, batch_id, SUM(qty_base_received) AS qty, SUM(line_total_ugx) AS total
        FROM grn_lines
        WHERE qty_base_received > 0 AND product_id = ${params.productId}
        GROUP BY grn_id, batch_id
      ) l
      JOIN grns g ON g.id = l.grn_id AND g.supplier_id = ${params.supplierId}
      JOIN batches b ON b.id = l.batch_id
      WHERE g.posted_at >= ${fromIso} AND g.posted_at < ${toExclusiveIso}
      UNION ALL
      SELECT substr(datetime(b.received_at, '+3 hours'), 1, 10) AS day, b.batch_no AS batch_no,
             NULL AS invoice_no, m.qty_base AS qty, b.cost_per_base_unit AS cost,
             b.received_at AS at, b.id AS bid
      FROM batches b
      JOIN stock_movements m ON m.batch_id = b.id AND m.type = 'receive'
        AND NOT EXISTS (
          SELECT 1 FROM grn_lines gl WHERE gl.grn_id = m.ref_id AND gl.batch_id = m.batch_id
        )
      WHERE b.supplier_id = ${params.supplierId} AND b.product_id = ${params.productId}
        AND b.received_at >= ${fromIso} AND b.received_at < ${toExclusiveIso}
    )
    ORDER BY at ASC, bid ASC`.execute(db);
  let prev: number | null = null;
  return res.rows.map((r) => {
    const change = prev !== null && prev > 0 ? ratioBps(r.cost - prev, prev) : null;
    prev = r.cost;
    return {
      day: r.day,
      batchNo: r.batch_no,
      invoiceNo: r.invoice_no,
      qtyBase: r.qty,
      costPerBaseUgx: r.cost,
      changeBps: change,
    };
  });
}

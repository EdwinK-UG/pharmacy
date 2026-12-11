import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import {
  addDaysIso,
  diffDaysIso,
  rangeBounds,
  ratioBps,
  SQL_KAMPALA_DAY,
  type DayRange,
} from './dates.js';
import { PRODUCT_CATEGORY_SQL } from '../product-kind.js';
import { requireReportAccess } from './access.js';
import { toKampalaIsoDate } from '../fefo.js';

export type SalesGroupBy = 'day' | 'product' | 'category' | 'staff' | 'channel';
export type SalesChannelFilter = 'all' | 'retail' | 'wholesale';

export interface SalesReportParams extends DayRange {
  groupBy: SalesGroupBy;
  channel?: SalesChannelFilter;
  /** Who is asking: decides whether cost and profit are shown (`costs.view`). */
  actorUserId?: string | null;
}

export interface SalesReportRow {
  key: string;
  label: string;
  /** Distinct sales/invoices in the group (a wholesale return is not a sale). */
  salesCount: number;
  /** Net units sold, in base units (returns subtract). */
  qtyBase: number;
  /** Net revenue: line price × quantity − line discount, less credit notes. Excludes tax and rounding. */
  revenueUgx: number;
  /** Batch cost of what was sold (`sale_lines.cost_base × qty_base`, or the covering delivery's cost for a no-stock sale). `null` without `costs.view`. */
  costUgx: number | null;
  profitUgx: number | null;
  /** Gross margin in basis points of revenue (1250 = 12.50%). `null` without costs or revenue. */
  marginBps: number | null;
}

export interface SalesReport {
  params: { fromDay: string; toDay: string; groupBy: SalesGroupBy; channel: SalesChannelFilter };
  rows: SalesReportRow[];
  totals: SalesReportRow;
  /** True when this person may not see cost and profit. */
  costsHidden: boolean;
  /**
   * Sold lines still waiting for a delivery to cover them (a negative-stock sale, Q06) have no
   * batch cost yet: profit on them is overstated until a GRN covers them, then they are costed at
   * the delivered batch. The count of lines still open lets the owner see that.
   */
  uncostedLines: number;
}

interface FactRow {
  k: string;
  label: string | null;
  sales_count: number;
  qty_base: number;
  revenue: number;
  cost: number;
  uncosted: number;
}

/**
 * Batch cost of one sale line (alias `sl`). A line from a batch carries it (`cost_base`). A line
 * sold on no stock (Q06) has no batch and `cost_base = 0`; once a delivery covers it, that
 * delivery books `negative_reconcile` movements against the line's movement, and the cost is
 * those quantities at the cost of the batches they were taken from. Only the part still open
 * stays uncosted (`SALE_LINE_OPEN_QTY_SQL`).
 */
export const SALE_LINE_COST_SQL = `CASE WHEN sl.batch_id IS NOT NULL THEN sl.cost_base * sl.qty_base
  ELSE COALESCE((SELECT SUM(-rm.qty_base * rb.cost_per_base_unit)
                 FROM stock_movements rm JOIN batches rb ON rb.id = rm.batch_id
                 WHERE rm.ref_type = 'negative_reconcile' AND rm.ref_id = sl.movement_id), 0) END`;

/** Units of a no-stock line that no delivery has covered yet (0 for a line from a batch). */
export const SALE_LINE_OPEN_QTY_SQL = `CASE WHEN sl.batch_id IS NOT NULL THEN 0
  ELSE sl.qty_base - COALESCE((SELECT SUM(-rm.qty_base)
                               FROM stock_movements rm
                               WHERE rm.ref_type = 'negative_reconcile' AND rm.ref_id = sl.movement_id), 0) END`;

/**
 * The shared "fact" rows behind every sales/profit report: one row per sold line, plus one
 * negative row per credit-note line (a wholesale return reduces revenue and gives back its batch
 * cost). Sales that were voided or fully refunded are left out: they net to zero.
 *
 * Reads the `sales` / `sale_lines` / `credit_note_lines` projections only (no ledger replay).
 */
export function salesFacts(
  fromIso: string,
  toExclusiveIso: string,
  channel: SalesChannelFilter,
  includeCosts = true,
) {
  const channelSale = channel === 'all' ? sql`` : sql` AND s.channel = ${channel}`;
  // Credit notes are always wholesale, so a retail-only view has none.
  const creditCols =
    channel === 'retail'
      ? sql`SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0`
      : sql`
        SELECT ${sql.raw(SQL_KAMPALA_DAY('sd.created_at'))},
               cl.product_id,
               os.cashier_id,
               'wholesale',
               NULL,
               0,
               -cl.qty_base,
               -cl.line_total,
               ${includeCosts ? sql`-(cl.qty_base * ol.cost_base)` : sql`0`}
        FROM credit_note_lines cl
        JOIN sales_documents sd ON sd.id = cl.document_id
        JOIN sale_lines ol ON ol.id = cl.original_line_id
        JOIN sales os ON os.id = ol.sale_id
        WHERE sd.kind = 'credit_note'
          AND sd.created_at >= ${fromIso} AND sd.created_at < ${toExclusiveIso}`;
  return sql`
    SELECT ${sql.raw(SQL_KAMPALA_DAY('s.created_at'))} AS day,
           sl.product_id AS product_id,
           s.cashier_id AS cashier_id,
           s.channel AS channel,
           s.id AS sale_id,
           ${includeCosts ? sql.raw(SALE_LINE_OPEN_QTY_SQL) : sql`0`} AS open_qty,
           sl.qty_base AS qty_base,
           sl.qty * sl.unit_price - sl.discount AS revenue,
           ${includeCosts ? sql.raw(SALE_LINE_COST_SQL) : sql`0`} AS cost
    FROM sale_lines sl
    JOIN sales s ON s.id = sl.sale_id
    WHERE s.status = 'completed'
      AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}${channelSale}
    UNION ALL
    ${creditCols}`;
}

export interface DailySalesSummary {
  salesCount: number;
  revenueUgx: number;
  staff: { id: string; name: string; salesCount: number; revenueUgx: number }[];
}

/** A one-day snapshot for the dashboard, using the same facts as the sales report. */
export async function dailySalesSummary(
  db: Kysely<LedgerDatabase>,
  params: { day: string; actorUserId: string; includeStaff: boolean },
): Promise<DailySalesSummary> {
  await requireReportAccess(db, params.actorUserId);
  const { fromIso, toExclusiveIso } = rangeBounds({ fromDay: params.day, toDay: params.day });
  const group = params.includeStaff ? sql`GROUP BY f.cashier_id` : sql``;
  const staff = params.includeStaff
    ? sql`f.cashier_id AS id, u.display_name AS name,`
    : sql`NULL AS id, NULL AS name,`;
  const join = params.includeStaff ? sql`LEFT JOIN users u ON u.id = f.cashier_id` : sql``;
  const { rows } = await sql<{
    id: string | null;
    name: string | null;
    salesCount: number;
    revenueUgx: number;
  }>`
    WITH f AS (${salesFacts(fromIso, toExclusiveIso, 'all')})
    SELECT ${staff} COUNT(DISTINCT f.sale_id) AS salesCount,
           COALESCE(SUM(f.revenue), 0) AS revenueUgx
    FROM f ${join}
    ${group}
    ORDER BY salesCount DESC, name, id`.execute(db);

  // A sale has just one cashier, so the per-cashier counts add up to the day total.
  return {
    salesCount: rows.reduce((sum, row) => sum + row.salesCount, 0),
    revenueUgx: rows.reduce((sum, row) => sum + row.revenueUgx, 0),
    staff: rows.flatMap((row) =>
      row.id === null ? [] : [{ ...row, id: row.id, name: row.name ?? 'Unknown staff member' }],
    ),
  };
}

function toRow(
  key: string,
  label: string,
  r: { sales: number; qty: number; revenue: number; cost: number },
  costsHidden: boolean,
): SalesReportRow {
  const profit = r.revenue - r.cost;
  return {
    key,
    label,
    salesCount: r.sales,
    qtyBase: r.qty,
    revenueUgx: r.revenue,
    costUgx: costsHidden ? null : r.cost,
    profitUgx: costsHidden ? null : profit,
    marginBps: costsHidden ? null : ratioBps(profit, r.revenue),
  };
}

export function productLabel(p: {
  brand_name: string;
  strength_value?: string | null;
  strength_unit?: string | null;
  dosage_form?: string | null;
}): string {
  const strength = p.strength_value ? `${p.strength_value}${p.strength_unit ?? ''}` : '';
  return [p.brand_name, strength, p.dosage_form ?? ''].filter((x) => x !== '').join(' ');
}

const PRODUCT_LABEL_SQL = `p.brand_name || CASE WHEN p.strength_value IS NOT NULL AND p.strength_value <> '' THEN ' ' || p.strength_value || COALESCE(p.strength_unit, '') ELSE '' END || CASE WHEN p.dosage_form IS NOT NULL AND p.dosage_form <> '' THEN ' ' || p.dosage_form ELSE '' END`;

interface SalesChartParams extends DayRange {
  channel: SalesChannelFilter;
  actorUserId: string | null;
}

const MAX_TREND_POINTS = 90;
export const TOP_SALES_PRODUCTS = 10;

interface SalesChartTotals {
  salesCount: number;
  revenueUgx: number;
}

export interface SalesTrend {
  points: (DayRange & SalesChartTotals)[];
  totals: SalesChartTotals;
  prior: (DayRange & SalesChartTotals) | null;
}

/** The sales report facts in at most 90 successive Kampala date buckets. */
export async function salesTrendReport(
  db: Kysely<LedgerDatabase>,
  params: SalesChartParams & { nowMs: number },
): Promise<SalesTrend> {
  await requireReportAccess(db, params.actorUserId);
  const { fromDay, toDay } = params;
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const days = diffDaysIso(fromDay, toDay) + 1;
  const stepDays = Math.ceil(days / MAX_TREND_POINTS);
  const priorFrom = toDay < toKampalaIsoDate(params.nowMs) ? addDaysIso(fromDay, -days) : null;
  const priorStart = priorFrom && /^\d{4}-\d{2}-\d{2}$/.test(priorFrom) ? priorFrom : null;
  const startIso = priorStart ? rangeBounds({ fromDay: priorStart, toDay }).fromIso : fromIso;
  const { rows } = await sql<SalesChartTotals & { bucket: number }>`
    WITH f AS (${salesFacts(startIso, toExclusiveIso, params.channel, false)})
    SELECT CASE WHEN day < ${fromDay} THEN -1
                ELSE CAST((julianday(day) - julianday(${fromDay})) / ${stepDays} AS INTEGER) END AS bucket,
           COUNT(DISTINCT sale_id) AS salesCount, SUM(revenue) AS revenueUgx
    FROM f
    GROUP BY bucket
    ORDER BY bucket`.execute(db);

  const byBucket = new Map(rows.map((r) => [r.bucket, r]));
  const totals = { salesCount: 0, revenueUgx: 0 };
  if (!rows.some((r) => r.bucket >= 0)) return { points: [], totals, prior: null };
  const points = Array.from({ length: Math.ceil(days / stepDays) }, (_, i) => {
    const { salesCount = 0, revenueUgx = 0 } = byBucket.get(i) ?? {};
    totals.salesCount += salesCount;
    totals.revenueUgx += revenueUgx;
    return {
      fromDay: addDaysIso(fromDay, i * stepDays),
      toDay: addDaysIso(fromDay, Math.min((i + 1) * stepDays, days) - 1),
      salesCount,
      revenueUgx,
    };
  });
  const prior = byBucket.get(-1);
  return {
    points,
    totals,
    prior:
      priorStart && prior
        ? {
            fromDay: priorStart,
            toDay: addDaysIso(fromDay, -1),
            salesCount: prior.salesCount,
            revenueUgx: prior.revenueUgx,
          }
        : null,
  };
}

/** Top products use the sales report's revenue sort and the grand total before the limit. */
export async function topSalesProductsReport(
  db: Kysely<LedgerDatabase>,
  params: SalesChartParams,
): Promise<{ points: { key: string; label: string; revenueUgx: number }[]; totalUgx: number }> {
  await requireReportAccess(db, params.actorUserId);
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const { rows } = await sql<{
    key: string | null;
    label: string | null;
    revenueUgx: number | null;
    totalUgx: number;
  }>`
    WITH f AS (${salesFacts(fromIso, toExclusiveIso, params.channel, false)}),
    by_product AS (SELECT product_id, SUM(revenue) AS revenue FROM f GROUP BY product_id),
    ranked AS (
      SELECT p.id AS key, ${sql.raw(PRODUCT_LABEL_SQL)} AS label, b.revenue AS revenueUgx
      FROM by_product b JOIN products p ON p.id = b.product_id
      ORDER BY b.revenue DESC, p.id ASC
      LIMIT ${TOP_SALES_PRODUCTS}
    )
    SELECT r.key, r.label, r.revenueUgx, totals.totalUgx
    FROM (SELECT COALESCE(SUM(revenue), 0) AS totalUgx FROM by_product) totals
    LEFT JOIN ranked r ON 1 = 1
    ORDER BY r.revenueUgx DESC, r.key ASC`.execute(db);

  return {
    points: rows.flatMap(({ key, label, revenueUgx }) =>
      key !== null && revenueUgx !== null ? [{ key, label: label ?? key, revenueUgx }] : [],
    ),
    totalUgx: rows[0]?.totalUgx ?? 0,
  };
}

/**
 * Completed sales in the range that sold at least one line: the same sales `salesFacts` counts with
 * `COUNT(DISTINCT sale_id)` (a credit note is not a sale), read from the sales index alone.
 */
async function countSales(
  db: Kysely<LedgerDatabase>,
  fromIso: string,
  toExclusiveIso: string,
  channel: SalesChannelFilter,
): Promise<number> {
  const channelSale = channel === 'all' ? sql`` : sql` AND s.channel = ${channel}`;
  const { rows } = await sql<{ n: number }>`
    SELECT COUNT(*) AS n FROM sales s
    WHERE s.status = 'completed'
      AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}${channelSale}
      AND EXISTS (SELECT 1 FROM sale_lines sl WHERE sl.sale_id = s.id)`.execute(db);
  return rows[0]?.n ?? 0;
}

/**
 * Sales and gross profit (PLAN §11.4) by day, product, category (therapeutic class), staff member
 * or channel (retail / wholesale), batch-cost based: each sold line carries the cost of the batch
 * it came from (FEFO), so profit is real margin, not a margin on the latest purchase price.
 */
export async function salesReport(
  db: Kysely<LedgerDatabase>,
  params: SalesReportParams,
): Promise<SalesReport> {
  const access = await requireReportAccess(db, params.actorUserId);
  const costsHidden = !access.canViewCosts;
  const channel = params.channel ?? 'all';
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const facts = salesFacts(fromIso, toExclusiveIso, channel);

  // Each fact row is grouped first and the names are joined after, on the groups (review R4-P4):
  // joining products and building a label for each of about 130,000 sold lines cost about twice
  // the grouping itself. A category is a product's, so categories are looked up once per product.
  let keyExpr: string;
  let ctes = '';
  let labelJoin = '';
  let labelExpr = 'g.k';
  switch (params.groupBy) {
    case 'day':
      keyExpr = 'f.day';
      break;
    case 'channel':
      keyExpr = 'f.channel';
      break;
    case 'staff':
      keyExpr = 'f.cashier_id';
      labelJoin = 'LEFT JOIN users u ON u.id = g.k';
      labelExpr = 'u.display_name';
      break;
    case 'category':
      ctes = `, cat AS MATERIALIZED (SELECT p.id AS product_id, ${PRODUCT_CATEGORY_SQL} AS category FROM products p)`;
      keyExpr = 'c.category';
      break;
    case 'product':
      keyExpr = 'f.product_id';
      labelJoin = 'LEFT JOIN products p ON p.id = g.k';
      labelExpr = PRODUCT_LABEL_SQL;
      break;
  }
  const catJoin = params.groupBy === 'category' ? 'JOIN cat c ON c.product_id = f.product_id' : '';
  const order = params.groupBy === 'day' ? 'k ASC' : 'revenue DESC, k ASC';

  const res = await sql<FactRow>`
    WITH f AS (${facts})${sql.raw(ctes)},
    g AS (
      SELECT ${sql.raw(keyExpr)} AS k,
             COUNT(DISTINCT f.sale_id) AS sales_count,
             COALESCE(SUM(f.qty_base), 0) AS qty_base,
             COALESCE(SUM(f.revenue), 0) AS revenue,
             COALESCE(SUM(f.cost), 0) AS cost,
             COALESCE(SUM(CASE WHEN f.sale_id IS NOT NULL AND f.open_qty > 0 THEN 1 ELSE 0 END), 0) AS uncosted
      FROM f ${sql.raw(catJoin)}
      GROUP BY k
    )
    SELECT g.k AS k, ${sql.raw(labelExpr)} AS label, g.sales_count, g.qty_base, g.revenue, g.cost,
           g.uncosted
    FROM g ${sql.raw(labelJoin)}
    ORDER BY ${sql.raw(order)}`.execute(db);

  const rows = res.rows.map((r) =>
    toRow(
      r.k,
      r.label ?? r.k,
      { sales: r.sales_count, qty: r.qty_base, revenue: r.revenue, cost: r.cost },
      costsHidden,
    ),
  );

  // The grand total is the sum of the groups: every fact row is in exactly one group. A sale is in
  // one day, channel and staff member's group, so their counts add up too. A sale with several
  // products is counted once in the total, so for product and category the sales are counted on
  // their own, without scanning the sold lines a second time (review R4-P4).
  const sum = (pick: (r: FactRow) => number) => res.rows.reduce((a, r) => a + pick(r), 0);
  const splitsSales = params.groupBy === 'product' || params.groupBy === 'category';
  const salesCount = splitsSales
    ? await countSales(db, fromIso, toExclusiveIso, channel)
    : sum((r) => r.sales_count);
  const uncosted = sum((r) => r.uncosted);

  return {
    params: { fromDay: params.fromDay, toDay: params.toDay, groupBy: params.groupBy, channel },
    rows,
    totals: toRow(
      'total',
      'Total',
      {
        sales: salesCount,
        qty: sum((r) => r.qty_base),
        revenue: sum((r) => r.revenue),
        cost: sum((r) => r.cost),
      },
      costsHidden,
    ),
    costsHidden,
    uncostedLines: costsHidden ? 0 : uncosted,
  };
}

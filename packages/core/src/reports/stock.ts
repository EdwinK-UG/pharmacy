import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { addMonthsIso } from '../pricing.js';
import { toKampalaIsoDate } from '../fefo.js';
import { NO_EXPIRY_DATE, PRODUCT_CATEGORY_SQL } from '../product-kind.js';
import { requireReportAccess } from './access.js';
import {
  addDaysIso,
  addMonthsToMonth,
  diffDaysIso,
  hlcBounds,
  monthOf,
  rangeBounds,
  ratioBps,
  resolveAsOfDay,
  SQL_KAMPALA_MONTH,
  type DayRange,
} from './dates.js';
import { productLabel, SALE_LINE_COST_SQL } from './sales.js';

/**
 * One price per base unit for every product: the unit with the smallest `base_qty` (the base unit,
 * `base_qty = 1`, in every seeded and quick-added product). Retail value of a batch is then
 * `(qty × sell_price + base_qty / 2) / base_qty` in integer arithmetic: no floats, per-batch
 * half-up rounding, so every report sums to the same figure.
 */
const BASE_PRICE_CTE = `
  base_price AS (
    SELECT product_id, sell_price, MIN(base_qty) AS base_qty
    FROM product_units
    GROUP BY product_id
  )`;
const RETAIL_OF = (qty: string): string =>
  `((${qty} * COALESCE(bp.sell_price, 0) + COALESCE(bp.base_qty, 1) / 2) / COALESCE(bp.base_qty, 1))`;

// ---------------------------------------------------------------------------------------------
// Stock valuation
// ---------------------------------------------------------------------------------------------

export type ValuationGroupBy = 'product' | 'category';

export interface StockValuationRow {
  key: string;
  label: string;
  category: string;
  batches: number;
  qtyBase: number;
  /** Batch cost × quantity. `null` without `costs.view`. */
  costUgx: number | null;
  retailUgx: number;
  /** Retail minus cost (the margin sitting on the shelf). `null` without `costs.view`. */
  potentialProfitUgx: number | null;
}

export interface StockValuationReport {
  groupBy: ValuationGroupBy;
  asOfDay: string;
  rows: StockValuationRow[];
  totals: StockValuationRow;
  /** How much of the total is stock that cannot be sold today. */
  unsellable: {
    expiredCostUgx: number | null;
    expiredRetailUgx: number;
    blockedCostUgx: number | null;
    blockedRetailUgx: number;
  };
  costsHidden: boolean;
}

interface ValRow {
  k: string;
  label: string;
  category: string;
  batches: number;
  qty: number;
  cost: number;
  retail: number;
}

/**
 * Stock valuation at cost and at retail (PLAN §11.4), from the `stock_levels` projection: every
 * batch with stock on hand, valued at its own cost per base unit and at today's selling price of
 * the base unit. Expired batches and quarantined/recalled/damaged batches are included (they are
 * physically there) and shown separately, so the owner sees how much of the total is not
 * sellable.
 */
export async function stockValuationReport(
  db: Kysely<LedgerDatabase>,
  params: {
    groupBy?: ValuationGroupBy;
    asOfDay?: string;
    actorUserId?: string | null;
    /** For tests: the clock the "not before today" rule reads. */
    nowMs?: number;
  },
): Promise<StockValuationReport> {
  const access = await requireReportAccess(db, params.actorUserId);
  const costsHidden = !access.canViewCosts;
  const groupBy = params.groupBy ?? 'product';
  const asOfDay = resolveAsOfDay(params.asOfDay, params.nowMs);

  const cat = PRODUCT_CATEGORY_SQL;
  const keyExpr = groupBy === 'product' ? 'p.id' : cat;
  const labelExpr =
    groupBy === 'product'
      ? `p.brand_name || CASE WHEN p.strength_value IS NOT NULL AND p.strength_value <> '' THEN ' ' || p.strength_value || COALESCE(p.strength_unit, '') ELSE '' END || CASE WHEN p.dosage_form IS NOT NULL AND p.dosage_form <> '' THEN ' ' || p.dosage_form ELSE '' END`
      : cat;

  const res = await sql<ValRow>`
    WITH ${sql.raw(BASE_PRICE_CTE)}
    SELECT ${sql.raw(keyExpr)} AS k,
           MIN(${sql.raw(labelExpr)}) AS label,
           MIN(${sql.raw(cat)}) AS category,
           COUNT(*) AS batches,
           SUM(sl.qty_base) AS qty,
           SUM(sl.qty_base * b.cost_per_base_unit) AS cost,
           SUM(${sql.raw(RETAIL_OF('sl.qty_base'))}) AS retail
    FROM stock_levels sl
    JOIN batches b ON b.id = sl.batch_id
    JOIN products p ON p.id = sl.product_id
    LEFT JOIN base_price bp ON bp.product_id = sl.product_id
    WHERE sl.qty_base > 0
    GROUP BY k
    ORDER BY ${sql.raw(
      groupBy === 'product'
        ? 'label ASC, k ASC'
        : // Without `costs.view` the order must not reveal which category cost most.
          `${costsHidden ? 'retail' : 'cost'} DESC, k ASC`,
    )}`.execute(db);

  const row = (
    key: string,
    label: string,
    category: string,
    r: Omit<ValRow, 'k' | 'label' | 'category'>,
  ) => ({
    key,
    label,
    category,
    batches: r.batches,
    qtyBase: r.qty,
    costUgx: costsHidden ? null : r.cost,
    retailUgx: r.retail,
    potentialProfitUgx: costsHidden ? null : r.retail - r.cost,
  });
  const rows = res.rows.map((r) => row(r.k, r.label, r.category, r));
  const sum = res.rows.reduce(
    (a, r) => ({
      batches: a.batches + r.batches,
      qty: a.qty + r.qty,
      cost: a.cost + r.cost,
      retail: a.retail + r.retail,
    }),
    { batches: 0, qty: 0, cost: 0, retail: 0 },
  );

  const split = await sql<{ kind: string; cost: number; retail: number }>`
    WITH ${sql.raw(BASE_PRICE_CTE)}
    SELECT CASE WHEN b.status = 'expired' OR b.expiry_date < ${asOfDay} THEN 'expired'
                WHEN b.status IN ('quarantined', 'recalled', 'damaged') THEN 'blocked'
                ELSE 'sellable' END AS kind,
           SUM(sl.qty_base * b.cost_per_base_unit) AS cost,
           SUM(${sql.raw(RETAIL_OF('sl.qty_base'))}) AS retail
    FROM stock_levels sl
    JOIN batches b ON b.id = sl.batch_id
    LEFT JOIN base_price bp ON bp.product_id = sl.product_id
    WHERE sl.qty_base > 0
    GROUP BY kind`.execute(db);
  const by = new Map(split.rows.map((r) => [r.kind, r]));
  const exp = by.get('expired');
  const blk = by.get('blocked');

  return {
    groupBy,
    asOfDay,
    rows,
    totals: row('total', 'Total', '', sum),
    unsellable: {
      expiredCostUgx: costsHidden ? null : (exp?.cost ?? 0),
      expiredRetailUgx: exp?.retail ?? 0,
      blockedCostUgx: costsHidden ? null : (blk?.cost ?? 0),
      blockedRetailUgx: blk?.retail ?? 0,
    },
    costsHidden,
  };
}

// ---------------------------------------------------------------------------------------------
// Expiry value at risk
// ---------------------------------------------------------------------------------------------

export interface ExpiryRiskMonth {
  /** `YYYY-MM` of the expiry date; `later` for beyond the horizon. */
  month: string;
  label: string;
  /** Expired before the first of the current month, or this month's batches already past expiry. */
  alreadyExpired: boolean;
  batches: number;
  qtyBase: number;
  costUgx: number | null;
  retailUgx: number;
}

export interface ExpiryRiskReport {
  asOfDay: string;
  horizonMonths: number;
  months: ExpiryRiskMonth[];
  totals: { batches: number; qtyBase: number; costUgx: number | null; retailUgx: number };
  /** Already expired stock, valued: money that has been lost on paper but is still on the shelf. */
  expired: { batches: number; costUgx: number | null; retailUgx: number };
  costsHidden: boolean;
}

export interface ExpiryRiskBatch {
  batchId: string;
  productId: string;
  product: string;
  batchNo: string;
  expiryDate: string;
  status: string;
  qtyBase: number;
  costUgx: number | null;
  retailUgx: number;
  supplier: string | null;
  /** Last day to send it back, from the supplier's return window (`return_policy_months`). */
  returnByDay: string | null;
}

/**
 * Near-expiry value at risk (PLAN §1.2 #2), by expiry month: what stock expires when, valued at
 * cost and at retail, so the owner can return, promote or transfer it in time. Expired stock still
 * on hand is its own first row. Months beyond `horizonMonths` (default 12) roll into "later".
 */
export async function expiryRiskReport(
  db: Kysely<LedgerDatabase>,
  params: {
    asOfDay?: string;
    horizonMonths?: number;
    actorUserId?: string | null;
    nowMs?: number;
  },
): Promise<ExpiryRiskReport> {
  const access = await requireReportAccess(db, params.actorUserId);
  const costsHidden = !access.canViewCosts;
  const asOfDay = resolveAsOfDay(params.asOfDay, params.nowMs);
  const horizon = Math.min(Math.max(Math.trunc(params.horizonMonths ?? 12), 1), 60);
  const thisMonth = monthOf(asOfDay);
  const lastMonth = addMonthsToMonth(thisMonth, horizon - 1);

  const res = await sql<{ m: string; batches: number; qty: number; cost: number; retail: number }>`
    WITH ${sql.raw(BASE_PRICE_CTE)}
    SELECT substr(b.expiry_date, 1, 7) AS m,
           COUNT(*) AS batches,
           SUM(sl.qty_base) AS qty,
           SUM(sl.qty_base * b.cost_per_base_unit) AS cost,
           SUM(${sql.raw(RETAIL_OF('sl.qty_base'))}) AS retail
    FROM stock_levels sl
    JOIN batches b ON b.id = sl.batch_id
    LEFT JOIN base_price bp ON bp.product_id = sl.product_id
    WHERE sl.qty_base > 0 AND b.expiry_date <> ${NO_EXPIRY_DATE}
    GROUP BY m
    ORDER BY m`.execute(db);

  const months: ExpiryRiskMonth[] = [];
  const bucket = new Map<string, ExpiryRiskMonth>();
  const push = (key: string, label: string, already: boolean): ExpiryRiskMonth => {
    let b = bucket.get(key);
    if (!b) {
      b = {
        month: key,
        label,
        alreadyExpired: already,
        batches: 0,
        qtyBase: 0,
        costUgx: costsHidden ? null : 0,
        retailUgx: 0,
      };
      bucket.set(key, b);
    }
    return b;
  };
  // Batches already past their expiry day within the current month are split off the month.
  const pastInMonth = await sql<{ batches: number; qty: number; cost: number; retail: number }>`
    WITH ${sql.raw(BASE_PRICE_CTE)}
    SELECT COUNT(*) AS batches, COALESCE(SUM(sl.qty_base), 0) AS qty,
           COALESCE(SUM(sl.qty_base * b.cost_per_base_unit), 0) AS cost,
           COALESCE(SUM(${sql.raw(RETAIL_OF('sl.qty_base'))}), 0) AS retail
    FROM stock_levels sl
    JOIN batches b ON b.id = sl.batch_id
    LEFT JOIN base_price bp ON bp.product_id = sl.product_id
    WHERE sl.qty_base > 0 AND substr(b.expiry_date, 1, 7) = ${thisMonth} AND b.expiry_date < ${asOfDay}`.execute(
    db,
  );
  const pim = pastInMonth.rows[0];

  const addTo = (
    b: ExpiryRiskMonth,
    r: { batches: number; qty: number; cost: number; retail: number },
  ) => {
    b.batches += r.batches;
    b.qtyBase += r.qty;
    if (b.costUgx !== null) b.costUgx += r.cost;
    b.retailUgx += r.retail;
  };

  const expiredBucket = push('expired', 'Already expired', true);
  for (const r of res.rows) {
    if (r.m < thisMonth) {
      addTo(expiredBucket, r);
    } else if (r.m > lastMonth) {
      addTo(push('later', 'Later', false), r);
    } else {
      const label = r.m;
      const b = push(r.m, label, false);
      addTo(b, r);
    }
  }
  if (pim && pim.batches > 0) {
    addTo(expiredBucket, pim);
    const cur = bucket.get(thisMonth);
    if (cur) {
      cur.batches -= pim.batches;
      cur.qtyBase -= pim.qty;
      if (cur.costUgx !== null) cur.costUgx -= pim.cost;
      cur.retailUgx -= pim.retail;
    }
  }
  // Every month of the horizon is listed, even an empty one, so gaps are visible.
  for (let i = 0; i < horizon; i += 1) {
    const m = addMonthsToMonth(thisMonth, i);
    push(m, m, false);
  }
  const later = bucket.get('later');
  const ordered = [
    expiredBucket,
    ...[...bucket.values()]
      .filter((b) => /^\d{4}-\d{2}$/.test(b.month))
      .sort((a, b) => a.month.localeCompare(b.month)),
    ...(later ? [later] : []),
  ];
  for (const b of ordered) months.push(b);

  const totals = months.reduce(
    (a, b) => ({
      batches: a.batches + b.batches,
      qtyBase: a.qtyBase + b.qtyBase,
      costUgx: a.costUgx === null ? null : a.costUgx + (b.costUgx ?? 0),
      retailUgx: a.retailUgx + b.retailUgx,
    }),
    {
      batches: 0,
      qtyBase: 0,
      costUgx: costsHidden ? null : 0,
      retailUgx: 0,
    } as ExpiryRiskReport['totals'],
  );
  return {
    asOfDay,
    horizonMonths: horizon,
    months,
    totals,
    expired: {
      batches: expiredBucket.batches,
      costUgx: expiredBucket.costUgx,
      retailUgx: expiredBucket.retailUgx,
    },
    costsHidden,
  };
}

/** The batches behind one row of the expiry report (`month` is `YYYY-MM`, `expired` or `later`). */
export async function expiryRiskBatches(
  db: Kysely<LedgerDatabase>,
  params: {
    month: string;
    asOfDay?: string;
    horizonMonths?: number;
    actorUserId?: string | null;
    limit?: number;
    nowMs?: number;
  },
): Promise<ExpiryRiskBatch[]> {
  const access = await requireReportAccess(db, params.actorUserId);
  const asOfDay = resolveAsOfDay(params.asOfDay, params.nowMs);
  const horizon = Math.min(Math.max(Math.trunc(params.horizonMonths ?? 12), 1), 60);
  const thisMonth = monthOf(asOfDay);
  const lastMonth = addMonthsToMonth(thisMonth, horizon - 1);
  const limit = Math.min(Math.max(Math.trunc(params.limit ?? 500), 1), 5000);

  let where: ReturnType<typeof sql>;
  if (params.month === 'expired') {
    where = sql`b.expiry_date < ${asOfDay}`;
  } else if (params.month === 'later') {
    where = sql`substr(b.expiry_date, 1, 7) > ${lastMonth} AND b.expiry_date <> ${NO_EXPIRY_DATE}`;
  } else if (/^\d{4}-\d{2}$/.test(params.month)) {
    where =
      params.month === thisMonth
        ? sql`substr(b.expiry_date, 1, 7) = ${params.month} AND b.expiry_date >= ${asOfDay}`
        : sql`substr(b.expiry_date, 1, 7) = ${params.month}`;
  } else {
    throw new Error(`Invalid expiry month: ${params.month}`);
  }

  const res = await sql<{
    batch_id: string;
    product_id: string;
    brand_name: string;
    strength_value: string | null;
    strength_unit: string | null;
    dosage_form: string | null;
    batch_no: string;
    expiry_date: string;
    status: string;
    qty: number;
    cost: number;
    retail: number;
    supplier: string | null;
    return_policy_months: number | null;
  }>`
    WITH ${sql.raw(BASE_PRICE_CTE)}
    SELECT b.id AS batch_id, p.id AS product_id, p.brand_name, p.strength_value, p.strength_unit,
           p.dosage_form, b.batch_no, b.expiry_date, b.status,
           sl.qty_base AS qty,
           sl.qty_base * b.cost_per_base_unit AS cost,
           ${sql.raw(RETAIL_OF('sl.qty_base'))} AS retail,
           s.name AS supplier, s.return_policy_months
    FROM stock_levels sl
    JOIN batches b ON b.id = sl.batch_id
    JOIN products p ON p.id = sl.product_id
    LEFT JOIN suppliers s ON s.id = b.supplier_id
    LEFT JOIN base_price bp ON bp.product_id = sl.product_id
    WHERE sl.qty_base > 0 AND ${where}
    ORDER BY ${sql.raw(access.canViewCosts ? 'cost' : 'retail')} DESC, b.expiry_date ASC, b.id ASC
    LIMIT ${limit}`.execute(db);

  return res.rows.map((r) => ({
    batchId: r.batch_id,
    productId: r.product_id,
    product: productLabel(r),
    batchNo: r.batch_no,
    expiryDate: r.expiry_date,
    status: r.status,
    qtyBase: r.qty,
    costUgx: access.canViewCosts ? r.cost : null,
    retailUgx: r.retail,
    supplier: r.supplier,
    returnByDay:
      r.return_policy_months !== null ? addMonthsIso(r.expiry_date, -r.return_policy_months) : null,
  }));
}

// ---------------------------------------------------------------------------------------------
// Fast / slow movers and dead stock
// ---------------------------------------------------------------------------------------------

export interface MoverRow {
  productId: string;
  product: string;
  category: string;
  qtyBase: number;
  revenueUgx: number;
  onHandQtyBase: number;
  onHandCostUgx: number | null;
  onHandRetailUgx: number;
  /** Whole days the stock on hand would last at this period's pace (`null` = no sales). */
  daysOfCover: number | null;
  lastSoldDay: string | null;
}

export interface MoversReport {
  fromDay: string;
  toDay: string;
  periodDays: number;
  deadDays: number;
  slowCoverDays: number;
  /** Best sellers by revenue in the period. */
  fast: MoverRow[];
  /** Selling, but more stock on hand than `slowCoverDays` of sales: money sitting on the shelf. */
  slow: MoverRow[];
  /** Stock on hand and nothing sold for `deadDays` (or ever). */
  dead: MoverRow[];
  deadTotals: { products: number; costUgx: number | null; retailUgx: number };
  costsHidden: boolean;
}

/**
 * Fast and slow movers and dead stock (PLAN §1.2 #5, §11.4). "Fast" ranks by revenue (units are
 * not comparable across tablets and bottles). "Slow" is stock that would take longer than
 * `slowCoverDays` to sell at the period's pace. "Dead" is stock on hand with no sale for
 * `deadDays`. Sales that were voided or refunded do not count.
 */
export async function moversReport(
  db: Kysely<LedgerDatabase>,
  params: DayRange & {
    deadDays?: number;
    slowCoverDays?: number;
    limit?: number;
    actorUserId?: string | null;
  },
): Promise<MoversReport> {
  const access = await requireReportAccess(db, params.actorUserId);
  const costsHidden = !access.canViewCosts;
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const periodDays = diffDaysIso(params.fromDay, params.toDay) + 1;
  const deadDays = Math.max(Math.trunc(params.deadDays ?? 180), 1);
  const slowCover = Math.max(Math.trunc(params.slowCoverDays ?? 180), 1);
  const limit = Math.min(Math.max(Math.trunc(params.limit ?? 50), 1), 1000);
  const deadFromIso = rangeBounds({
    fromDay: addDaysIso(params.toDay, -(deadDays - 1)),
    toDay: params.toDay,
  }).fromIso;

  type Raw = {
    product_id: string;
    brand_name: string;
    strength_value: string | null;
    strength_unit: string | null;
    dosage_form: string | null;
    category: string;
    sold_qty: number;
    revenue: number;
    on_hand: number;
    on_hand_cost: number;
    on_hand_retail: number;
    last_sold: string | null;
    sold_recent: number;
  };

  // Per-product sales in the period, last sale ever, and stock on hand: three small aggregates
  // over indexed projections, joined by product.
  const res = await sql<Raw>`
    WITH ${sql.raw(BASE_PRICE_CTE)},
    period AS (
      SELECT sl.product_id AS product_id, SUM(sl.qty_base) AS sold_qty,
             SUM(sl.qty * sl.unit_price - sl.discount) AS revenue
      FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
      WHERE s.status = 'completed' AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
      GROUP BY sl.product_id
    ),
    -- Sales first, then their lines (review R4-P3): left to itself, SQLite walks every sale line
    -- in product order to skip the GROUP BY sort and looks each sale up by its text id, about
    -- three times slower on a 2-year ledger. CROSS JOIN keeps this order.
    last_sale AS (
      SELECT sl.product_id AS product_id, MAX(s.created_at) AS last_sold,
             SUM(CASE WHEN s.created_at >= ${deadFromIso} AND s.created_at < ${toExclusiveIso} THEN 1 ELSE 0 END) AS sold_recent
      FROM sales s CROSS JOIN sale_lines sl ON sl.sale_id = s.id
      WHERE s.status = 'completed' AND s.created_at < ${toExclusiveIso}
      GROUP BY sl.product_id
    ),
    stock AS (
      SELECT sl.product_id AS product_id, SUM(sl.qty_base) AS on_hand,
             SUM(sl.qty_base * b.cost_per_base_unit) AS on_hand_cost,
             SUM(${sql.raw(RETAIL_OF('sl.qty_base'))}) AS on_hand_retail
      FROM stock_levels sl JOIN batches b ON b.id = sl.batch_id
      LEFT JOIN base_price bp ON bp.product_id = sl.product_id
      WHERE sl.qty_base > 0
      GROUP BY sl.product_id
    )
    SELECT p.id AS product_id, p.brand_name, p.strength_value, p.strength_unit, p.dosage_form,
           ${sql.raw(PRODUCT_CATEGORY_SQL)} AS category,
           COALESCE(pe.sold_qty, 0) AS sold_qty, COALESCE(pe.revenue, 0) AS revenue,
           COALESCE(st.on_hand, 0) AS on_hand, COALESCE(st.on_hand_cost, 0) AS on_hand_cost,
           COALESCE(st.on_hand_retail, 0) AS on_hand_retail,
           ls.last_sold AS last_sold, COALESCE(ls.sold_recent, 0) AS sold_recent
    FROM products p
    LEFT JOIN period pe ON pe.product_id = p.id
    LEFT JOIN last_sale ls ON ls.product_id = p.id
    LEFT JOIN stock st ON st.product_id = p.id
    WHERE pe.product_id IS NOT NULL OR st.product_id IS NOT NULL`.execute(db);

  const toMover = (r: Raw): MoverRow => ({
    productId: r.product_id,
    product: productLabel(r),
    category: r.category,
    qtyBase: r.sold_qty,
    revenueUgx: r.revenue,
    onHandQtyBase: r.on_hand,
    onHandCostUgx: costsHidden ? null : r.on_hand_cost,
    onHandRetailUgx: r.on_hand_retail,
    daysOfCover: r.sold_qty > 0 ? Math.floor((r.on_hand * periodDays) / r.sold_qty) : null,
    lastSoldDay: r.last_sold ? toKampalaIsoDate(r.last_sold) : null,
  });

  const byRevenue = (a: Raw, b: Raw) =>
    b.revenue - a.revenue ||
    a.brand_name.localeCompare(b.brand_name) ||
    a.product_id.localeCompare(b.product_id);
  const fast = res.rows
    .filter((r) => r.sold_qty > 0)
    .sort(byRevenue)
    .slice(0, limit);
  const slowAll = res.rows.filter(
    (r) =>
      r.sold_qty > 0 &&
      r.on_hand > 0 &&
      Math.floor((r.on_hand * periodDays) / r.sold_qty) > slowCover,
  );
  const slow = slowAll
    .sort(
      (a, b) =>
        (costsHidden ? b.on_hand_retail - a.on_hand_retail : b.on_hand_cost - a.on_hand_cost) ||
        a.product_id.localeCompare(b.product_id),
    )
    .slice(0, limit);
  const deadAll = res.rows.filter((r) => r.on_hand > 0 && r.sold_recent === 0);
  deadAll.sort(
    (a, b) =>
      (costsHidden ? b.on_hand_retail - a.on_hand_retail : b.on_hand_cost - a.on_hand_cost) ||
      a.product_id.localeCompare(b.product_id),
  );
  return {
    fromDay: params.fromDay,
    toDay: params.toDay,
    periodDays,
    deadDays,
    slowCoverDays: slowCover,
    fast: fast.map(toMover),
    slow: slow.map(toMover),
    dead: deadAll.slice(0, limit).map(toMover),
    deadTotals: {
      products: deadAll.length,
      costUgx: costsHidden ? null : deadAll.reduce((a, r) => a + r.on_hand_cost, 0),
      retailUgx: deadAll.reduce((a, r) => a + r.on_hand_retail, 0),
    },
    costsHidden,
  };
}

// ---------------------------------------------------------------------------------------------
// Expiry (and damage) losses over time
// ---------------------------------------------------------------------------------------------

export interface LossMonthRow {
  month: string;
  expiredQtyBase: number;
  damagedQtyBase: number;
  disposedQtyBase: number;
  expiredCostUgx: number | null;
  damagedCostUgx: number | null;
  disposedCostUgx: number | null;
  totalCostUgx: number | null;
  totalRetailUgx: number;
  /** Cost of goods sold that month, for scale. */
  cogsUgx: number | null;
  /** Losses as a share of cost of goods sold, in basis points. */
  lossBps: number | null;
}

export interface ExpiryLossesReport {
  fromDay: string;
  toDay: string;
  rows: LossMonthRow[];
  totals: Omit<LossMonthRow, 'month'>;
  costsHidden: boolean;
}

/**
 * Expiry losses over time (PLAN §11.4: "shows the ROI of the system"): stock written off as
 * expired, damaged or disposed, by month, valued at the cost of the batch written off, against
 * what was sold that month. A falling line is FEFO and the expiry alerts doing their job.
 */
export async function expiryLossesReport(
  db: Kysely<LedgerDatabase>,
  params: DayRange & { actorUserId?: string | null },
): Promise<ExpiryLossesReport> {
  const access = await requireReportAccess(db, params.actorUserId);
  const costsHidden = !access.canViewCosts;
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const { fromHlc, toHlcExclusive } = hlcBounds(params);
  const monthExpr = `substr(datetime(CAST(substr(o.hlc, 1, 13) AS INTEGER) / 1000, 'unixepoch', '+3 hours'), 1, 7)`;

  const res = await sql<{ m: string; type: string; qty: number; cost: number; retail: number }>`
    WITH ${sql.raw(BASE_PRICE_CTE)}
    SELECT ${sql.raw(monthExpr)} AS m, mv.type AS type,
           SUM(-mv.qty_base) AS qty,
           SUM(-mv.qty_base * b.cost_per_base_unit) AS cost,
           SUM(${sql.raw(RETAIL_OF('(-mv.qty_base)'))}) AS retail
    FROM stock_movements mv
    JOIN ops o ON o.id = mv.op_id
    JOIN batches b ON b.id = mv.batch_id
    LEFT JOIN base_price bp ON bp.product_id = mv.product_id
    WHERE mv.type IN ('expire_writeoff', 'damage', 'dispose')
      AND o.hlc >= ${fromHlc} AND o.hlc < ${toHlcExclusive}
    GROUP BY m, mv.type
    ORDER BY m`.execute(db);

  const cogs = await sql<{ m: string; cost: number }>`
    SELECT ${sql.raw(SQL_KAMPALA_MONTH('s.created_at'))} AS m, SUM(${sql.raw(SALE_LINE_COST_SQL)}) AS cost
    FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
    WHERE s.status = 'completed' AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
    GROUP BY m`.execute(db);
  const cogsBy = new Map(cogs.rows.map((r) => [r.m, r.cost]));

  const months = new Map<string, LossMonthRow>();
  const blank = (month: string): LossMonthRow => ({
    month,
    expiredQtyBase: 0,
    damagedQtyBase: 0,
    disposedQtyBase: 0,
    expiredCostUgx: costsHidden ? null : 0,
    damagedCostUgx: costsHidden ? null : 0,
    disposedCostUgx: costsHidden ? null : 0,
    totalCostUgx: costsHidden ? null : 0,
    totalRetailUgx: 0,
    cogsUgx: costsHidden ? null : 0,
    lossBps: null,
  });
  for (const r of res.rows) {
    const row = months.get(r.m) ?? blank(r.m);
    months.set(r.m, row);
    const add = (cost: 'expiredCostUgx' | 'damagedCostUgx' | 'disposedCostUgx') => {
      if (row[cost] !== null) row[cost] = (row[cost] as number) + r.cost;
    };
    if (r.type === 'expire_writeoff') {
      row.expiredQtyBase += r.qty;
      add('expiredCostUgx');
    } else if (r.type === 'damage') {
      row.damagedQtyBase += r.qty;
      add('damagedCostUgx');
    } else {
      row.disposedQtyBase += r.qty;
      add('disposedCostUgx');
    }
    if (row.totalCostUgx !== null) row.totalCostUgx += r.cost;
    row.totalRetailUgx += r.retail;
  }
  for (const [m, c] of cogsBy) {
    // Months with sales but no write-offs still get a row, so the trend line has no gaps.
    const row = months.get(m) ?? blank(m);
    months.set(m, row);
    if (row.cogsUgx !== null) row.cogsUgx = c;
  }
  const rows = [...months.values()].sort((a, b) => a.month.localeCompare(b.month));
  for (const r of rows) {
    r.lossBps =
      r.totalCostUgx !== null && r.cogsUgx !== null ? ratioBps(r.totalCostUgx, r.cogsUgx) : null;
  }
  const t = blank('total');
  for (const r of rows) {
    t.expiredQtyBase += r.expiredQtyBase;
    t.damagedQtyBase += r.damagedQtyBase;
    t.disposedQtyBase += r.disposedQtyBase;
    t.totalRetailUgx += r.totalRetailUgx;
    if (!costsHidden) {
      t.expiredCostUgx = (t.expiredCostUgx ?? 0) + (r.expiredCostUgx ?? 0);
      t.damagedCostUgx = (t.damagedCostUgx ?? 0) + (r.damagedCostUgx ?? 0);
      t.disposedCostUgx = (t.disposedCostUgx ?? 0) + (r.disposedCostUgx ?? 0);
      t.totalCostUgx = (t.totalCostUgx ?? 0) + (r.totalCostUgx ?? 0);
      t.cogsUgx = (t.cogsUgx ?? 0) + (r.cogsUgx ?? 0);
    }
  }
  t.lossBps =
    t.totalCostUgx !== null && t.cogsUgx !== null ? ratioBps(t.totalCostUgx, t.cogsUgx) : null;
  const { month: _month, ...totals } = t;
  void _month;
  return { fromDay: params.fromDay, toDay: params.toDay, rows, totals, costsHidden };
}

// ---------------------------------------------------------------------------------------------
// Negative-stock variance
// ---------------------------------------------------------------------------------------------

export interface NegativeStockRow {
  productId: string;
  product: string;
  /** Units sold with no batch to take them from, still waiting for a delivery to cover them. */
  qtyBase: number;
  lines: number;
  oldestDay: string;
  latestDay: string;
  /** Units on hand right now (the next GRN is allocated FEFO against the shortfall). */
  onHandQtyBase: number;
}

export interface NegativeStockReport {
  rows: NegativeStockRow[];
  totals: { products: number; lines: number; qtyBase: number };
}

/**
 * Unresolved negative-stock sales (Q06, `pos.allowNegativeStock`): items sold with nothing on the
 * system. Each stays open until a delivery is received and the shortfall is allocated to a batch
 * (FEFO), so a long-open row is a stock-take or receiving gap worth chasing (PLAN §1.2 #1).
 * Sales that were voided are not listed.
 */
export async function negativeStockReport(
  db: Kysely<LedgerDatabase>,
  params: { actorUserId?: string | null },
): Promise<NegativeStockReport> {
  await requireReportAccess(db, params.actorUserId);
  const res = await sql<{
    product_id: string;
    brand_name: string;
    strength_value: string | null;
    strength_unit: string | null;
    dosage_form: string | null;
    qty: number;
    lines: number;
    oldest: string;
    latest: string;
    on_hand: number;
  }>`
    SELECT p.id AS product_id, p.brand_name, p.strength_value, p.strength_unit, p.dosage_form,
           SUM(-u.qty_base) AS qty, COUNT(*) AS lines,
           MIN(u.created_at) AS oldest, MAX(u.created_at) AS latest,
           COALESCE((SELECT SUM(sl.qty_base) FROM stock_levels sl WHERE sl.product_id = p.id AND sl.qty_base > 0), 0) AS on_hand
    FROM unallocated_stock_movements u
    JOIN products p ON p.id = u.product_id
    WHERE u.reconciled_batch_id IS NULL
    GROUP BY p.id
    ORDER BY oldest ASC, p.id ASC`.execute(db);
  const rows = res.rows.map((r) => ({
    productId: r.product_id,
    product: productLabel(r),
    qtyBase: r.qty,
    lines: r.lines,
    oldestDay: toKampalaIsoDate(r.oldest),
    latestDay: toKampalaIsoDate(r.latest),
    onHandQtyBase: r.on_hand,
  }));
  return {
    rows,
    totals: {
      products: rows.length,
      lines: rows.reduce((a, r) => a + r.lines, 0),
      qtyBase: rows.reduce((a, r) => a + r.qtyBase, 0),
    },
  };
}

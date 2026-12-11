import type { LedgerDatabase } from '@dawa/db';
import { sql, type Kysely } from 'kysely';
import { toKampalaIsoDate } from '../fefo.js';
import { PRODUCT_CATEGORY_SQL } from '../product-kind.js';
import { requireReportAccess } from '../reports/access.js';
import { hlcBounds, rangeBounds, ratioBps, type DayRange } from '../reports/dates.js';
import { GuidedSaleRecordedPayloadSchema, type GuidedSaleRecordedPayload } from './record.js';
import { GUIDED_STEP_IDS, type GuidedStepId } from './step-ids.js';

/**
 * The owner's coaching report for the guided sale (PLAN §2 item 11; the conversation's "the system
 * learns your sales patterns").
 *
 * "Learns" here means plain statistics over the pharmacy's own ledger, nothing trained:
 * - per person: how often they used the guide, which steps they skip, suggestions added or
 *   dismissed, referrals;
 * - per person: prescription-only vs other share of what they sold, and categories they sell less
 *   than the team (the "you've not sold enough haematinics" example);
 * - for the shop: same-generic products in stock that are rarely sold next to a best seller (the
 *   "PA12 vs Tylenol" example), with margins only for people who may see costs.
 *
 * Read-only, owner screen only, never on the sale path. Needs `reports.view`; margins need
 * `costs.view` and are `null` otherwise.
 */

export interface GuidedCoachingParams extends DayRange {
  actorUserId?: string | null;
}

export interface CoachingCategoryGap {
  category: string;
  personShareBps: number;
  teamShareBps: number;
}

export interface CoachingPerson {
  userId: string;
  name: string;
  /** Completed retail sales in the range. */
  salesCount: number;
  guidedSales: number;
  /** Guided sales with the full guide: skipped steps are counted over these only. */
  fullGuideSales: number;
  /** Guided sales / sales, basis points. */
  guidedShareBps: number | null;
  /** Per step: share of guided sales where it was skipped, basis points. */
  skippedBps: Record<GuidedStepId, number | null>;
  /** Steps skipped in at least a third of guided sales, most skipped first. */
  oftenSkipped: GuidedStepId[];
  suggestionsAdded: number;
  suggestionsDismissed: number;
  referrals: number;
  revenueUgx: number;
  /** Share of revenue from prescription-only lines (Class A, Class B, Controlled). */
  rxOnlyShareBps: number | null;
  /** Categories this person sells clearly less than the team, biggest gap first (at most 3). */
  underSold: CoachingCategoryGap[];
}

export interface CoachingAlternative {
  genericName: string;
  bestSeller: { productId: string; label: string; qtyBase: number; marginBps: number | null };
  alternative: {
    productId: string;
    label: string;
    qtyBase: number;
    sellableBase: number;
    marginBps: number | null;
  };
  /** True when costs are visible and the alternative's margin is higher. */
  higherMargin: boolean;
}

export interface GuidedCoachingReport {
  params: { fromDay: string; toDay: string };
  costsHidden: boolean;
  people: CoachingPerson[];
  team: {
    salesCount: number;
    guidedSales: number;
    revenueUgx: number;
    rxOnlyShareBps: number | null;
  };
  alternatives: CoachingAlternative[];
  /** Guided records that could not be read (damaged); left out of the numbers. */
  unreadableRecords: number;
}

const POM_CLASSES_SQL = "('ClassA','ClassB','Controlled')";
const OFTEN_SKIPPED_BPS = 3_333;
const UNDERSOLD_MIN_TEAM_BPS = 300;
const ALTERNATIVES_LIMIT = 15;

function emptySkips(): Record<GuidedStepId, number> {
  return Object.fromEntries(GUIDED_STEP_IDS.map((s) => [s, 0])) as Record<GuidedStepId, number>;
}

function label(p: {
  brand_name: string;
  strength_value: string | null;
  strength_unit: string | null;
}): string {
  return `${p.brand_name}${p.strength_value ? ` ${p.strength_value}${p.strength_unit ?? ''}` : ''}`;
}

export async function guidedSaleCoachingReport(
  db: Kysely<LedgerDatabase>,
  params: GuidedCoachingParams,
): Promise<GuidedCoachingReport> {
  const access = await requireReportAccess(db, params.actorUserId);
  const costs = access.canViewCosts;
  const { fromIso, toExclusiveIso } = rangeBounds(params);
  const { fromHlc, toHlcExclusive } = hlcBounds(params);
  const todayIso = toKampalaIsoDate(Date.now());

  // 1. Guided records in the range (by the `ops (type, hlc)` index; no projection table).
  const recordRows = await db
    .selectFrom('ops')
    .select(['actor_user_id', 'payload'])
    .where('type', '=', 'guided_sale.recorded')
    .where('hlc', '>=', fromHlc)
    .where('hlc', '<', toHlcExclusive)
    .execute();
  let unreadable = 0;
  const records: { userId: string; p: GuidedSaleRecordedPayload }[] = [];
  for (const r of recordRows) {
    try {
      const parsed = GuidedSaleRecordedPayloadSchema.safeParse(JSON.parse(r.payload) as unknown);
      if (parsed.success) records.push({ userId: r.actor_user_id, p: parsed.data });
      else unreadable += 1;
    } catch {
      unreadable += 1;
    }
  }

  // 2. Per person: sales, revenue, prescription-only revenue (retail, completed).
  const personSales = await sql<{
    cashier_id: string;
    sales_count: number;
    revenue: number;
    rx_revenue: number;
  }>`
    SELECT s.cashier_id AS cashier_id,
           COUNT(DISTINCT s.id) AS sales_count,
           COALESCE(SUM(sl.qty * sl.unit_price - sl.discount), 0) AS revenue,
           COALESCE(SUM(CASE WHEN p.reg_class IN ${sql.raw(POM_CLASSES_SQL)}
                             THEN sl.qty * sl.unit_price - sl.discount ELSE 0 END), 0) AS rx_revenue
    FROM sales s
    JOIN sale_lines sl ON sl.sale_id = s.id
    JOIN products p ON p.id = sl.product_id
    WHERE s.status = 'completed' AND s.channel = 'retail'
      AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
    GROUP BY s.cashier_id`.execute(db);

  // 3. Per person and category: revenue (for "sells less than the team").
  const categoryRows = await sql<{ cashier_id: string; category: string; revenue: number }>`
    SELECT s.cashier_id AS cashier_id,
           ${sql.raw(PRODUCT_CATEGORY_SQL)} AS category,
           COALESCE(SUM(sl.qty * sl.unit_price - sl.discount), 0) AS revenue
    FROM sales s
    JOIN sale_lines sl ON sl.sale_id = s.id
    JOIN products p ON p.id = sl.product_id
    WHERE s.status = 'completed' AND s.channel = 'retail'
      AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
    GROUP BY s.cashier_id, category`.execute(db);

  const userIds = new Set<string>([
    ...personSales.rows.map((r) => r.cashier_id),
    ...records.map((r) => r.userId),
  ]);
  const users =
    userIds.size === 0
      ? []
      : await db
          .selectFrom('users')
          .select(['id', 'display_name'])
          .where('id', 'in', [...userIds])
          .execute();
  const nameOf = new Map(users.map((u) => [u.id, u.display_name]));

  const teamRevenue = personSales.rows.reduce((a, r) => a + Number(r.revenue), 0);
  const teamRx = personSales.rows.reduce((a, r) => a + Number(r.rx_revenue), 0);
  const teamSales = personSales.rows.reduce((a, r) => a + Number(r.sales_count), 0);
  const teamByCategory = new Map<string, number>();
  for (const r of categoryRows.rows) {
    teamByCategory.set(r.category, (teamByCategory.get(r.category) ?? 0) + Number(r.revenue));
  }

  const people: CoachingPerson[] = [];
  for (const userId of userIds) {
    const sales = personSales.rows.find((r) => r.cashier_id === userId);
    const mine = records.filter((r) => r.userId === userId);
    const skips = emptySkips();
    // Skipped steps mean something only where the steps were shown: the light guide has none.
    const fullRecords = mine.filter((r) => r.p.mode === 'full');
    let added = 0;
    let dismissed = 0;
    let referrals = 0;
    for (const { p } of fullRecords) {
      for (const step of GUIDED_STEP_IDS) if (p.steps[step] === 'skipped') skips[step] += 1;
    }
    for (const { p } of mine) {
      for (const s of p.suggestions) {
        if (s.outcome === 'added') added += 1;
        else if (s.outcome === 'dismissed') dismissed += 1;
      }
      if (p.referred) referrals += 1;
    }
    const skippedBps = Object.fromEntries(
      GUIDED_STEP_IDS.map((s) => [s, ratioBps(skips[s], fullRecords.length)]),
    ) as Record<GuidedStepId, number | null>;
    const oftenSkipped = GUIDED_STEP_IDS.filter(
      (s) => (skippedBps[s] ?? 0) >= OFTEN_SKIPPED_BPS,
    ).sort((a, b) => (skippedBps[b] ?? 0) - (skippedBps[a] ?? 0));

    const revenue = Number(sales?.revenue ?? 0);
    const underSold: CoachingCategoryGap[] = [];
    if (revenue > 0 && teamRevenue > 0) {
      const myCats = new Map(
        categoryRows.rows
          .filter((r) => r.cashier_id === userId)
          .map((r) => [r.category, Number(r.revenue)]),
      );
      for (const [category, teamRev] of teamByCategory) {
        const teamShare = ratioBps(teamRev, teamRevenue) ?? 0;
        if (teamShare < UNDERSOLD_MIN_TEAM_BPS) continue;
        const personShare = ratioBps(myCats.get(category) ?? 0, revenue) ?? 0;
        if (personShare * 2 < teamShare) {
          underSold.push({ category, personShareBps: personShare, teamShareBps: teamShare });
        }
      }
      underSold.sort(
        (a, b) =>
          b.teamShareBps - b.personShareBps - (a.teamShareBps - a.personShareBps) ||
          a.category.localeCompare(b.category),
      );
    }

    people.push({
      userId,
      name: nameOf.get(userId) ?? userId,
      salesCount: Number(sales?.sales_count ?? 0),
      guidedSales: mine.length,
      fullGuideSales: fullRecords.length,
      guidedShareBps: ratioBps(mine.length, Number(sales?.sales_count ?? 0)),
      skippedBps,
      oftenSkipped,
      suggestionsAdded: added,
      suggestionsDismissed: dismissed,
      referrals,
      revenueUgx: revenue,
      rxOnlyShareBps: ratioBps(Number(sales?.rx_revenue ?? 0), revenue),
      underSold: underSold.slice(0, 3),
    });
  }
  people.sort((a, b) => b.salesCount - a.salesCount || a.name.localeCompare(b.name));

  // 4. Same-generic alternatives: products of a generic with 2+ active products.
  const alternatives = await sameGenericAlternatives(db, fromIso, toExclusiveIso, todayIso, costs);

  return {
    params: { fromDay: params.fromDay, toDay: params.toDay },
    costsHidden: !costs,
    people,
    team: {
      salesCount: teamSales,
      guidedSales: records.length,
      revenueUgx: teamRevenue,
      rxOnlyShareBps: ratioBps(teamRx, teamRevenue),
    },
    alternatives,
    unreadableRecords: unreadable,
  };
}

async function sameGenericAlternatives(
  db: Kysely<LedgerDatabase>,
  fromIso: string,
  toExclusiveIso: string,
  todayIso: string,
  costs: boolean,
): Promise<CoachingAlternative[]> {
  const rows = await sql<{
    product_id: string;
    generic_id: string;
    inn_name: string;
    brand_name: string;
    strength_value: string | null;
    strength_unit: string | null;
    qty_base: number;
    revenue: number;
    cost: number;
    sellable_base: number;
    price_base: number | null;
    stock_cost_base: number | null;
  }>`
    WITH multi AS (
      SELECT generic_id FROM products
      WHERE active = 1 AND generic_id IS NOT NULL
      GROUP BY generic_id HAVING COUNT(*) >= 2
    ),
    sold AS (
      SELECT sl.product_id AS product_id,
             SUM(sl.qty_base) AS qty_base,
             SUM(sl.qty * sl.unit_price - sl.discount) AS revenue,
             SUM(CASE WHEN sl.batch_id IS NOT NULL THEN sl.cost_base * sl.qty_base ELSE 0 END) AS cost
      FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
      WHERE s.status = 'completed' AND s.channel = 'retail'
        AND s.created_at >= ${fromIso} AND s.created_at < ${toExclusiveIso}
      GROUP BY sl.product_id
    ),
    stock AS (
      SELECT sl.product_id AS product_id,
             SUM(sl.qty_base) AS sellable_base,
             SUM(sl.qty_base * b.cost_per_base_unit) AS stock_cost
      FROM stock_levels sl JOIN batches b ON b.id = sl.batch_id
      WHERE sl.qty_base > 0 AND b.status = 'available' AND b.expiry_date >= ${todayIso}
      GROUP BY sl.product_id
    ),
    price AS (
      SELECT product_id, MIN(1.0 * sell_price / base_qty) AS price_base
      FROM product_units WHERE base_qty > 0 AND sell_price > 0
      GROUP BY product_id
    )
    SELECT p.id AS product_id, p.generic_id AS generic_id, g.inn_name AS inn_name,
           p.brand_name AS brand_name, p.strength_value AS strength_value,
           p.strength_unit AS strength_unit,
           COALESCE(sold.qty_base, 0) AS qty_base,
           COALESCE(sold.revenue, 0) AS revenue,
           COALESCE(sold.cost, 0) AS cost,
           COALESCE(stock.sellable_base, 0) AS sellable_base,
           price.price_base AS price_base,
           CASE WHEN stock.sellable_base > 0 THEN 1.0 * stock.stock_cost / stock.sellable_base END
             AS stock_cost_base
    FROM products p
    JOIN multi ON multi.generic_id = p.generic_id
    JOIN generics g ON g.id = p.generic_id
    LEFT JOIN sold ON sold.product_id = p.id
    LEFT JOIN stock ON stock.product_id = p.id
    LEFT JOIN price ON price.product_id = p.id
    WHERE p.active = 1`.execute(db);

  const byGeneric = new Map<string, typeof rows.rows>();
  for (const r of rows.rows) {
    const list = byGeneric.get(r.generic_id);
    if (list) list.push(r);
    else byGeneric.set(r.generic_id, [r]);
  }

  const marginOf = (r: (typeof rows.rows)[number]): number | null => {
    if (!costs) return null;
    if (Number(r.revenue) > 0 && Number(r.cost) > 0) {
      return ratioBps(Number(r.revenue) - Number(r.cost), Number(r.revenue));
    }
    if (r.price_base != null && r.stock_cost_base != null && r.price_base > 0) {
      return ratioBps(Math.round(r.price_base - r.stock_cost_base), Math.round(r.price_base));
    }
    return null;
  };

  const out: CoachingAlternative[] = [];
  for (const list of byGeneric.values()) {
    const leader = [...list].sort((a, b) => Number(b.qty_base) - Number(a.qty_base))[0];
    if (!leader || Number(leader.qty_base) <= 0) continue;
    const leaderMargin = marginOf(leader);
    for (const alt of list) {
      if (alt.product_id === leader.product_id) continue;
      if (Number(alt.sellable_base) <= 0) continue;
      // Rarely sold: under a tenth of the best seller.
      if (Number(alt.qty_base) * 10 >= Number(leader.qty_base)) continue;
      const altMargin = marginOf(alt);
      out.push({
        genericName: leader.inn_name,
        bestSeller: {
          productId: leader.product_id,
          label: label(leader),
          qtyBase: Number(leader.qty_base),
          marginBps: leaderMargin,
        },
        alternative: {
          productId: alt.product_id,
          label: label(alt),
          qtyBase: Number(alt.qty_base),
          sellableBase: Number(alt.sellable_base),
          marginBps: altMargin,
        },
        higherMargin:
          costs && altMargin != null && leaderMargin != null && altMargin > leaderMargin,
      });
    }
  }
  out.sort(
    (a, b) =>
      Number(b.higherMargin) - Number(a.higherMargin) ||
      b.bestSeller.qtyBase - a.bestSeller.qtyBase ||
      a.alternative.label.localeCompare(b.alternative.label),
  );
  return out.slice(0, ALTERNATIVES_LIMIT);
}

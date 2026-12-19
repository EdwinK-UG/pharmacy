import {
  AGEING_BUCKET_LABELS,
  AGEING_BUCKETS,
  expiryRiskReport,
  ratioBps,
  receivablesAgeingTotals,
  salesTrendReport,
  topSalesProductsReport,
  TOP_SALES_PRODUCTS,
  toKampalaIsoDate,
  type DayRange,
} from '@dawa/core';
import type { ChartMetric, ReportChart } from './chart-model.js';
import { formatDay, formatMonth, formatStamp } from './format.js';
import type { ReportDb, ReportParams } from './runner.js';

function dayLabel({ fromDay, toDay }: DayRange): string {
  return fromDay === toDay ? formatDay(fromDay) : `${formatDay(fromDay)} – ${formatDay(toDay)}`;
}

type ChartParams = Pick<ReportParams, 'fromDay' | 'toDay' | 'channel' | 'day' | 'horizonMonths'>;

/** The same filtered projections as the tables, with bounded, chart-only data. */
export async function runReportChart(
  db: ReportDb,
  metric: ChartMetric,
  p: ChartParams,
  actorUserId: string | null,
  nowMs = Date.now(),
): Promise<ReportChart> {
  const channel = p.channel === 'all' ? 'Retail and wholesale' : `${p.channel} only`;
  const salesContext = `${dayLabel(p)} · ${channel} · Kampala dates`;
  const snapshot = `Local ledger snapshot ${formatStamp(nowMs)} (Kampala)`;
  const projected = p.day > toKampalaIsoDate(nowMs);
  const asOf = `${snapshot} · ${projected ? 'Projected as at' : 'As at'} ${formatDay(p.day)}`;
  switch (metric) {
    case 'net-sales':
    case 'completed-transactions': {
      const data = await salesTrendReport(db, { ...p, actorUserId, nowMs });
      const field = metric === 'net-sales' ? 'revenueUgx' : 'salesCount';
      const total = data.totals[field];
      const priorTotal = data.prior?.[field] ?? 0;
      const changeBps = ratioBps(total - priorTotal, priorTotal);
      const grouped = data.points.some((point) => point.fromDay !== point.toDay);
      return {
        metric,
        total,
        points: data.points.map((point) => ({
          key: point.fromDay,
          label: dayLabel(point),
          value: point[field],
        })),
        context: `${salesContext}${grouped ? ' · Grouped date ranges' : ''}`,
        ...(data.prior && changeBps !== null
          ? { comparison: { period: dayLabel(data.prior), priorTotal, changeBps } }
          : {}),
      };
    }
    case 'top-products': {
      const data = await topSalesProductsReport(db, { ...p, actorUserId });
      return {
        metric,
        total: data.totalUgx,
        points: data.points.map(({ key, label, revenueUgx }) => ({
          key,
          label,
          value: revenueUgx,
        })),
        context: salesContext,
        note: `Up to ${TOP_SALES_PRODUCTS} products ranked by net sales. The filtered total covers all products.`,
      };
    }
    case 'expiry-batches': {
      const data = await expiryRiskReport(db, {
        asOfDay: p.day,
        horizonMonths: p.horizonMonths,
        actorUserId,
        nowMs,
      });
      return {
        metric,
        total: data.totals.batches,
        points: data.months.map((month) => ({
          key: month.month,
          label: formatMonth(month.label),
          value: month.batches,
        })),
        context: `${asOf} · ${data.horizonMonths}-month horizon`,
        ...(projected
          ? { note: 'Expiry is projected using stock on hand at the snapshot time.' }
          : {}),
      };
    }
    case 'receivables-ageing': {
      const data = await receivablesAgeingTotals(db, { asOfDay: p.day, actorUserId, nowMs });
      return {
        metric,
        total: data.totalUgx,
        points: AGEING_BUCKETS.map((bucket) => ({
          key: bucket,
          label: AGEING_BUCKET_LABELS[bucket],
          value: data.buckets[bucket],
        })),
        context: asOf,
        ...(projected
          ? { note: 'Ageing is projected using balances outstanding at the snapshot time.' }
          : {}),
      };
    }
  }
}

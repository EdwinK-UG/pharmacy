import {
  addDaysIso,
  dayCloseReport,
  expiryLossesReport,
  expiryRiskReport,
  moversReport,
  negativeStockReport,
  receivablesAgeingReport,
  salesReport,
  stockValuationReport,
  supplierPriceReport,
  type SalesChannelFilter,
  type SalesGroupBy,
  type ValuationGroupBy,
} from '@dawa/core';
import {
  dayCloseDocument,
  expiryLossesDocument,
  expiryRiskDocument,
  moversDocument,
  negativeStockDocument,
  receivablesDocument,
  salesDocument,
  stockValuationDocument,
  supplierPricesDocument,
} from './documents.js';
import type { ReportDocument, ReportKind } from './model.js';

/** The ledger handle the app already holds (`getAppLedger().db`). */
export type ReportDb = Parameters<typeof salesReport>[0];

export interface ReportParams {
  fromDay: string;
  toDay: string;
  /** Single day for the day close; the as-at day for stock, expiry and receivables. */
  day: string;
  salesGroupBy: SalesGroupBy;
  channel: SalesChannelFilter;
  valuationGroupBy: ValuationGroupBy;
  horizonMonths: number;
}

export interface ReportDefinition {
  kind: ReportKind;
  label: string;
  blurb: string;
  /** Which inputs the report uses. */
  inputs: ('range' | 'day' | 'asOf' | 'groupBy' | 'channel' | 'valuationGroup' | 'horizon')[];
  /** Needs `costs.view`: the screen hides it from people without it. */
  costOnly?: boolean;
}

export const REPORTS: readonly ReportDefinition[] = [
  {
    kind: 'day-close',
    label: 'Day close (Z-report)',
    blurb: 'Takings, cash, voids, discounts and refunds for one day.',
    inputs: ['day'],
  },
  {
    kind: 'sales',
    label: 'Sales and profit',
    blurb: 'Revenue and gross profit by day, product, category, staff or channel.',
    inputs: ['range', 'groupBy', 'channel'],
  },
  {
    kind: 'stock-valuation',
    label: 'Stock valuation',
    blurb: 'What the shelves are worth at cost and at retail.',
    inputs: ['asOf', 'valuationGroup'],
  },
  {
    kind: 'expiry-risk',
    label: 'Expiry at risk',
    blurb: 'Stock value by the month it expires.',
    inputs: ['asOf', 'horizon'],
  },
  {
    kind: 'receivables',
    label: 'Receivables ageing',
    blurb: 'Who owes the wholesale desk, and for how long.',
    inputs: ['asOf'],
  },
  {
    kind: 'movers',
    label: 'Movers and dead stock',
    blurb: 'Fast sellers, slow sellers and stock nobody buys.',
    inputs: ['range'],
  },
  {
    kind: 'supplier-prices',
    label: 'Supplier prices',
    blurb: 'What each supplier charged over time.',
    inputs: ['range'],
    costOnly: true,
  },
  {
    kind: 'expiry-losses',
    label: 'Expiry losses',
    blurb: 'Stock written off as expired or damaged, by month.',
    inputs: ['range'],
  },
  {
    kind: 'negative-stock',
    label: 'Sold with no stock',
    blurb: 'Sales made with nothing on the system, still waiting for a delivery.',
    inputs: [],
  },
];

export function defaultParams(today: string): ReportParams {
  return {
    fromDay: addDaysIso(today, -29),
    toDay: today,
    day: today,
    salesGroupBy: 'day',
    channel: 'all',
    valuationGroupBy: 'category',
    horizonMonths: 12,
  };
}

/** Default period per report, so the first view is useful. */
export function defaultRange(kind: ReportKind, today: string): { fromDay: string; toDay: string } {
  const days =
    kind === 'supplier-prices' || kind === 'expiry-losses' ? 365 : kind === 'movers' ? 90 : 30;
  return { fromDay: addDaysIso(today, -(days - 1)), toDay: today };
}

export interface ReportRun {
  doc: ReportDocument;
  /** Used in the export file name. */
  rangeSlug: string;
}

/** Runs one report against the ledger. Read-only: nothing here writes or emits an op. */
export async function runReport(
  db: ReportDb,
  kind: ReportKind,
  p: ReportParams,
  actorUserId: string | null,
  /** For tests and benchmarks that run on fixed data: the clock the as-at reports read. */
  nowMs?: number,
): Promise<ReportRun> {
  const range = { fromDay: p.fromDay, toDay: p.toDay };
  const rangeSlug = `${p.fromDay}_${p.toDay}`;
  switch (kind) {
    case 'day-close':
      return {
        doc: dayCloseDocument(await dayCloseReport(db, { day: p.day, actorUserId })),
        rangeSlug: p.day,
      };
    case 'sales':
      return {
        doc: salesDocument(
          await salesReport(db, {
            ...range,
            groupBy: p.salesGroupBy,
            channel: p.channel,
            actorUserId,
          }),
        ),
        rangeSlug: `${rangeSlug}_by-${p.salesGroupBy}`,
      };
    case 'stock-valuation':
      return {
        doc: stockValuationDocument(
          await stockValuationReport(db, {
            groupBy: p.valuationGroupBy,
            asOfDay: p.day,
            actorUserId,
            ...(nowMs !== undefined ? { nowMs } : {}),
          }),
        ),
        rangeSlug: `${p.day}_by-${p.valuationGroupBy}`,
      };
    case 'expiry-risk':
      return {
        doc: expiryRiskDocument(
          await expiryRiskReport(db, {
            asOfDay: p.day,
            horizonMonths: p.horizonMonths,
            actorUserId,
            ...(nowMs !== undefined ? { nowMs } : {}),
          }),
        ),
        rangeSlug: p.day,
      };
    case 'receivables':
      return {
        doc: receivablesDocument(
          await receivablesAgeingReport(db, {
            asOfDay: p.day,
            actorUserId,
            ...(nowMs !== undefined ? { nowMs } : {}),
          }),
        ),
        rangeSlug: p.day,
      };
    case 'movers':
      return { doc: moversDocument(await moversReport(db, { ...range, actorUserId })), rangeSlug };
    case 'supplier-prices':
      return {
        doc: supplierPricesDocument(await supplierPriceReport(db, { ...range, actorUserId })),
        rangeSlug,
      };
    case 'expiry-losses':
      return {
        doc: expiryLossesDocument(await expiryLossesReport(db, { ...range, actorUserId })),
        rangeSlug,
      };
    case 'negative-stock':
      return {
        doc: negativeStockDocument(await negativeStockReport(db, { actorUserId })),
        rangeSlug: p.day,
      };
  }
}

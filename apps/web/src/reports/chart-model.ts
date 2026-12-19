import type { ReportKind } from './model.js';

export const CHART_METRICS = {
  'net-sales': { label: 'Net sales', unit: 'UGX', trend: true },
  'completed-transactions': { label: 'Completed transactions', unit: 'transactions', trend: true },
  'top-products': { label: 'Top products by net sales', unit: 'UGX', trend: false },
  'expiry-batches': { label: 'On-hand batches by expiry', unit: 'batches', trend: false },
  'receivables-ageing': { label: 'Outstanding receivables by age', unit: 'UGX', trend: false },
} as const;

export type ChartMetric = keyof typeof CHART_METRICS;
export type TrendStyle = 'line' | 'columns';

export const SALES_CHART_METRICS = [
  'net-sales',
  'completed-transactions',
  'top-products',
] as const satisfies readonly ChartMetric[];

export const REPORT_CHART_METRICS: Partial<Record<ReportKind, readonly ChartMetric[]>> = {
  sales: SALES_CHART_METRICS,
  'expiry-risk': ['expiry-batches'],
  receivables: ['receivables-ageing'],
};

export interface ChartPoint {
  key: string;
  label: string;
  /** Integer UGX or a whole count. */
  value: number;
}

export interface ReportChart {
  metric: ChartMetric;
  points: ChartPoint[];
  total: number;
  context: string;
  note?: string;
  comparison?: { period: string; priorTotal: number; changeBps: number };
}

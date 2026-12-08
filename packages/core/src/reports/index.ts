export {
  requireCostAccess,
  requireReportAccess,
  resolveReportAccess,
  type ReportAccess,
} from './access.js';
export { readDashboardAccess, type DashboardAccess } from './dashboard-access.js';
export {
  addDaysIso,
  addMonthsToMonth,
  assertIsoDay,
  diffDaysIso,
  hlcBounds,
  kampalaDayStartIso,
  monthOf,
  rangeBounds,
  ratioBps,
  ReportRangeError,
  type DayRange,
} from './dates.js';
export {
  dayCloseReport,
  type DayCloseReport,
  type DayCloseShift,
  type DayCloseUserRow,
} from './day-close.js';
export {
  dailySalesSummary,
  productLabel,
  salesReport,
  type DailySalesSummary,
  type SalesChannelFilter,
  type SalesGroupBy,
  type SalesReport,
  type SalesReportParams,
  type SalesReportRow,
} from './sales.js';
export {
  expiryLossesReport,
  expiryRiskBatches,
  expiryRiskReport,
  moversReport,
  negativeStockReport,
  stockValuationReport,
  type ExpiryLossesReport,
  type ExpiryRiskBatch,
  type ExpiryRiskMonth,
  type ExpiryRiskReport,
  type LossMonthRow,
  type MoverRow,
  type MoversReport,
  type NegativeStockReport,
  type NegativeStockRow,
  type StockValuationReport,
  type StockValuationRow,
  type ValuationGroupBy,
} from './stock.js';
export {
  AGEING_BUCKET_LABELS,
  AGEING_BUCKETS,
  ageingBucket,
  receivablesAgeingReport,
  type AgeingBucket,
  type AgeingCustomerRow,
  type AgeingInvoice,
  type ReceivablesAgeingReport,
} from './receivables.js';
export {
  supplierPriceHistory,
  supplierPriceReport,
  type SupplierPriceReport,
  type SupplierPriceRow,
  type SupplierReceipt,
  type SupplierSummaryRow,
} from './suppliers.js';

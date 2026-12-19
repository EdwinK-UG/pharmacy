import {
  AGEING_BUCKET_LABELS,
  AGEING_BUCKETS,
  type DayCloseReport,
  type ExpiryLossesReport,
  type ExpiryRiskReport,
  type MoversReport,
  type NegativeStockReport,
  type ReceivablesAgeingReport,
  type SalesReport,
  type StockValuationReport,
  type SupplierPriceReport,
} from '@dawa/core';
import { formatKampalaTimestamp } from '@dawa/print';
import { formatCell, formatDay, formatMonth } from './format.js';
import type { ReportDocument } from './model.js';

const COSTS_NOTE =
  'Cost and profit are hidden: your role does not include "See costs and profit". Ask the owner.';

/** Rows past this are left out of the PDF (the Excel file always has every row). */
export const PDF_ROW_LIMIT = 1500;

const SALES_GROUP_LABEL = {
  day: 'day',
  product: 'product',
  category: 'category',
  staff: 'staff member',
  channel: 'channel',
} as const;

export function salesDocument(r: SalesReport): ReportDocument {
  const first = r.params.groupBy === 'day' ? 'day' : 'text';
  const labelHeader = {
    day: 'Day',
    product: 'Product',
    category: 'Category',
    staff: 'Staff member',
    channel: 'Channel',
  }[r.params.groupBy];
  const rows = r.rows.map((x) => [
    r.params.groupBy === 'day' ? x.key : x.label,
    x.salesCount,
    x.qtyBase,
    x.revenueUgx,
    x.costUgx,
    x.profitUgx,
    x.marginBps,
  ]);
  const notes = [
    'Revenue is price × quantity less discounts, net of customer returns (credit notes). It leaves out tax and till rounding. Voided and fully refunded sales are not counted.',
    'Cost is the cost of the batch each line was sold from, so profit is the margin actually earned.',
  ];
  if (r.costsHidden) notes.push(COSTS_NOTE);
  if (r.uncostedLines > 0) {
    notes.push(
      `${String(r.uncostedLines)} sold line(s) were sold with nothing on the system and no delivery has covered them yet, so their cost is not included and profit is overstated. Once a delivery is received they are costed at that batch.`,
    );
  }
  return {
    kind: 'sales',
    title: 'Sales and gross profit',
    subtitle: `${formatDay(r.params.fromDay)} to ${formatDay(r.params.toDay)} · by ${SALES_GROUP_LABEL[r.params.groupBy]} · ${r.params.channel === 'all' ? 'retail and wholesale' : r.params.channel}`,
    notes,
    tables: [
      {
        columns: [
          { header: labelHeader, kind: first, weight: 3 },
          { header: 'Sales', kind: 'int' },
          { header: 'Units sold', kind: 'int' },
          { header: 'Revenue (UGX)', kind: 'ugx', weight: 1.5 },
          { header: 'Cost (UGX)', kind: 'ugx', weight: 1.5 },
          { header: 'Gross profit (UGX)', kind: 'ugx', weight: 1.5 },
          { header: 'Margin', kind: 'pct' },
        ],
        rows,
        totals: [
          'Total',
          r.totals.salesCount,
          r.totals.qtyBase,
          r.totals.revenueUgx,
          r.totals.costUgx,
          r.totals.profitUgx,
          r.totals.marginBps,
        ],
      },
    ],
  };
}

export function dayCloseDocument(r: DayCloseReport): ReportDocument {
  const methods = Object.entries(r.sales.paymentsByMethod).filter(([, v]) => v !== 0);
  const tables: ReportDocument['tables'] = [
    {
      heading: 'Takings',
      columns: [
        { header: 'Item', kind: 'text', weight: 3 },
        { header: 'Amount (UGX)', kind: 'ugx' },
      ],
      rows: [
        ['Sales completed (count)', r.sales.count],
        ['Gross sales', r.sales.grossUgx],
        ['Discounts', -r.sales.discountsUgx],
        ['Till rounding', r.sales.roundingUgx],
        ['Tax', r.sales.taxUgx],
        ['Net sales', r.sales.netUgx],
        ...methods.map(([m, v]) => [`Paid by ${m.replace('_', ' ')}`, v] as [string, number]),
        ['Received on account (wholesale)', r.receivedOnAccount.totalUgx],
        ['Cash handed back for wholesale returns', r.cashRefundsUgx],
        ['Voided sales (count)', r.voids.count],
        ['Voided sales (value)', r.voids.totalUgx],
        ['Refunded sales (count)', r.refunds.count],
        ['Refunded sales (value)', r.refunds.totalUgx],
      ],
    },
    {
      heading: 'Shifts',
      columns: [
        { header: 'Cashier', kind: 'text', weight: 2 },
        { header: 'Opened', kind: 'text', weight: 2 },
        { header: 'Opening float', kind: 'ugx' },
        { header: 'Net sales', kind: 'ugx' },
        { header: 'Expected cash', kind: 'ugx' },
        { header: 'Counted cash', kind: 'ugx' },
        { header: 'Difference', kind: 'ugx' },
        { header: 'Status', kind: 'text' },
      ],
      rows: r.shifts.map((s) => [
        s.userName,
        // Stored in UTC: shown as the Kampala wall clock, dd/mm/yyyy HH:mm (review R4-M4).
        formatKampalaTimestamp(s.openedAt),
        s.openingFloatUgx as number,
        s.netSalesUgx as number,
        s.expectedCashUgx as number,
        s.countedCashUgx === null ? null : (s.countedCashUgx as number),
        s.cashVarianceUgx === null ? null : (s.cashVarianceUgx as number),
        s.spansDays ? `${s.status} (spans days)` : s.status,
      ]),
      totals: [
        'All shifts',
        null,
        null,
        null,
        r.cash.expectedUgx,
        r.cash.countedUgx,
        r.cash.varianceUgx,
        null,
      ],
      note: r.shifts.length === 0 ? 'No shift was opened or closed on this day.' : undefined,
    } as ReportDocument['tables'][number],
    {
      heading: 'By person',
      columns: [
        { header: 'Person', kind: 'text', weight: 2 },
        { header: 'Sales', kind: 'int' },
        { header: 'Net sales', kind: 'ugx' },
        { header: 'Discounts given', kind: 'ugx' },
        { header: 'Voids', kind: 'int' },
        { header: 'Voided value', kind: 'ugx' },
        { header: 'Refunds', kind: 'int' },
        { header: 'Refunded value', kind: 'ugx' },
      ],
      rows: r.byUser.map((u) => [
        u.name,
        u.salesCount,
        u.netSalesUgx,
        u.discountsUgx,
        u.voidedCount,
        u.voidedUgx,
        u.refundedCount,
        u.refundedUgx,
      ]),
    },
  ];
  const n = r.numbers;
  tables.push({
    heading: 'Receipt and invoice numbers',
    columns: [
      { header: 'Number', kind: 'text', weight: 2 },
      { header: 'What', kind: 'text', weight: 3 },
    ],
    rows: [
      ...n.missing.map(
        (num) => [num, 'Missing: no sale with this number on this device'] as [string, string],
      ),
      ...n.repeated.map(
        (x) =>
          [x.number, `Given to two sales: the later one is shown as ${x.laterNumber}`] as [
            string,
            string,
          ],
      ),
    ],
    note:
      n.missingCount === 0 && n.repeated.length === 0
        ? 'No number is missing or given twice.'
        : n.missingCount > n.missing.length
          ? `${String(n.missingCount)} numbers are missing; the first ${String(n.missing.length)} are listed. A number missing from another till's series may only mean that till has not synced yet.`
          : n.missingCount > 0
            ? "A number missing from another till's series may only mean that till has not synced yet."
            : undefined,
  });
  return {
    kind: 'day-close',
    title: 'Day close (Z-report)',
    subtitle: formatDay(r.day),
    notes: [
      'Expected cash = opening float + cash taken − change given − cash handed back for wholesale returns. A sale that is later voided or refunded drops out of the day it was made. A shift marked "spans days" ran past midnight: its cash covers the whole shift, so it will not match this day\'s sales alone.',
    ],
    tables,
  };
}

export function stockValuationDocument(r: StockValuationReport): ReportDocument {
  const notes = [
    `Stock on hand valued at the cost of each batch and at today's selling price of the base unit, as at ${formatDay(r.asOfDay)}.`,
  ];
  if (r.costsHidden) notes.push(COSTS_NOTE);
  const columns: ReportDocument['tables'][number]['columns'] = [
    { header: r.groupBy === 'product' ? 'Product' : 'Category', kind: 'text', weight: 3 },
    ...(r.groupBy === 'product' ? [{ header: 'Category', kind: 'text' as const, weight: 2 }] : []),
    { header: 'Batches', kind: 'int' },
    { header: 'Units on hand', kind: 'int' },
    { header: 'At cost (UGX)', kind: 'ugx', weight: 1.5 },
    { header: 'At retail (UGX)', kind: 'ugx', weight: 1.5 },
    { header: 'Margin on shelf (UGX)', kind: 'ugx', weight: 1.5 },
  ];
  const line = (x: StockValuationReport['totals'], label: string) => [
    label,
    ...(r.groupBy === 'product' ? [x.category] : []),
    x.batches,
    x.qtyBase,
    x.costUgx,
    x.retailUgx,
    x.potentialProfitUgx,
  ];
  return {
    kind: 'stock-valuation',
    title: 'Stock valuation',
    subtitle: `As at ${formatDay(r.asOfDay)} · by ${r.groupBy}`,
    notes,
    tables: [
      {
        columns,
        rows: r.rows.map((x) => line(x, x.label)),
        totals: line(r.totals, 'Total'),
      },
      {
        heading: 'Of which not sellable today',
        columns: [
          { header: 'Stock', kind: 'text', weight: 3 },
          { header: 'At cost (UGX)', kind: 'ugx' },
          { header: 'At retail (UGX)', kind: 'ugx' },
        ],
        rows: [
          ['Expired', r.unsellable.expiredCostUgx, r.unsellable.expiredRetailUgx],
          [
            'Quarantined, recalled or damaged',
            r.unsellable.blockedCostUgx,
            r.unsellable.blockedRetailUgx,
          ],
        ],
      },
    ],
  };
}

export function expiryRiskDocument(r: ExpiryRiskReport): ReportDocument {
  const notes = [
    `Stock on hand grouped by the month it expires, as at ${formatDay(r.asOfDay)}. Return, promote or transfer it before the month arrives.`,
  ];
  if (r.costsHidden) notes.push(COSTS_NOTE);
  return {
    kind: 'expiry-risk',
    title: 'Expiry value at risk',
    subtitle: `As at ${formatDay(r.asOfDay)} · next ${String(r.horizonMonths)} months`,
    notes,
    tables: [
      {
        columns: [
          { header: 'Expires', kind: 'month', weight: 2 },
          { header: 'Batches', kind: 'int' },
          { header: 'Units', kind: 'int' },
          { header: 'At cost (UGX)', kind: 'ugx', weight: 1.5 },
          { header: 'At retail (UGX)', kind: 'ugx', weight: 1.5 },
        ],
        rows: r.months.map((m) => [m.label, m.batches, m.qtyBase, m.costUgx, m.retailUgx]),
        totals: ['Total', r.totals.batches, r.totals.qtyBase, r.totals.costUgx, r.totals.retailUgx],
      },
    ],
  };
}

export function moversDocument(r: MoversReport): ReportDocument {
  const cols = (cover: boolean): ReportDocument['tables'][number]['columns'] => [
    { header: 'Product', kind: 'text', weight: 3 },
    { header: 'Category', kind: 'text', weight: 2 },
    { header: 'Units sold', kind: 'int' },
    { header: 'Revenue (UGX)', kind: 'ugx', weight: 1.5 },
    { header: 'On hand', kind: 'int' },
    { header: 'On hand at cost (UGX)', kind: 'ugx', weight: 1.5 },
    { header: 'On hand at retail (UGX)', kind: 'ugx', weight: 1.5 },
    ...(cover ? [{ header: 'Days of cover', kind: 'int' as const }] : []),
    { header: 'Last sold', kind: 'day' },
  ];
  const row = (m: MoversReport['fast'][number], cover: boolean) => [
    m.product,
    m.category,
    m.qtyBase,
    m.revenueUgx,
    m.onHandQtyBase,
    m.onHandCostUgx,
    m.onHandRetailUgx,
    ...(cover ? [m.daysOfCover] : []),
    m.lastSoldDay,
  ];
  const notes = [
    `Fast movers rank by revenue (units are not comparable between tablets and bottles). Slow movers have more than ${String(r.slowCoverDays)} days of stock at this period's pace. Dead stock is stock on hand with no sale for ${String(r.deadDays)} days.`,
    `Dead stock: ${String(r.deadTotals.products)} product(s) tying up UGX ${formatCell('ugx', r.deadTotals.costUgx)} at cost.`,
  ];
  if (r.costsHidden) notes.push(COSTS_NOTE);
  return {
    kind: 'movers',
    title: 'Fast movers, slow movers and dead stock',
    subtitle: `Sales ${formatDay(r.fromDay)} to ${formatDay(r.toDay)}`,
    notes,
    tables: [
      { heading: 'Fast movers', columns: cols(false), rows: r.fast.map((m) => row(m, false)) },
      { heading: 'Slow movers', columns: cols(true), rows: r.slow.map((m) => row(m, true)) },
      { heading: 'Dead stock', columns: cols(false), rows: r.dead.map((m) => row(m, false)) },
    ],
  };
}

export function receivablesDocument(r: ReceivablesAgeingReport): ReportDocument {
  return {
    kind: 'receivables',
    title: 'Receivables ageing',
    subtitle: `Wholesale accounts as at ${formatDay(r.asOfDay)}`,
    notes: [
      'Outstanding = invoice total − payments − credit notes. Days late are counted from the due date; an invoice with no due date is due the day it was issued.',
    ],
    tables: [
      {
        heading: 'By customer',
        columns: [
          { header: 'Customer', kind: 'text', weight: 3 },
          { header: 'Invoices', kind: 'int' },
          ...AGEING_BUCKETS.map((b) => ({
            header: AGEING_BUCKET_LABELS[b],
            kind: 'ugx' as const,
            weight: 1.3,
          })),
          { header: 'Total owed (UGX)', kind: 'ugx' as const, weight: 1.5 },
        ],
        rows: r.customers.map((c) => [
          c.customer,
          c.invoices,
          ...AGEING_BUCKETS.map((b) => c.buckets[b]),
          c.totalUgx,
        ]),
        totals: [
          'Total',
          r.totals.invoices,
          ...AGEING_BUCKETS.map((b) => r.totals.buckets[b]),
          r.totals.totalUgx,
        ],
      },
      {
        heading: 'Open invoices',
        columns: [
          { header: 'Invoice', kind: 'text', weight: 2 },
          { header: 'Customer', kind: 'text', weight: 3 },
          { header: 'Issued', kind: 'day' },
          { header: 'Due', kind: 'day' },
          { header: 'Days late', kind: 'int' },
          { header: 'Invoice total (UGX)', kind: 'ugx', weight: 1.5 },
          { header: 'Outstanding (UGX)', kind: 'ugx', weight: 1.5 },
        ],
        rows: r.invoices.map((i) => [
          i.number,
          i.customer,
          i.issuedDay,
          i.dueDay,
          Math.max(0, i.daysPastDue),
          i.totalUgx,
          i.outstandingUgx,
        ]),
      },
    ],
  };
}

export function supplierPricesDocument(r: SupplierPriceReport): ReportDocument {
  return {
    kind: 'supplier-prices',
    title: 'Supplier price history',
    subtitle: `Deliveries ${formatDay(r.fromDay)} to ${formatDay(r.toDay)}`,
    notes: [
      'Cost is per base unit (a tablet, a bottle). Change is first to latest delivery in the period. "Price rises" counts deliveries that cost more than the one before.',
    ],
    tables: [
      {
        heading: 'By supplier',
        columns: [
          { header: 'Supplier', kind: 'text', weight: 3 },
          { header: 'Deliveries', kind: 'int' },
          { header: 'Products', kind: 'int' },
          { header: 'Goods received (UGX)', kind: 'ugx', weight: 1.5 },
          { header: 'Price rises', kind: 'int' },
          { header: 'Share of deliveries dearer', kind: 'pct' },
        ],
        rows: r.suppliers.map((s) => [
          s.supplier,
          s.receipts,
          s.products,
          s.receivedUgx,
          s.increases,
          s.increaseBps,
        ]),
      },
      {
        heading: 'By supplier and product',
        columns: [
          { header: 'Supplier', kind: 'text', weight: 2 },
          { header: 'Product', kind: 'text', weight: 3 },
          { header: 'Deliveries', kind: 'int' },
          { header: 'First', kind: 'day' },
          { header: 'Latest', kind: 'day' },
          { header: 'First cost', kind: 'ugx' },
          { header: 'Latest cost', kind: 'ugx' },
          { header: 'Lowest', kind: 'ugx' },
          { header: 'Highest', kind: 'ugx' },
          { header: 'Change', kind: 'pct' },
          { header: 'Price rises', kind: 'int' },
        ],
        rows: r.rows.map((x) => [
          x.supplier,
          x.product,
          x.receipts,
          x.firstDay,
          x.lastDay,
          x.firstCostUgx,
          x.lastCostUgx,
          x.minCostUgx,
          x.maxCostUgx,
          x.changeBps,
          x.increases,
        ]),
      },
    ],
  };
}

export function expiryLossesDocument(r: ExpiryLossesReport): ReportDocument {
  const notes = [
    'Stock written off as expired, damaged or disposed, valued at the cost of the batch, by the month of the write-off, against the cost of goods sold that month (before returns). A falling line means FEFO and the expiry alerts are working.',
  ];
  if (r.costsHidden) notes.push(COSTS_NOTE);
  const line = (m: ExpiryLossesReport['totals'], label: string) => [
    label,
    m.expiredQtyBase,
    m.expiredCostUgx,
    m.damagedCostUgx,
    m.disposedCostUgx,
    m.totalCostUgx,
    m.totalRetailUgx,
    m.cogsUgx,
    m.lossBps,
  ];
  return {
    kind: 'expiry-losses',
    title: 'Expiry losses over time',
    subtitle: `${formatMonth(r.fromDay.slice(0, 7))} to ${formatMonth(r.toDay.slice(0, 7))}`,
    notes,
    tables: [
      {
        columns: [
          { header: 'Month', kind: 'month' },
          { header: 'Expired units', kind: 'int' },
          { header: 'Expired at cost', kind: 'ugx', weight: 1.4 },
          { header: 'Damaged at cost', kind: 'ugx', weight: 1.4 },
          { header: 'Disposed at cost', kind: 'ugx', weight: 1.4 },
          { header: 'Total lost at cost', kind: 'ugx', weight: 1.4 },
          { header: 'Total at retail', kind: 'ugx', weight: 1.4 },
          { header: 'Cost of goods sold', kind: 'ugx', weight: 1.4 },
          { header: 'Lost as share of COGS', kind: 'pct' },
        ],
        rows: r.rows.map((m) => line(m, m.month)),
        totals: line(r.totals, 'Total'),
      },
    ],
  };
}

export function negativeStockDocument(r: NegativeStockReport): ReportDocument {
  return {
    kind: 'negative-stock',
    title: 'Sold with no stock on the system',
    subtitle: `${String(r.totals.products)} product(s) · ${String(r.totals.qtyBase)} units`,
    notes: [
      'These items were sold while the system showed none in stock (an owner-approved override). Each stays open until a delivery is received; the next delivery is then allocated against it, earliest expiry first. A row that stays open for weeks means a delivery was never recorded or stock is missing.',
    ],
    tables: [
      {
        columns: [
          { header: 'Product', kind: 'text', weight: 3 },
          { header: 'Units sold, no stock', kind: 'int' },
          { header: 'Sale lines', kind: 'int' },
          { header: 'First', kind: 'day' },
          { header: 'Latest', kind: 'day' },
          { header: 'On hand now', kind: 'int' },
        ],
        rows: r.rows.map((x) => [
          x.product,
          x.qtyBase,
          x.lines,
          x.oldestDay,
          x.latestDay,
          x.onHandQtyBase,
        ]),
        totals: ['Total', r.totals.qtyBase, r.totals.lines, null, null, null],
      },
    ],
  };
}

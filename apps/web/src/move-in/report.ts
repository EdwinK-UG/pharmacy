import {
  toKampalaIsoDate,
  type ExportMetadata,
  type MoveInPlan,
  type MoveInRunResult,
} from '@dawa/core';
import type { CleanedMoveIn, MoveInBundle } from '@dawa/ingest/legacy';
import { buildXlsx } from '../reports/export/xlsx.js';
import { formatStamp } from '../reports/format.js';
import type { ExportIdentity, ReportDocument, ReportTable } from '../reports/model.js';
import {
  describeProductSoftNote,
  effectiveProductBrandName,
  effectiveProductKind,
  effectiveProductSellPrice,
  evaluateReview,
  type MoveInReviewState,
} from './model.js';

export interface MoveInReportInput {
  bundle: MoveInBundle;
  cleaned: CleanedMoveIn;
  state: MoveInReviewState;
  asOfIso: string;
  plan: MoveInPlan;
  result: MoveInRunResult;
}

/** The stock "as of" time as people read it: Kampala wall clock, e.g. `01/05/2026, 21:00`. */
export function formatMoveInAsOf(asOfIso: string): string {
  const ms = Date.parse(asOfIso);
  return Number.isNaN(ms) ? asOfIso : formatStamp(ms);
}

/** The saved report's file name, dated by the Kampala day of the "as of" time. */
export function moveInReportFileName(asOfIso: string): string {
  const ms = Date.parse(asOfIso);
  return `Move-in-report-${Number.isNaN(ms) ? 'undated' : toKampalaIsoDate(ms)}.xlsx`;
}

export function buildMoveInReportDocument(input: MoveInReportInput): ReportDocument {
  const { bundle, cleaned, state, asOfIso, plan, result } = input;
  const evaluated = evaluateReview(cleaned, state);
  const asOf = formatMoveInAsOf(asOfIso);

  const summaryTable: ReportTable = {
    heading: 'Summary',
    columns: [
      { header: 'Item', kind: 'text', weight: 2.2 },
      { header: 'Value', kind: 'text', weight: 2.0 },
    ],
    rows: [
      ['Source file', bundle.source.fileName],
      ['File SHA-256', bundle.source.fileSha256],
      ['Stock "as of" time (Kampala)', asOf],
      ['Products brought in', String(plan.counts.products)],
      ['Stock batches brought in', String(plan.counts.openingCounts)],
      ['Stock value at cost (UGX, rounded)', evaluated.totalStockValueUgx.toLocaleString('en-US')],
      [
        'Stock value at cost (UGX, before rounding)',
        evaluated.totalStockValueExactUgx.toLocaleString('en-US'),
      ],
      ['Suppliers brought in', String(plan.counts.suppliers)],
      ['New generics created', String(plan.counts.generics)],
      ['Shelves created', String(plan.counts.locations)],
      ['Wholesale prices set', String(plan.counts.priceListItems)],
      ['Total ledger records written', String(result.writtenOps)],
      ['Products left out (unticked)', String(evaluated.productsLeftOut)],
      ['Negative stock rows left out', String(bundle.negativeStock.length)],
      ['Zero stock rows ignored', String(bundle.zeroStockRowCount)],
      ['Rows with no quantity (blank)', String(bundle.blankStockRowCount)],
      ['Rows whose quantity could not be read', String(cleaned.summary.unreadableQuantityRows)],
      ['Items refused during import', String(result.failed.length)],
    ],
  };

  const importedProductRows = cleaned.products
    .filter((p) => {
      if (!state.selectedProducts[p.productId]) return false;
      const edit = state.productEdits[p.productId];
      return !p.alreadyInDawaTill || Boolean(edit?.updatePriceFromFile);
    })
    .map((p) => [
      effectiveProductBrandName(p, state),
      p.genericName ?? '',
      effectiveProductKind(p, state) ?? '',
      p.sellingUnit,
      effectiveProductSellPrice(p, state),
      p.wholesalePriceUgx,
      p.shelf ?? '',
      p.softNotes.map(describeProductSoftNote).join('; '),
    ]);

  const importedProductsTable: ReportTable = {
    heading: 'Imported products',
    columns: [
      { header: 'Product name', kind: 'text', weight: 2.5 },
      { header: 'Generic', kind: 'text', weight: 1.8 },
      { header: 'Kind', kind: 'text', weight: 1.4 },
      { header: 'Selling unit', kind: 'text', weight: 1.0 },
      { header: 'Retail price (UGX)', kind: 'ugx', weight: 1.2 },
      { header: 'Wholesale price (UGX)', kind: 'ugx', weight: 1.2 },
      { header: 'Shelf', kind: 'text', weight: 1.0 },
      { header: 'Notes', kind: 'text', weight: 2.2 },
    ],
    rows: importedProductRows,
  };

  const skippedRows: Array<[string, string, string]> = [];
  for (const p of cleaned.products) {
    if (!state.selectedProducts[p.productId]) {
      const reason =
        p.inactiveGroup === 'not_sold_12m_no_stock'
          ? 'Not sold in 12 months and no stock'
          : p.inactiveGroup === 'out_of_stock'
            ? 'Out of stock in file'
            : 'Unticked by owner';
      skippedRows.push(['Product', p.brandName, reason]);
    }
  }
  for (const s of plan.skipped) {
    skippedRows.push([s.step, s.label, s.reason]);
  }
  for (const f of result.failed) {
    skippedRows.push([f.step, f.label, `Refused: ${f.message}`]);
  }

  const skippedTable: ReportTable = {
    heading: 'Skipped and left out',
    columns: [
      { header: 'Type', kind: 'text', weight: 1.2 },
      { header: 'Item', kind: 'text', weight: 2.4 },
      { header: 'Reason', kind: 'text', weight: 2.6 },
    ],
    rows: skippedRows,
  };

  const tables: ReportTable[] = [summaryTable, importedProductsTable, skippedTable];

  if (bundle.negativeStock.length > 0) {
    tables.push({
      heading: 'Negative stock left out',
      note: 'Old system showed less than zero for these batches — not brought into DawaTill.',
      columns: [
        { header: 'Product', kind: 'text', weight: 2.4 },
        { header: 'Batch', kind: 'text', weight: 1.3 },
        { header: 'Old quantity', kind: 'int', weight: 1.0 },
      ],
      rows: bundle.negativeStock.map((n) => [
        n.productName || (n.legacyProductKey ? `Old product ${n.legacyProductKey}` : 'Unlinked'),
        n.batchNo ?? '',
        n.quantity,
      ]),
    });
  }

  if (bundle.wholesaleCredit12m.length > 0) {
    tables.push({
      heading: 'Credit in the old system',
      note: 'Total wholesale credit sales in the last 12 months from the old system. For checking against your book only — not stored in DawaTill.',
      columns: [
        { header: 'Wholesale customer', kind: 'text', weight: 2.6 },
        { header: '12-month credit sales (UGX)', kind: 'ugx', weight: 1.6 },
        { header: 'Invoices', kind: 'int', weight: 1.0 },
      ],
      rows: bundle.wholesaleCredit12m.map((c) => [
        c.customerName,
        c.totalCreditUgx,
        c.invoiceCount,
      ]),
    });
  }

  return {
    kind: 'stock-valuation',
    title: 'Move-in import report',
    subtitle: `${bundle.source.fileName} · stock as of ${asOf}`,
    tables,
    notes: [
      'Not imported in v1: sales history, old receipts/invoices, purchases, expenses, bank/loans, staff accounts/passwords, retail customer list, and balances owed.',
      'Keep your original export file somewhere safe and private — do not email it around.',
    ],
  };
}

export async function buildMoveInReportXlsx(
  input: MoveInReportInput,
  identity: ExportIdentity,
  meta: ExportMetadata,
  generatedAtLabel: string,
): Promise<Uint8Array> {
  const doc = buildMoveInReportDocument(input);
  return buildXlsx(doc, identity, meta, generatedAtLabel);
}

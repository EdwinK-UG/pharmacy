# ADR-012: Business reports and Excel/PDF export

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M13
- **PLAN references:** §1.2 (owner interests), §11.4 (business reports), §3.4 (projections), §14.3
  layer 4 (licence-ID watermark), §4.1 (performance), §16.1 (reviewer checklist)

## Context

PLAN §11.4 asks for a Z-report, gross profit by day/product/category/staff (batch-cost based), stock
valuation, fast/slow movers, supplier price history, expiry losses and receivables ageing, all
exportable to Excel and PDF. They must work offline, read the projections (no ledger replay per
view), stay quick on the 20,000-product / 2-year database on the 4 GB pilot PC, respect `costs.view`,
and emit no ops. M11 left a carry-over: every PDF/Excel export carries the licence-ID watermark.

## Decision

### 1. Reports are read-only queries over existing projections

`packages/core/src/reports/*` holds one function per report, each taking the Kysely handle and an
`actorUserId`. They read `sales`, `sale_lines`, `payments`, `credit_note_lines`, `stock_levels`,
`batches`, `sales_documents`, `shifts`, `stock_movements` and `unallocated_stock_movements`. Nothing
writes, nothing goes through the command bus, and no op is emitted. The only reads of the `ops`
table are for facts the projections do not keep, and they are narrow, indexed by `(type, hlc)`:
who voided or refunded a sale (the projection only keeps the sale's status), the method of a payment
received on account, and the time of a write-off movement. None of them replays the ledger.

M13 adds **no new projection table**, so there is nothing to backfill on an existing ledger and
nothing for `rebuildProjections` to get wrong. It adds nine `CREATE INDEX IF NOT EXISTS` statements
(`sales(created_at)`, `sale_lines(sale_id)`, `sale_lines(product_id)`, `payments(sale_id)`,
`sales(shift_id)`, `stock_movements(type, batch_id)`, `credit_note_lines(document_id)`,
`sales_documents(kind, created_at)`, `batches(supplier_id, product_id, received_at)`). They are
safe on a pilot ledger (idempotent; 0.56 s to build on the 20k/2-year database).

### 2. Money, quantities and time

All amounts are integer UGX and all quantities integer base units, summed in SQL (`SUM` of integers)
and never converted to floats. Ratios (margin, loss share, price change) are **integer basis points**
(`ratioBps`, half-up) and are formatted for display only. Retail value of a batch is
`(qty × price + base_qty/2) / base_qty` in integer arithmetic, per batch, so every report sums to the
same figure. Day and month buckets are Africa/Kampala (`datetime(created_at, '+3 hours')`;
no daylight saving); range bounds are half-open UTC instants computed from Kampala midnights.

### 3. Batch-cost gross profit

Each sold line already carries `cost_base` (the cost of the FEFO batch it came from, written at sale
time). Revenue = `qty × unit_price − line discount`; cost = `cost_base × qty_base`. A wholesale credit
note is a negative row (revenue = credit, cost = original line cost × returned qty) dated on the
credit note and credited to the original cashier. Voided and fully refunded sales are excluded. Tax
and till rounding are not part of revenue. Sold lines with no batch (negative-stock sales, Q06) have
no cost; the report counts them and says profit is overstated until the next delivery.

### 4. `costs.view` and `reports.view` are enforced in the core

A new permission `reports.view` (owner and pharmacist by default; grantable) opens the reports.
`costs.view` decides whether cost, profit and margin columns are filled. Without it those fields are
`null` (an en dash on screen and an empty cell in Excel, never a zero), and reports that are about
cost by nature (supplier price history) refuse with `PermissionDeniedError('costs.view')`. The check
lives in `reports/access.ts`, next to the data, not in the UI; a ledger with no users yet is open
(as the command bus and the data export are). Q65.

### 5. One document model, three renderings

Each report is turned into a `ReportDocument` (title, subtitle, tables of raw values, notes) by
`apps/web/src/reports/documents.ts`. The screen, the Excel file and the PDF are all drawn from it, so
they cannot disagree. Raw values are formatted only for display and the PDF; Excel stores the raw
integers with a number format (`#,##0`), so a spreadsheet `SUM` equals the report to the shilling.

### 6. Export libraries (offline, pinned, MIT, lazy)

| Purpose | Library | Version | Licence | Notes |
|---|---|---|---|---|
| `.xlsx` | `write-excel-file` | 4.1.1 | MIT | `universal` entry, no Web Worker, depends only on `fflate` |
| zip edit | `fflate` | 0.8.3 | MIT | adds `docProps/core.xml` and `custom.xml` (the watermark) to the workbook |
| PDF | `pdf-lib` | 1.17.1 | MIT | built-in Helvetica (no font files); simple table renderer |

Licences checked with `pnpm licenses list`: the transitive dependencies are `@pdf-lib/standard-fonts`
(MIT), `@pdf-lib/upng` (MIT), `pako` (MIT AND Zlib) and `tslib` (0BSD); `write-excel-file` brings only
`fflate`. All of them are bundled with the app; nothing is fetched at run time (`pnpm check:dist` still passes).
`exportReport()` imports the writers with dynamic `import()`, so they are separate chunks
(`xlsx` 79 kB, `pdf-lib` about 430 kB, both under 150 kB gzip) loaded on the first export only.

- **Watermark.** `reportExportMetadata()` calls the same `exportMetadata()` as the data export and
  backups (kind `report`, reference `<report>:<period>`). PDF: `pdfInfoWatermark()` fields in the
  document-information dictionary (`DawaLicenceId`, `DawaWatermark`, `Keywords`) plus the tag in
  small grey footer type. Excel: `docProps/core.xml` keywords and `docProps/custom.xml`
  (`DawaLicenceId`, `DawaWatermark`, `DawaExportKind`), not in cells. The wholesale invoice preview
  carries `<meta name="dawa-licence-id">` / `<meta name="dawa-watermark">` (React 19 hoists them to
  `<head>` while the invoice is open).
- **PDF limits.** The built-in fonts cover Latin-1 only; other characters print as `?`
  (`pdfSafe`). A table is cut at 1,500 rows in the PDF with a line saying so; Excel always has every
  row. Wide tables (more than six columns) go landscape.
- **Deterministic.** Same input and clock give byte-identical files (fixed creation date, no object
  streams), which the tests rely on.

### 7. Z-report consolidation

`computeShiftZReport` (M05/M07/M08) stays the single source of per-shift cash maths. The day close
(`dayCloseReport`) calls it for every shift opened or closed that day and adds the day-level totals,
payments net of change (same rule), voids/refunds/discounts by person, cash received on account (the
Q21 hand-off) and cash handed back for wholesale returns (Q30). The POS shift panel is unchanged.

### 8. Performance

Measured on the 20,000-product / 43,975-sale / 138,313-op demo database (2 years). Numbers are in the
PR description and below.

PERF_TABLE_PLACEHOLDER

## Deviations from PLAN.md

None. PLAN §11.4's "customer credit ageing" is the wholesale receivables ageing; "supplier
performance" is delivered as deliveries, value received and the share of dearer deliveries per
supplier. Alerts and the owner's phone digest are not part of M13.

## Alternatives Considered

- **A new `report_daily` rollup projection.** Fast, but it must be backfilled on the pilot ledger,
  rebuilt identically, and kept in step with voids, refunds and returns. The measured query times
  made it unnecessary; revisit if a pilot database is far larger than 2 years × 60 sales/day.
- **`exceljs` for Excel.** Larger (about 1 MB gz) and pulls a streaming stack for features not
  needed. **SheetJS `xlsx`** is already used for reading in M06 but its npm release is unmaintained
  and its writer is paid for styling. **`jspdf` + `autotable`**: custom Info-dictionary keys are not
  supported, and `pdfInfoWatermark` needs them.
- **Printing the HTML to PDF (`window.print`).** No programmatic metadata, depends on a driver, and
  not testable offline in CI.
- **Enforcing `costs.view` in the UI only.** A hidden column is not hidden if the query returns it;
  the check is in the core, so a UI change cannot widen it.

## Consequences

### Positive
- Reports are one query each, read-only and rebuild-proof; nothing to migrate.
- Excel sums match the screen exactly; PDF and Excel carry the licence watermark.
- Hidden costs are never confused with zero.

### Negative / Trade-offs
- The write-off month comes from the op's clock (the movement has no date of its own); a PC clock
  that was wrong when the write-off was made puts it in the wrong month.
- Cost of goods sold in the expiry-losses report is before returns, unlike the profit report.
- The PDF is plain: Latin-1 text only and no charts.
- A void or refund removes a sale from the day it was made (the day close and the Z-report agree);
  it appears under voids/refunds on the day it was reversed.

### Follow-up / Validation
- M14: put `e2e/reports-perf.spec.ts` in the performance CI; measure PDF/Excel generation of the
  largest report on the pilot PC.
- Phase 2: charts, owner's daily summary to phone, scheduled report e-mail (attachments pair with
  M08's outbox), supplier "return by" workflow.

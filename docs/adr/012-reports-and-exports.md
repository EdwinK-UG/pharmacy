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

M13 adds **no new projection table**, and one nullable column, `sale_lines.movement_id`, which
`rebuildProjections` refills exactly and which an upgrade backfills where unambiguous (see §3). It adds eleven `CREATE INDEX IF NOT EXISTS` statements
(`sales(created_at)`, `sale_lines(sale_id)`, `sale_lines(product_id)`, `payments(sale_id)`,
`sales(shift_id)`, `stock_movements(type, batch_id)`, `credit_note_lines(document_id)`,
`sales_documents(kind, created_at)`, `batches(supplier_id, product_id, received_at)`, `sale_lines(movement_id)` (partial), `stock_movements(ref_type, ref_id)`). They are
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
and till rounding are not part of revenue. A line sold on no stock (Q06) has no batch and `cost_base = 0`. `sale_lines.movement_id` (new,
nullable, written by the projection and filled on upgrade where unambiguous) links it to the
`negative_reconcile` movements that a covering delivery books, so its cost becomes the cost of the
delivered batch. Only the part no delivery has covered yet stays uncosted; the report counts those
lines and flags the overstatement. The only schema change in M13 is that one nullable column.

### 4. `costs.view` and `reports.view` are enforced in the core

A new permission `reports.view` (owner and pharmacist by default; grantable) opens the reports.
`costs.view` decides whether cost, profit and margin columns are filled. Without it those fields are
`null` (an en dash on screen and an empty cell in Excel, never a zero), and reports that are about
cost by nature (supplier price history) refuse with `PermissionDeniedError('costs.view')`. The check
lives in `reports/access.ts`, next to the data, not in the UI; a ledger with no users yet is open
(as the command bus and the data export are). Q65.

The Dashboard is available to signed-in users with `reports.view`. Its sales cards use the same
sales facts as the reports, aggregated for one Kampala day. The figures reflect the local ledger,
including changes already received and applied from other tills. The sync card shows the state of
this device's cloud connection and its last successful round. The backup card is available with
`backup.manage` and shows the latest backup recorded in the ledger. Permissions and backup metadata
are checked in the same local transaction when the dashboard opens and after permission changes
or a projection replay commit. The signed-in session refreshes its navigation permissions after
the same committed changes, so a new grant can take effect while the person is signed in. Backups,
Audit, Dashboard and Reports stay closed while the latest permissions are being checked.
Card choices are stored on this device for each signed-in user. The screen loads when opened,
independently of Sell and report export.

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
(`dayCloseReport`) calls it for every shift that overlaps the day (opened before the day ended and
not closed before it began, so a shift still open through a whole weekend appears on each day of
it). A shift that crosses midnight carries a `spansDays` flag, shown on screen with a note, because
its expected and counted cash are whole-shift figures while the day's sales and payments count only
that day. The day close adds the day-level totals,
payments net of change (same rule), voids/refunds/discounts by person, cash received on account (the
Q21 hand-off) and cash handed back for wholesale returns (Q30). The POS shift panel is unchanged.

### 8. Performance

Demo database: 20,000 products, 43,975 sales (about 60 a day for 730 days), 138,313 ops, hash chain
verified. Median of 3 runs (5 for native). Ranges are the worst case (all 2 years).

| Report | Rows | Native SQLite | Browser (SQLite-WASM) | Browser, Chromium 4x CPU throttle |
|---|---:|---:|---:|---:|
| Day close (a busy day) | 17 | 1 ms | 12 ms | 13 ms |
| Sales by day (2 years) | 730 | 289 ms | 1,940 ms | 1,816 ms |
| Sales by product (2 years) | 19,717 | 537 ms | 2,500 ms | 2,385 ms |
| Sales by category (2 years) | 27 | 442 ms | 2,202 ms | 2,577 ms |
| Sales by staff (2 years) | 1 | 339 ms | 1,643 ms | 1,836 ms |
| Sales by channel (2 years) | 1 | 290 ms | 1,838 ms | 1,822 ms |
| Stock valuation by category | 29 | 97 ms | 141 ms | 204 ms |
| Stock valuation by product | 20,002 | 217 ms | 361 ms | 416 ms |
| Expiry value at risk | 14 | 49 ms | 73 ms | 88 ms |
| Receivables ageing | 0 | 0 ms | 2 ms | 5 ms |
| Movers and dead stock (90 days) | 150 | 524 ms | 1,850 ms | 1,888 ms |
| Supplier prices (12 months) | 0 | 27 ms | 27 ms | 39 ms |
| Expiry losses (2 years) | 25 | 96 ms | 799 ms | 836 ms |

- Upgrading an existing 20k/2-year ledger (add `sale_lines.movement_id`, backfill, create the eleven
  indexes): 0.23 s native, one-off at upgrade; re-running on an upgraded database is a few ms. The
  native figures above were re-measured after the review fix (cost of reconciled no-stock sales).
- Caveats, stated plainly: the demo has no wholesale invoices and no supplier on its batches, so
  receivables ageing and supplier prices return no rows (their cost is the index lookup only; they
  are covered by the seeded unit tests). Chromium's CPU throttle applies to the page's main thread:
  the SQLite-WASM worker did not slow down measurably, so the "4x" column is mostly the main-thread
  work (building rows) and the WASM column itself is the realistic cost on a slow PC (WASM SQLite
  is 4 to 7x slower than native here, which is itself the 4x-throttle condition). The 4 GB pilot PC
  still needs a real measurement (M14 RUNBOOK).
- The slowest views are the whole-2-years sales groupings at about 2 to 2.6 s: a full scan of
  about 130,000 sale lines. A 30-day or 1-year range is a proportional fraction of that. Reports
  do **not** run beside the till for free: they share the single SQLite connection, so a sale
  committed while a long report runs waits for it (about 2 to 2.6 s for a whole-2-years grouping
  in WASM). That is harmless on the pilot's one PC, where the same person is looking at the report
  and not selling, but it is not "never blocks". Reports are read-only (no ops, no writes), and
  the POS search is an in-memory index in its own worker, so typing in the POS is never delayed.
  If a second till shares the database (Phase 2 LAN hub), long ranges should run on a replica.
- Reproduce: `node scripts/generate-demo-db.mjs tmp/dawa-demo-20k.sqlite3 --products 20000 --days 730
  --sales-per-day 60 && node scripts/bench-reports.mjs tmp/dawa-demo-20k.sqlite3` (native), and
  `DAWA_REPORTS_PERF=1 pnpm test:e2e e2e/reports-perf.spec.ts` (browser, about 11 minutes, mostly
  building the data).

### 9. Report charts

Reports opens on the table. The Chart view uses the same report permissions, Kampala calendar,
sales facts and expiry and ageing rules. Sales trends fill empty date buckets with zero within
periods that have sales facts. Ranges longer than 90 days are grouped into at most 90 successive
buckets. A percentage change uses the preceding equal-length period when both periods have facts,
the selected range ends before the current Kampala day, and the prior metric total is positive.
Rankings show up to ten products with the full filtered total. Expiry uses the existing monthly
horizon, including already expired and later batches. Receivables reads current open balances
directly into the existing five ageing buckets. Both snapshot charts show the local read time and
the selected reference date. Chart data contains aggregate metrics and product labels, and the
chart renderer loads within Reports on demand. Excel and PDF use the filtered report document
and the selected table grouping. Switching views or choosing a chart metric preserves that grouping.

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

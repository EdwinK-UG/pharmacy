# ADR-018: Removing, discontinuing and reactivating products

- **Status:** Accepted
- **Date:** 2026-12-02
- **Milestone:** P1c
- **References:** `docs/REVIEW_GUIDE.md` §2, PLAN §3.4, ADR-013 (migrations), ADR-017, `docs/QUESTIONS.md` Q94 to Q96

## Context

The product owner found no way to remove a product on staging. The ledger is append-only and stock
comes only from movements, so a product can never be a SQL `DELETE`: sales, receipts and counts refer
to it, and the hash chain must stay intact.

## Decision

1. **Three ops**, each with a required reason (3 to 300 characters) and the acting user in the
   normal op envelope (so the audit trail shows who and why): `product.removed`,
   `product.discontinued` (also records the stock on hand the person confirmed) and
   `product.reactivated`.
2. **Projection:** one new column `products.lifecycle` (`active` | `discontinued` | `removed`),
   migration 7 (ADR-013: idempotent; a product already switched off, `active = 0`, becomes
   `discontinued`). The three ops write `lifecycle` and `active` together under one last-writer-wins
   field (`product / lifecycle`), so several devices converge identically; a rebuild from the ops
   gives the same state (tested). `product.upserted { active }` keeps working and sets `lifecycle` too.
   Every list that already filtered `active = 1` (search, Sell, Receive matching, wholesale, counts,
   alerts) therefore hides both discontinued and removed products with no further change.
3. **Remove vs discontinue is decided in the core, not the screen.** `guardProductLifecycle` (command
   bus) counts rows in the history tables (`PRODUCT_HISTORY_TABLES`: batches, stock movements,
   unallocated movements, sale lines, GRN lines, credit note lines, opening count entries). History
   means `removed` is refused (discontinue instead); no history means `discontinued` is refused.
   A test fails if a new projection table with a `product_id` is not classed as history or set-up.
   A removed product is final (it cannot be reactivated); the person adds the product again.
4. **Discontinued products cannot be used.** The bus refuses `sale.completed`, `grn.posted` and
   `wholesale.invoice_issued` lines for a product that is not `active` (refunds, voids and returns of
   old sales still work). Reports are untouched: stock on hand, valuation, expiry and sales of a
   discontinued product are still reported.
5. **Stock on hand stays.** Discontinuing does not move stock. The screen warns, asks for a typed
   `DISCONTINUE`, and says the stock stays on hand and in reports until it is adjusted or written
   off. (Today a standalone stock-adjustment screen does not exist: the write-off paths are the
   wholesale quarantine inspection and the ledger's `stock.moved` ops. A screen for it is outside
   this milestone.)
6. **Till:** the POS catalogue now builds `barcodeToProductId` from active products only and a
   separate `discontinuedBarcodes` map (code to name) for the others. A scan of one says
   "Discontinued product: NAME cannot be sold" instead of adding it or calling the code unknown.
7. **Permission:** `catalogue.remove` (owner and pharmacist by default; dispenser and stock clerk
   cannot). It is a new permission, so a role the owner already customised keeps its saved list and
   needs the box ticked in Users & roles.
8. **Kind edit** (P1b carry-over) is a `product.upserted { kind }` op. `guardProductKindChange`
   refuses `medicine` while the product holds stock (> 0) in a no-expiry (9999-12-31) batch.

## Test builds only: "Erase practice data and start again"

Behind `__DAWA_TEST_MODE__` (never in production or the desktop shell), the Sample data panel can
wipe the origin and restart at the first-run screen. The page that asks still holds the database
open, so it writes a one-line pending note and reloads; the NEW page runs `applyPendingErase` before
`getAppLedger` opens the file: unregister service workers, delete caches and IndexedDB databases,
remove every OPFS entry (retrying while the old page lets go), clear local and session storage and
reload. A typed `ERASE` is required. `pnpm check:dist` fails a production bundle containing the
button or the pending-note key.

## Addendum (review of PR #36)

- `product.removed` also deletes the product's `product_barcodes` and `supplier_aliases` rows and
  clears its unit barcodes, so the real pack barcode can go on the product added again. The till's
  "discontinued" answer covers discontinued products only.
- `product.upserted { active }` now needs `catalogue.remove` too, shares the single `lifecycle`
  register with the three ops (so devices converge), cannot touch a removed product, and any
  `product.upserted` on a removed product is refused. New-product ops no longer carry `active: true`
  (the default).

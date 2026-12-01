# ADR-006: Wholesale Desk Ledger Design (settings as ops, invoice rows, quarantined returns)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M07 (Wholesale desk essentials)
- **References:** `docs/PLAN.md` §3.1 principle 6, §3.4, §10, `docs/HANDOFF.md` §4 rules 2, 5, 6, `docs/REVIEW_GUIDE.md` §2

## Context

M07 adds B2B accounts, price lists, wholesale invoices, credit sales, returns and the owner's
opt-in compliance settings on top of the M03 ledger. The plan lists tables
(`sales_documents`, `customer_ledger`, `signed_orders`, ...) but leaves open how they are written
and where the rules run. The constraints that decide it: every mutation is a typed, hash-chained
`CommandBus` op; stock comes only from movements; every compliance rule is off by default and
records nothing while off; rule logic lives in a rule pack, not in UI code.

## Decision

1. **Settings are ledger ops.** `setting.changed` (`key`, `value`) is validated per key by
   `settings.ts` and projected into a `settings` table with per-key LWW by HLC. Owner changes sync,
   are hash-chained and survive `rebuildProjections`. Unknown keys and bad values are rejected.
2. **Rules live in `@dawa/rules`** (`UG-wholesale-cap206-v1`): pure functions of
   (settings, customer, lines). `@dawa/core` depends on `@dawa/rules` (rules has no dependency on
   core, so there is no cycle). The UI renders only what the pack returns, so a rule that is
   `off` produces no finding, no prompt and no record.
3. **Enforcement is in the command layer, not the UI.** `CommandBus.dispatch` runs
   `wholesale-guards.ts` inside the dispatch transaction for `wholesale.invoice_issued`,
   `wholesale.payment_received` and `wholesale.return_posted`. A `require` buyer-licence rule, a
   missing required signed order, a `block`-mode credit limit, a `pin`-mode limit without an
   approver, unsafe or insufficient stock, and bad arithmetic all throw. The guard returns the
   **canonical payload that is hashed**: compliance fields the owner has not asked for
   (`signedOrder` when the setting is `off`, `complianceOverrides` unless
   `compliance.logOverrides` is on) are stripped, and the 24 h signed-order follow-up is added
   when `wholesale.signedOrder = follow_up`. A buggy client therefore cannot make the ledger
   record anything for an `off` rule.
4. **A wholesale invoice is a sale.** `wholesale.invoice_issued` reuses the sale projection
   (extracted as `applySaleCompleted`): rows go to `sales` (`channel = 'wholesale'`),
   `sale_lines`, `payments` and `stock_movements`, so Z-reports, stock and the gross-profit
   reports of M13 need no second code path. On top it writes `sales_documents` (invoice +
   delivery note number), `customer_ledger` and, only when applicable, `signed_orders` /
   `compliance_overrides`. Every line has a mandatory `batchId`, and `batchNo` / `expiryDate` must
   match that batch. Wholesale never sells into negative stock (no unallocated lines).
5. **Receivables = `customer_ledger`** (debit invoice, credit payment / credit note / refund
   debit). Payments carry explicit allocations (oldest-first computed by the caller, validated by
   the guard); any remainder stays as account credit.
6. **Returns land in a NEW quarantined batch.** `wholesale.return_posted` is validated against the
   invoice lines (same customer, quantity not yet returned, unit of sale, reason required). The
   goods are received (`stock_movements.type = 'refund'`, `ref_type = 'customer_return'`) into a
   new batch with the same product, batch number and expiry and `status = 'quarantined'`, so the
   good stock of the original batch is never blocked. Inspection reuses existing ops:
   `batch.status_changed` to release, `stock.moved` (`dispose`) to write off. Per-line credit is
   proportional on the net line value with cumulative half-up rounding and is computed by the
   command layer and carried in the payload, so replays and syncs never disagree by a shilling.
7. **Pilot E2E runs on the `titanium` brand** (`wholesale_and_retail`, one stock pool, retail
   home screen). The `default` brand is retail-only and hides the wholesale desk.

## Consequences

- No schema change to existing tables; new tables only (`CREATE TABLE IF NOT EXISTS`).
- `rebuildProjections` clears and replays all new tables; a test asserts identical results.
- The credit-limit manager PIN is still the shared placeholder until M10 (roles, hashed PINs):
  the guard requires `approverUserId` on the context, which M10 will bind to a real user.
- Cash collected against receivables is not yet part of the shift Z-report (Q21).
- Considered and rejected: a separate `wholesale_sales` table (duplicates stock/Z-report logic),
  a "return" movement into the original batch (would need the whole batch quarantined), and UI-side
  rule evaluation (violates "rule logic never in UI code").

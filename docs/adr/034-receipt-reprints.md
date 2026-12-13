# ADR-034: Reprinting a receipt (no drawer, and a record of each reprint)

- **Status:** Accepted (owner decision 2026-12-13)
- **Date:** 2026-12-13
- **Milestone:** Phase 3
- **PLAN references:** §4.1 and §4.3 (background print queue); §13 (the audit viewer is generated
  from ops)

## Context

The Sell screen's Reprint puts the last sale's receipt (and its labels) back in the print queue.
The queue sent the same job again, with the same options as the first print, including the cash
drawer setting. Reprints were not written down anywhere.

The owner agreed (2026-12-13) that Reprint should leave the drawer shut, and that each reprint
should be recorded "so you can see who reprinted what". The record is a new op type, which needs an
ADR and the owner's approval; this is that ADR, and that was the approval.

## Decision

1. `BackgroundPrintQueue.retry` sends a receipt with `drawer: 'off'`, whatever the first print
   used (transport defaults included). Only the sale's own first print can open the drawer. A
   first print that failed does not open it on retry either: staff open the drawer by hand.
2. A new op type, `receipt.reprinted`, with `saleId`, `receiptNumber`, `at` and `labels`
   (whether the labels were printed again). Who did it is the op's actor. It needs `sale.create`,
   the same as selling.
3. The till writes the op first and prints only once it is written. If it cannot be written (no
   one signed in, no permission), nothing is printed and the reason shows next to Reprint.
4. No projection holds it (like `patient.accessed`): the audit view reads it, under "Sales, voids
   and refunds", as "Printed receipt RCP-… again" (", with its labels" when they went too). Its
   sync footprint is empty: it commutes with every other op.

## Consequences

- `OP_SCHEMA_VERSION` stays 1. An older app that receives this op treats it as from a newer app
  (ADR-025) and asks to be updated, so every device needs this update before reprints are synced.
  Cloud sync is off for now.
- No schema change and no migration.
- Tests: `behaviour.test.ts` (a receipt printed again leaves the drawer shut), `receipt-reprint.test.ts`
  (record, audit wording, permission), `sell-parts.test.tsx` (record first, then print; nothing
  printed when the record fails).

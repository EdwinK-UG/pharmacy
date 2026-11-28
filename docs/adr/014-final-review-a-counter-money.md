# ADR-014: Final review fixes A (counter, stock and money correctness)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** Final Phase 1 review, Fix PR A (PR #5 review comment)

## Decisions

1. **A sale needs an open shift on this device.** The command bus refuses `sale.completed` with no
   `shiftId`, or one that is unknown, closed or belongs to another device. Every sale is therefore
   in a Z-report. The POS asks for a shift before tender.
2. **Voids and refunds are netted in the shift where they happen.** `sale.voided` and
   `sale.refunded` gain an optional `shiftId` (old ops have none). New projection table
   `shift_cash_events` (migration 4, `rebuildProjections`) holds one row per void or refund
   (cash that left the drawer) and per cash `wholesale.payment_received`. A sale reversed in
   another shift stays in its own shift's figures, so a closed Z-report never changes; the cash goes
   out in the shift of the reversal. A reversal with no `shiftId` behaves as before (same shift).
3. **Cash on wholesale receivables** carries `shiftId` (required by the bus for cash) and is added
   to expected cash.
4. **No-stock voids find their line by `sale_lines.movement_id`**, compensate every
   `negative_reconcile` movement a delivery booked against it, then cancel the open remainder.
5. **Non-cash payments may not exceed the total** (change only comes out of cash), **line discounts
   may not exceed the line gross**, and **a batched line above the batch stock** needs
   `stock.negative_override` (actor or approver), so parked and restored carts cannot skip it.
6. **Cart model:** one request per product and unit, which FEFO may split into lines. Changing a
   request rebuilds all its lines; a pack that straddles a batch boundary is priced pro-rata
   (largest remainder) so lines add up to packs x pack price; dose, warnings and discount live on
   the whole request; a parked or restored cart is re-allocated against today's stock.
7. **`AUTO` credit note number:** the bus allocates `CN-...` inside the dispatch transaction, so a
   double submit cannot take one number twice.
8. **Migration runner:** a step with `rebuildProjections` on a ledger with no ops needs no rebuild
   function (nothing to replay).

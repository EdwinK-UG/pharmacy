# ADR-031: The same wholesale goods taken back on two desks

- **Status:** Accepted (owner decision 2026-12-10, option B)
- **Date:** 2026-12-10
- **Milestone:** T48 (whole-project review, Phase 2)
- **PLAN references:** §10.4 (wholesale returns into quarantine), §13 (the core enforces the
  rules), Q23 (pay back or keep as account credit); ADR-025 §2 (canonical order, first wins,
  `sync_conflicts`) and §6 (Needs attention on Devices & sync)

## Context

A wholesale return (`wholesale.return_posted`) takes goods of one invoice back into a new
quarantined batch and credits the customer. The credit can reduce what the invoice still owes, be
paid back (cash from the till's open shift, or MoMo or card), or be kept as account credit. The
command bus refuses a return of more than is still returnable on each invoice line: what was sold,
minus what earlier credit notes took back (`listReturnableLines`). That check and the op came in
the same commit, so a ledger written on one desk never holds an over-return.

With sync (ADR-025), two desks can each take back the same goods while offline. Each desk's check
passes against what that desk knows. The projection never checked again, so after sync both
returns applied in full.

Synthetic probe: INV-1 sells 2 tablets, paid (UGX 1,400). Offline, desk A and desk B each take
both tablets back with pay-back. After two-way sync, both devices showed:
- 4 tablets returned of the 2 sold;
- two cash refunds of UGX 1,400 (UGX 2,800 paid back on a UGX 1,400 invoice);
- two quarantine batches of 2;
- two credit-plus-refund pairs on the customer's account.

On an invoice on account, the invoice was credited twice. The devices converge and rebuild to the
same state, so no existing check noticed.

The return op fixes its money at the desk: the credit of each line, the part applied to the
invoice (`appliedToInvoiceUgx`) and the amount paid back (`cashRefundUgx`, `refundMethod`). Its
goods go into their own quarantine batch, which later ops (release after inspection, disposal) can
name. A rule for the later return has to decide what happens to both.

## Decision

When a `wholesale.return_posted` applies, in canonical (hlc, id) order, it is **over** if any of its
lines takes back more of an invoice line than is still returnable. "Still returnable" means:
- what that line sold;
- minus what the returns before it in ledger order took back (their `credit_note_lines`, credited
  or not);
- minus this return's own earlier lines on the same invoice line.

It is the bus's rule, applied again where the order is final.

For a return that is over (option B):

- **The goods are kept.** Its quarantine batches and their stock movements apply as before: the
  stock physically came back, and later release or disposal ops may name those batches.
- **Its lines are kept, with no money.** Its `credit_note_lines` rows are written with
  `line_total = 0`, so the goods still count as taken back (a later return of the same goods is
  over as well) and reports show no credited revenue for them. Reports still subtract its
  quantity and its cost (with no revenue), so on that day the product's units sold can go
  negative and gross profit rises by the cost of the extra goods: goods kept, money skipped.
- **Its credit note document is kept, with no money.** The document is written with
  `total_ugx = 0`, so its number stays taken and the desk's credit note series never reuses it.
- **All its money is skipped.** No credit is applied to the invoice, no `customer_ledger` rows
  are written (credit note, refund) and no `wholesale_cash_refunds` row is written.
- **A conflict is recorded.** It goes into `sync_conflicts`, kind `wholesale_return`: `code` is
  the invoice, `winner_id` is the return it clashed with (the latest earlier return that took
  back goods of the same invoice line and counts in the books, that is, is not itself recorded as
  the later one of such a clash), and `loser_id` is this credit note. Earlier returns are applied
  first in canonical order, so every device and a rebuild name the same one. If no earlier return
  took back goods of that line, the winner is the return itself (it went over on its own; the bus
  never writes that). With three returns split across lines, the only earlier return on a line can
  itself be the later one of another clash: its goods still count as taken back, so the next
  return is over too, and it is named, but its money does not count either.
- **The owner is told.** Devices & sync lists the conflict under **Needs attention**: the invoice,
  both credit note numbers ("CN-1 counts in the books; CN-2 does not", or "Neither counts in the
  books" when the first is itself the later one of another clash) and what the later device
  gave that the books do not count. A pay-back: "Device … paid back UGX 2,800 in cash that the
  books do not count: check the cash." (by MoMo or card: "check the payment"). Invoice or account
  credit: "The customer did not get the UGX 1,400 credit of CN-2." A split return names both.
  Nothing in the ledger settles it, so it stays listed.

**Whole-return money skipping, not per line.** If one line of the later return goes over, the money
of the whole return is skipped, including lines that on their own were still returnable. This is
the simplest rule that never takes back more goods than were sold. A per-line rule would credit only some
lines of a return whose invoice credit and pay-back were fixed at the desk for the whole credit.
It would then need a new rule for which part to cut: the invoice credit, the pay-back or the
account credit. The conflict names the whole later credit note, so the owner can settle it with
the customer; the goods are already in quarantine.

**Single-desk ledgers replay exactly as before.** On one desk, the bus refuses an over-return
against the same state the replay sees, so no return in such a ledger is ever over and every one
applies as it always did. A test checks this, and the full suite's rebuild-parity tests pass
unchanged.

**Applying a return again gives the same answer.** The quick check counts every other applied
credit note. Only when it finds an over-return is the answer confirmed against the returns that
really sort before this op (a lookup of the invoice's return ops). The common case therefore costs
one indexed sum per line, and re-applying an earlier return after later ones never flags it.

`wholesale.return_posted` stays `global` in the footprint table (ADR-025), so a late return always
replays in canonical order. No new op type, no payload change, `OP_SCHEMA_VERSION` stays 1.
`PROJECTION_VERSION` is 2, the bump made by the R1-M1 reversal fix that ships with this change (no
release between them), so a checkpoint built with the old rules is not reused.

## Deviations from PLAN.md

None. This implements PLAN §10.4 (a return is checked against exactly what was sold) for ledgers
merged from several devices. It follows ADR-025's rule that the first claim in ledger order wins
and the later one is recorded in `sync_conflicts`.

## Alternatives Considered

- **Option A: skip the whole later return** (no goods, no money) and record a conflict. Rejected:
  the goods physically came back to the second desk. Its quarantine batch would not exist, so a
  later release or disposal of it would point at a batch that is not there, and stock on hand
  would be wrong.
- **Option C: cap each line and recompute the credits.** Rejected: the return's money split
  (invoice credit, pay-back, account credit) was fixed at the desk for the whole credit. Capping
  lines needs new money rules for which part to cut, a larger change to what an existing op
  means, for a mistake that is rare and that the owner settles by hand anyway.

## Consequences

### Positive
- The books never count a credit or a pay-back for more goods than were sold, on every device.
- Stock stays true: all goods that came back are in quarantine.
- The owner sees which desk paid out money the books do not count, and how much.

### Negative / Trade-offs
- In a mixed later return, lines that on their own were fine get no credit either. The owner
  settles them with the customer.
- The later desk's cash count is short by what it paid out. The conflict says so; nothing in the
  ledger dismisses it.

### Follow-up / Validation
- A "settled" action for `sync_conflicts` items would need a new op type (separate decision).

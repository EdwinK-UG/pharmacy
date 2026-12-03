# ADR-008: Labels & Receipts (one layout, three outputs; tear-off slips; print never blocks)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M09 (Labels & receipts)
- **PLAN references:** §4.1, §4.3, §4.5, §9.6, §1.3 (labelling is an NDA GPP indicator);
  `docs/QUESTIONS.md` Q03, Q31–Q35

## Context

M05 shipped an 80 mm ESC/POS receipt, a browser-print fallback and a background queue. M09 adds
the dispensing label (50×30 and 60×40 mm), the tear-off dose section for pharmacies with no label
printer, and golden tests. The non-negotiables apply: no invented clinical content, TIN only when
set, identity from the single tenant source, offline, and printing must never block the counter.

## Decision

1. **One layout model, three outputs.** `@dawa/print` resolves a `LabelContent` (identity, patient,
   drug, quantity/date/initials, dose, warnings) once and renders it as plain text, ESC/POS bytes
   and HTML. The receipt works the same way: `layoutReceipt()` returns styled lines (body and
   tear-off slips) and the text, ESC/POS and HTML formatters only serialise them. The formats
   therefore cannot disagree about what is on the paper; golden files pin each one.
2. **Setups from PLAN §9.6.** `ReceiptOptions.dose`:
   - `list` (default; used when a label printer prints the real labels): a compact "DOSAGE
     INSTRUCTIONS" list as the backup copy;
   - `tearOff` (no label printer, the "budget" setup): one slip per dispensed item below a "tear
     here" rule, each repeating pharmacy name and address, patient (if known), drug, quantity,
     date, dispenser initials, dose and warnings;
   - `none`.
     The device setting `labelSize: off | 50x30 | 60x40` chooses between them (`apps/web/src/print`).
3. **Identity.** Trading name and address are always printed (wrapped, never truncated, on every
   label page and every slip); legal name when it differs; phone and TIN only when non-blank. The
   package takes identity as input; the POS passes `getActiveTenantIdentity()` (the single tenant
   source: `apps/web/src/tenant.ts` until M11, the verified licence after). The old hard-coded
   `tin: null` in the POS is gone, so a licence with a TIN prints it everywhere.
4. **Dose text comes from the 1x3x5 shorthand.** `doseInstructionsFor()` regenerates the text
   from `parseDosageShorthand()` at print time, so what the pharmacist typed is what prints; the
   stored text is only a fallback. No dose is ever free-typed or invented. A line with no
   shorthand has no label and no slip.
5. **Warnings.** Only the three standard warnings from PLAN §4.5 exist (`keep_out_of_reach`,
   `shake_well`, `complete_course`). "Keep out of reach of children" always prints; the dispenser
   adds the other two per line. Nothing is inferred from the drug (that would be clinical
   content).
6. **Never lose text.** Labels are paginated by block: the dose is never split unless it is longer
   than a whole label; a label that is followed by another says "continued on next label" and the
   continuation repeats the pharmacy and drug. HTML labels are not clipped (`overflow: visible`,
   one sheet per label) so a long dose flows to the next sheet.
7. **ESC/POS details.** Font B at 20-dot line spacing for labels (42 / 49 columns, 11 / 15 lines
   for 50×30 / 60×40 at 203 dpi); labels end with a form feed (label-gap printers) or a partial cut
   (`end: 'cut'`, dual-mode 80 mm printers). Text is folded to printer-safe ASCII (accents
   stripped, `?` for the rest) instead of emitting UTF-8 bytes a PC437 printer would garble.
   Number and date formatting do not use `Intl`/`toLocaleString`, so output is identical on every
   machine (the golden files depend on that).
8. **PDF.** The HTML fallback is print-ready at the real stock size (`@page`), and "Save as PDF"
   in the browser print dialog is the PDF path. No PDF library was added (no new dependency).
9. **Transports.** `PrinterTransport` now has `printReceipt` and `printLabels`. Implementations:
   `MockPrinterTransport`, `BrowserPrintTransport` (injectable HTML sink, hidden iframe by
   default), `RawBytesTransport` (hands ESC/POS to a device writer) and `RoutingPrinterTransport`
   (receipts and labels to different printers). The Tauri/WebUSB writer for `RawBytesTransport`
   needs real printers and is left to the pilot hardware step (`docs/pilot/RUNBOOK.md`, M14).
10. **Printing never blocks the counter.** The sale commits first; then the POS builds documents
    and enqueues inside its own `try/catch`. The queue returns immediately, runs one job at a
    time, fails a job on a thrown error or after 30 s of no response, keeps going with the next
    job, shows the state live (`subscribe`) with Reprint, and never throws into the sale.
11. **i18n.** Every fixed word lives in `PrintMessages` (English first); `registerPrintMessages()`
    adds a locale and unknown locales fall back to English. No translated clinical text is added
    (Luganda etc. need pharmacist-reviewed packs, PLAN §4.5).
12. **E2E.** Under automation `BrowserPrintTransport` can record the HTML instead of opening the
    dialog (`localStorage dawa.print.capture = html`, read from `window.__dawaPrinted`); the E2E
    prints a sale through the real HTML fallback and checks the label and the tear-off receipt.

## Consequences

- Receipt text changed slightly: the timestamp is `dd/mm/yyyy HH:mm` (no comma), long item names
  wrap instead of being cut, the title and TOTAL are bold on ESC/POS.
- A bug in the shorthand text was fixed on the way: a syrup said "5 mls" (now "5 ml").
- Printer geometry (printable width, gap, 203 vs 300 dpi) is a constant per label size; the pilot
  hardware check should confirm it. If a model differs, change `LABEL_SPECS` and re-bless the
  goldens.
- Reprint of an old sale is available while its job is in the in-memory queue (this session).
  Reprinting from the ledger later needs the dose text on the sale lines, which already carry
  `labelInstructions`; the warnings are not stored. Carry-over, not built here.

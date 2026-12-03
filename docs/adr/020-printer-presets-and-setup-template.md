# ADR-020: Printer model presets and the setup template

- **Status:** Accepted
- **Date:** 2026-12-03
- **Milestone:** PRINT1
- **References:** ADR-008 (labels and receipts), `docs/pilot/RUNBOOK.md` §7

## Context

Every new client needs the printers set up by hand: paper width, characters per line, cut, cash
drawer, label resolution. The app hard-coded one 80 mm receipt layout (42 columns, partial cut) and one
label resolution. Configuring several installs the same way by hand is slow and error-prone.

## Decision

1. **Presets, not detection.** `packages/print/src/printer-presets.ts` lists the models sold here
   (receipt: Xprinter XP-58, XP-80/80C, XP-Q80; Epson TM-T20, TM-T82; Rongta RP80, RP58; Gprinter
   GP-58, GP-80; HPRT TP805; generic 58 and 80 mm. Label (TSPL): Xprinter XP-365B, XP-420B; TSC TE200;
   Gprinter GP-1324D; generic). A preset fills paper width (characters per line), code page, cut, cash
   drawer, and for labels language, resolution and size. Every value stays editable, and the values
   are the models' usual ones, confirmed by the Test receipt / Test label on the real printer.
   Zebra (ZPL) is listed as "not supported yet" and cannot be chosen.
2. **The engine takes options; the defaults are the old behaviour.** `ReceiptOptions` gains `cols`,
   `codePage`, `cut`, `drawer` and `footer`; `TsplOptions` gains `dpi`. With none of them the output is
   byte-identical to before (the golden files are unchanged). The app passes a setting only when it
   differs from the old default.
3. **Cash drawer opens only for a sale that includes a cash payment** (a card or mobile-money sale
   leaves it shut), as `ESC p` on pin 2 (usual) or pin 5.
4. **Text stays printer-safe ASCII.** The code page is sent in the job header, but no accented text is
   printed yet, so the choice has no visible effect today; it is there for printers that need a
   specific page selected.
5. **These are device settings** (browser or desktop storage), like the existing print settings: never in
   the ledger, never synced.
6. **Setup template** (`apps/web/src/setup/`): one JSON file with the printer models and their
   settings, the receipt footer, global and per-category alert rules, and the owner-customised roles.
   It deliberately holds no people, products, sales, licence, identity, printer names or dispenser
   initials. Loading it parses and validates everything first (the same payload schemas the ledger
   uses; an unknown format or version, an oversized file, a product-scoped alert rule or an owner role
   is refused with a plain message), then applies alert rules and roles through the command bus as the
   signed-in person (permission-checked, in the audit trail) and the printer part to this device,
   which keeps its own printer names.

## Consequences

- A preset can be wrong for a particular unit (a model with a variant that differs); the test buttons
  and editable fields are the answer, not more presets.
- 300 dpi keeps the label's millimetres (width and line spacing scale) but the built-in TSPL font is
  physically smaller at 300 dpi; no 300 dpi printer is in the preset list.
- Settings that live in the ledger (owner settings such as compliance modes) are not in the template;
  adding them later is a new template version.

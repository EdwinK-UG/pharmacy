# ADR-017: Pilot onboarding: drug dictionary, opening stock count, in-store barcodes, no-batch receiving

- **Status:** Accepted
- **Date:** 2026-12-02
- **Milestone:** P1 (pilot onboarding)
- **References:** `docs/HANDOFF.md` §4, `docs/REVIEW_GUIDE.md` §2, PLAN §3.4, §4.1, §7, ADR-013
  (migrations), `docs/pilot/RUNBOOK.md` §14

## Context

The pilot pharmacy is installed with **no stock records**, some products with **no barcode**, and
some supplier invoices with **no batch numbers**. It must start selling at once, offline, and reach a
complete catalogue and stock list in a few days without closing the shop.

## Decisions

### 1. The NDA drug dictionary is a build-time reference, loaded lazily

- `scripts/build-nda-dictionary.mjs` turns `data/reference/nda/nda-register-human-YYYY-MM.xlsx` into
  `apps/web/src/reference/nda-dictionary.json` (compact tuples with shared string tables, versioned
  `nda-human-YYYY-MM`, deterministic). `pnpm nda:check` and a script test fail if the committed file is
  not what the newest register builds. All parsing and mapping live in `@dawa/core`
  (`nda-dictionary.ts`) so they are unit-tested; the script only reads the spreadsheet.
- It **never creates** a product or stock. Picking an entry only fills the Quick Add form
  (brand, generic, strength, dosage form, pack levels, manufacturer, NDA number); the person confirms and
  sets the price and the regulatory class (the register has neither). No clinical text is invented.
- **Search** runs in its own Web Worker with the same `PharmacySearchIndex` the till uses (ADR-003). The
  register is a separate chunk (634 KB, about 200 KB compressed), fetched and decoded by the worker
  only when a product-creation field is focused: the sign-in screen and the till never wait for it.
  Measured on the dev machine: parse 10 ms, decode 8 ms, index build 78 ms, search p95 0.22 ms
  (target under 50 ms, PLAN §4.1). The chunk is in the service-worker precache, so it works offline.
- **Generic mapping**: an NDA generic is matched to an existing generic after dropping salt words
  (hydrochloride, sodium ...) and sorting combination parts; an ambiguous key is left unmatched. 838 of 3,988
  entries match the 40 seeded generics. An unmatched generic is created as `gen-nda-<slug>` (one id per
  generic however the register spells it) when the product is saved.
- **Dosage forms** map to the 14 app forms by keyword (3,982 of 3,988); the rest keep the user's form.
- **Pack size** (deviation from the brief's example, flagged in the PR): the register's last number is the
  content of the innermost unit and the numbers before it count the units. `1x10x12 tablet blister` is
  10 blisters of 12 (120 tablets). The brief read it as 12 blisters of 10 (also 120). The register decides
  it: Exforge 5/160 `1X2X14` (2 blisters of 14 = 28 tablets, the real pack), Exforge HCT `1X4X7` (28),
  atorvastatin `1X3X10` (3 strips of 10), ampoules `1X10X2 ML` (10 ampoules of 2 ml). The total
  is identical either way and the strip size is an editable suggestion, so a wrong guess costs one edit.

### 2. Opening stock is ops, never a quantity write

- New ops `opening_stock.counted` (a batch + an opening `receive` movement with `ref_type
  'opening_count'`), `opening_stock.voided` (a reversing `adjust` movement) and `opening_section.finished`.
  Permission: `stock.adjust` (owner, pharmacist, stock clerk). Projections `opening_count_sections` and
  `opening_count_entries` are rebuilt from the ops; rebuild parity is tested.
- **Each line is written the moment it is added**, so a power cut loses nothing and a restart resumes from
  the ledger; **Edit** is void + recount, **Delete** is void. Both stop at **Finish section**, and a
  void is refused once anything from that batch was sold (the stock adjustment is the way after that).
- **Selling during the count** (the till's no-stock path, Q06). A line carries `countedAt`, the moment the
  shelf was read. Unallocated sales made **before** `countedAt` are already gone from the shelf, so they
  are settled with **no movement** (marker `COUNTED`); sales made **after** it (between reading the shelf
  and pressing Enter) were still on the shelf and are charged to the new batch by the normal
  `negative_reconcile`, capped at the batch quantity. Charging both against the count would subtract the
  same goods twice. Tested with sales on both sides, an over-sale, and rebuild parity.
- A counted batch that is already expired is allowed (the shelf is the truth) and is blocked from sale
  by the existing expiry rule; the screen says so.

### 3. In-store barcodes

EAN-13 in the GS1 restricted-circulation range (prefix 20 to 29): `2` + 11 random digits + check digit
(`packages/core/src/internal-barcode.ts`), checked against `product_barcodes` and unit barcodes, with the
ledger's unique `code` column as the final guard. They parse as plain EAN-13 in the scanner path (a 13-digit
code starting `21` is not read as GS1 data). Stickers: TSPL (`BARCODE ... "EAN13"`), ESC/POS (`GS k 67`) and
the browser fallback (inline SVG drawn by `ean13Svg`, no library). The A4 scan book is 3 x 12 cells per page,
alphabetical, with the name range and page count in each header.

### 4. No batch on the invoice

A Receive line can be marked **No batch on invoice**. The batch then comes from the pack (scan-to-tick fills it,
or it is typed); with none there either the app makes `NB-<supplier>-<yyyymmdd>-<n>` when the owner
setting `receiving.autoBatchId` is on (default **on**), flagged `batch_auto` in the data and on screen. The
command bus accepts `batchAuto` only when the setting is on and the id has that shape. **Expiry stays
required** (checked by the validator and by the bus). A recall cannot match an automatic batch by number: the
tooltip, the warning and the RUNBOOK say so.

### 5. Migrations: one rebuild, on the final schema

Migration 5 adds `batches.batch_auto` and the two count tables and asks for a projection rebuild. Running
the old rule (rebuild after each step that asks) would replay ops with today's code against a database
that still lacks a later step's table or column, and failed on a brand-new database. The runner now runs
every remaining `up` from the first rebuilding step, performs **one** rebuild, then records the newest version
(a power cut before that repeats the same idempotent steps). Tested from versions 3 and 4 and on a new database.

## Consequences

- The main web bundle grows by 46 KB raw (+13 KB compressed; the count screen is a lazy chunk of 17 KB);
  the precache grows by about 690 KB, almost all of it the dictionary.
- Existing ledgers upgrade through migration 5 with a rebuild on first start.
- A later milestone could move the register's generic matching to a user-editable synonym list.

## Addendum (P1b): non-medicine items and the candidate matcher

- **Kind.** `products.kind` is `medicine | medical_device_consumable | cosmetic_personal_care | supplement | other`
  (migration 6; an absent kind means a medicine, so every existing product is right with no rebuild).
  A non-medicine is stored with `regClass 'Unclassified'` (no class rule or buyer-licence check applies),
  no generic, strength or dose form.
- **No expiry.** The expiry stays a required date in every op; stock with none stores the far date
  `9999-12-31` (`NO_EXPIRY_DATE`). Every comparison keeps working with no special case (never expired, never in
  an alert window, always long enough shelf life), FEFO sorts it after every dated batch and, among such batches,
  oldest received first (batch ids are time-ordered), and the expiry-risk report leaves it out. The screens say
  "No expiry". **A medicine can never have it**: `guardExpiryForKind` runs in the command bus for
  `batch.received`, `grn.posted` and `opening_stock.counted`, and the Receive validator refuses the tick for a
  medicine (`MEDICINE_NO_EXPIRY`).
- **Non-drug dictionary** (`non-drug-dictionary.ts`): about 50 generic items (names, kind, unit names; no
  brands, no pack quantities, nothing clinical). Searched next to the NDA register with a source tag.
- **Matcher** (`reference-match.ts`, exported from `@dawa/core/reference`): `rankCandidates(description, entries,
  {strength, form, packBaseQty})` returns ranked, scored candidates, tolerating a misspelt or cut-short name. A
  line that looks like a consumable gets non-drug candidates and **never** an NDA drug. It reads names only
  (quantities, batches and prices in the text do not move the result). **It is not wired into `matchInvoiceLine`:**
  when it is (P2, reader improvements) the catalogue and supplier aliases must win first and candidates are only
  suggestions the person confirms.
- Reports group by kind where there is no therapeutic class; low-stock counts no-expiry stock as sellable.


## Addendum (P1b): the dictionary is a union of four NDA files

The product owner added the November 2026 snapshots (`data/reference/nda/SOURCES.md`). The dictionary is now
built from every `nda-register-*` file in that folder:

- **Lists and sources.** Human medicines (`nda_human`, xlsx), human herbal (`nda_herbal`, csv) and local
  traditional herbal (`nda_local_herbal`, csv). Every entry keeps its `source`; a herbal entry has no generic or
  strength (nothing is invented) and defaults to kind medicine.
- **Union by NDA number, newest first.** Within a list the newest month wins; a number found only in an older
  file is **kept** with `inCurrentRegister: false` (the 2026 list has 2,164 fewer numbers than 2024, which looks
  like registrations not renewed, and pharmacies still hold that stock). The screens show "Not in the current
  NDA register. You may still hold stock of it." and never hide it; the search gives the current ones a small
  lead on a tie. A number in two lists belongs to the first; the same number twice inside one file is skipped and
  reported.
- **Reading the files.** Header row found by name (the 2026 sheet has a blank and a note column and calls the site
  "COMPLIANT SITE"); optional generic/strength/licence-holder columns; byte-order mark dropped; the known mojibake
  (`Â€™`, `Â€—`, `Â€“`) repaired; newlines in names and addresses folded to spaces; a pack cell may hold several
  lines ("I." / "II." prefixes, `*` as the multiplication sign) or free text ("100GM & 120GM"). Dates are read
  as Excel serials, ISO text or `a/b/YYYY` (month first in the human and herbal lists, day first in the local
  traditional one; a part above 12 is always the day). Numbers such as `HDA094`, `THA 1020` or `HDA129/02/16` are
  kept as they are.
- **Format 2** of the compact file adds the source and the current flag per entry and lists the files it was
  built from. Cost: the lazy chunk is 839 KB (was 634 KB); it is still never loaded at start-up.

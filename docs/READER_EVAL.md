# Invoice photo reader: evaluation harness (P2a)

The photo reader turns a photographed supplier invoice into a draft GRN: preprocessing, OCR
(PaddleOCR PP-OCRv6 tiny on onnxruntime-web wasm), table reconstruction, product matching. This
page explains how to **measure** it, what each **improvement flag** does, and the **privacy rule**
for real invoices. PLAN §5.6 says the reader must be measured before models or parsers are changed;
this is that harness.

## 1. The privacy rule (read this first)

- **Real invoices never enter git, CI, a pull request, a chat, or any service.** They live on one
  machine. `data/fixtures-private/` is in `.gitignore`; keep the private set outside the repo anyway.
- You share **aggregate-only** reports. `--aggregate-only` is the default: the report holds counts,
  percentages, timings, error _shapes_ (`digit_dropped`, `one_character`), and anonymous labels
  (`S1`, `S2`, `inv-01`). It holds no invoice text, supplier name, invoice number, product name,
  value or file name. The harness refuses to write a report that breaks this
  (`assertAggregateOnly`).
- `--no-aggregate-only` (and `--dump-pages`) write what was read next to the truth. That is invoice
  content: use it only to debug on the private machine, and delete the file afterwards.
- No network. The harness aborts every request that is not to `127.0.0.1` and fails the run if there
  was one (`environment.blockedExternalRequests`). The reader itself never calls out (HANDOFF §4 rule 7).

## 2. Running it

```
pnpm build                                   # compiles @dawa/ingest and the packages it uses
node scripts/prepare-ocr-assets.mjs          # the pinned OCR models + wasm runtime (once)
pnpm reader:eval \
  --truth <dir of truth JSON> \
  --images-root <dir the truth image paths are relative to> \
  [--catalogue <catalogue.csv>] \
  --out <report.json>
```

**What runs where.** The harness runs the reader in **headless Chromium** (Playwright), not in
Node, because the app's OCR is the browser build of PaddleOCR-js. The page is
`packages/ingest/eval-web/`, bundled by Vite (the app's bundler) and served from `127.0.0.1` with
the app's own `/ocr-models` and `/ort` files. It imports **the same module the app uses**
(`packages/ingest/src/photo-reader.ts`; `apps/web/src/receiving/ocr-extractor.ts` is a thin wrapper
around it), so preprocessing, OCR and models are identical. Table reconstruction, product matching
and the metrics run in Node from the compiled `dist` of the same package: same code, no browser
needed. OCR text is cached per preprocessing choice, so comparing several variants costs one OCR
pass per distinct preprocessing.

If Playwright's own Chromium is not installed (cloud containers), the harness uses
`/opt/pw-browsers/chromium`, or `--chromium <path>`, or `DAWA_CHROMIUM_PATH`.

### Options

| Option                   | Meaning                                                                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--truth <dir>`          | one ground-truth JSON per invoice (format below)                                                                                                              |
| `--images-root <dir>`    | image paths in the truth are relative to this; paths that escape it are refused                                                                               |
| `--catalogue <csv>`      | products to match descriptions against: `id,brand_name,generic_name,strength,dosage_form` (+ optional `pack_base_qty`); header names are case-insensitive       |
| `--nda <json>`           | the NDA dictionary (default: the app's `apps/web/src/reference/nda-dictionary.json`)                                                                          |
| `--out <file>`           | the report                                                                                                                                                    |
| `--flags <spec>`         | one run: `default`, `none`, `all`, or a list such as `blue-ink,deskew`, or `+blue-ink,-cleanup` (relative to the app default)                                 |
| `--variants "n=spec;..."`| several runs to compare; the first is the baseline. `--ab` = baseline, each flag alone, and all                                                              |
| `--assert "rate>=pct,..."` | exit 1 when a headline rate of one variant is below a floor (used by CI)                                                                                    |
| `--limit <n>`, `--chromium <path>`, `--aggregate-only` / `--no-aggregate-only`, `--dump-pages <file>` | as above |

### Truth format

One JSON per invoice, as the private set uses it:

```json
{
  "supplier": "...", "invoice_number": "...", "invoice_date": "YYYY-MM-DD", "currency": "UGX",
  "images": [{ "file": "a-p1.jpg", "page": 1, "role": "page" }],
  "line_items": [{
    "description": "...", "pack": "...", "qty": 5, "free_qty": 0, "batch": "...",
    "expiry": "YYYY-MM", "expiry_raw": "30-Sep-27", "unit_price": 12500, "amount": 62500,
    "row_no": 1, "page": 1, "uncertain": ["batch"], "product_id": "optional"
  }],
  "totals": { "grand_total": 92500 },
  "has_batch_numbers": true, "pen_marks": [], "layout_notes": "..."
}
```

- Fields named in a line's `uncertain` are **not scored** (the truth author is unsure of them).
- `product_id` is optional: the catalogue id (or NDA number, or non-drug id) the description should
  match. Without it the harness reports _agreement_ instead (below).
- Images with `role` `ignore` or `skip` are not read. Pages are read in `page` order and read as one
  invoice.

## 3. What the report contains

`variants[]` (one per run), each with `metrics`, `bySupplier` (`S1`, `S2`, ... sorted by supplier
name), `perInvoice`, `perImage` (OCR time, deskew method and angle, share of pixels the ink step
repainted) and `timing` (mean / median / p90 ms per page, preprocessing and OCR separately).
`comparison[]` gives every later variant minus the first, in percentage points.

Metrics (`rate` = `ok / n`; `n` is always shown so a rate on three lines is visible as such):

- **header**: `supplierMatch` (half of the supplier name's words found), `invoiceNo`, `date`,
  `grandTotal` (the printed total vs `totals.grand_total`).
- **lines**: `recall` (truth lines found), `precision` (read lines that are real), `exactLine`
  (every scored field of a found line right). Lines are paired **in order** by description
  similarity, amount, qty and rate (an invented or missed line cannot pair two others).
- **fieldsOnMatched / fieldsOnTruth** for `description` (>= 85 % similar), `qty`, `freeQty`,
  `unitPrice`, `amount` (within 0.5), `batch` (case, spacing and punctuation ignored), `expiry`
  (year-month). `fieldsOnTruth` counts a missed line as wrong; **this is the end-to-end number**,
  `fieldsOnMatched` isolates the cell reading.
- **invented**: a batch / expiry read where the truth has none.
- **arithmetic**: `predConsistent` (qty x rate = amount on the lines read), `truthConsistent`
  (the same on the truth: the ceiling), `sumMatchesTotal`, and for the row check
  `flagPrecision` / `flagRecall` (when a row is flagged `mismatch`, was a figure really misread; of the
  misread rows, how many were flagged).
- **matching** (needs `--catalogue` or the `reference` flag): with `product_id` in the truth,
  `top1` / `top3` = the right product first / among the first three candidates for the _read_
  description (`truthTop1/3` = the same for the truth description: the ceiling). Without `product_id`:
  `agreeTop1` = the read description gives the same first candidate as the truth description,
  `agreeIn3` = the truth's first candidate is among the read description's first three. The candidate
  list is `matchInvoiceLine`'s: catalogue candidates first, then NDA, then non-drug suggestions.
- **failures**: counts of error kinds only: `line.missed`, `line.extra`, `qty:digit_dropped`,
  `batch:one_character`, `expiry:read_as_empty`, `header.date:not_found`, ... Safe to share.

## 4. The improvements and their flags

Each is switchable so the private set can be A/B-tested without a code change
(`--variants`, or in the app `localStorage['dawa.reader.flags']`, e.g. `all`, `none`, `+blue-ink`).

| Flag            | What it does                                                                                                                                                                                                                                                                                                                                                                                                           | App default |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `blue-ink`      | 2a. Before OCR, repaints blue/violet ballpoint to paper colour. Paper colour is estimated per block; a pixel is ink when blue is not absorbed while red/green are (`b' - min(r', g')` against that paper), so black print on a bluish photo is untouched. Where ink lies over print, the print under it is kept dark (unmixed from the stroke's brightness). Black ink cannot be told from print by colour and stays. | off         |
| `deskew`        | 2b. Finds the sheet (biggest bright blob, Otsu), takes its four corners, warps it upright with a homography; falls back to text-line skew (projection profile) when the page is cut off by the frame or the outline is not a sane quadrilateral; returns the image **unchanged** when neither is trustworthy (`reason` in the report). Cannot fix a page rotated 90 degrees.                                           | off         |
| `reference`     | 2c. `matchInvoiceLine` also returns NDA / non-drug **suggestions** for a line the catalogue could not settle, via `rankCandidates`. Order: learned alias, GTIN, catalogue fuzzy (these win and hide suggestions when confident, score >= 0.8), then NDA, then the non-drug list (a consumable-looking line gets only the latter). `bestMatch` is never a reference entry; the clerk picks a chip to start a new product, which opens Quick Add prefilled and checked. Nothing is created automatically. In the app only the first 10 unsettled lines of an import are ranked at once (about 8 ms a line); the others get a "Suggest names" link. | on          |
| `layout-memory` | 2d. (1) Columns found on a page with a header are carried to the next pages of the same invoice (continuation pages rarely repeat the header). (2) The clerk can confirm or correct the columns of a photo (panel under the grid) and "remember for this supplier": saved with `supplier.template_saved`, `sourceKind: 'ocr'`, and used for that supplier's next photo when its header cannot be read. In the harness the first invoice of each supplier teaches the layout for the rest. | on          |
| `row-check`     | 2d. Flags a row whose qty x rate differs from its amount (0.5 %) and ambers the three cells.                                                                                                                                                                                                                                                                                                                           | on          |
| `cleanup`       | 2e. Batch cell: drops strike-through runs and tick marks, flags a struck cell (amber, "check it against the pack"); empties a cell that is only pen. (Expiry parsing of `dd-Mon-yy`, `MM/YY`, `MMM-YYYY`, glued and OCR-slipped forms such as `0ct`, is plain parsing and always on.)                                                                                                                                    | on          |
| `data-columns` | 2f. A page with no header row, read on its own (page 2 photographed alone): the columns are worked out from the rows themselves, where qty x rate = amount on at least three rows and the boxes sit in the order line no, name, qty, batch, expiry, rate, amount, tax. The lines are read only between the first and last such row (and rows like them right next to them), so the total, the tax table and the footer are never lines. Only when no header, carried or saved columns apply. The supplier on such a page comes from the footer's "For <company> Ltd" line when no page shows one at the top. | on |
| `printed-rows` | Rebuilds printed photo tables with broken headings, wrapped descriptions, labelled lot details and merged figures. On a bowed grid, it tries column order only when column counts and spacing agree and printed amounts confirm at least 85% of the rows. Regrouped rows stay amber. PDF parsing and manual column overrides keep their original layout logic. | off |
| `lot-recheck` | Reuses the local OCR engine on up to ten ambiguous lot cells per page. A second read costs time only when a batch and expiry heading and candidate codes are present. Changes require agreement across crops or matching adjacent glyphs and stay amber. | off |

For a local comparison, use `--variants "default=default;printed=+printed-rows;pilot=+printed-rows,+lot-recheck"`.
The first two variants share one OCR pass. The pilot has its own cache entry because
the extra pass can change tokens. Page timings include the crop pass. They exclude the
Node table reconstruction. Keep the original photos available for review. Mixed lots
need manual confirmation even if every printed date agrees.

**Orientation (always on, not a flag).** A photo stored sideways (landscape pixels and no EXIF tag;
gallery and WhatsApp images often are) or upside down still gives OCR tokens, but as tall thin boxes of
single characters (90 / 270 degrees) or low-confidence gibberish (180). No header is found, so no
lines come out. `readPhotoPages` therefore checks every photo: a **landscape** photo skips the full
pass and tries 90 then 270 degrees on a 768 px copy. A turn is accepted only if the probe reads like
upright text (8+ tokens, wide boxes, confidence 0.75 or more): PaddleOCR reads upright text turned
sideways well, but in tall boxes, so a score alone must never turn a page; otherwise the page is read as
stored. A portrait photo (or a landscape one no probe accepted) whose full pass does not look upright
(median box aspect below 1, mean confidence below 0.85, or few word-like tokens) tries the candidate
turns on the small copy, scored by mean confidence x share of word-like tokens x box aspect, and is
read again if one clearly wins (1.25x). The page as stored is scored on the same small copy (like with
like), and no turn is OCRed twice for a page. A page that
already reads upright costs nothing but a 768 px decode. The chosen rotation and the number of
probes are in `perImage[].preprocess.rotationDeg` / `orientationProbes`, the time in
`timings.orientationMs`. Measured here (synthetic, wasm): about 2 s extra for a page that needs one
probe, about 5 s when both 90 and 270 are tried; the pilot PC will be slower, so do not expect the
1.5 s target on sideways pages.

Always on since the first private-set run (found there, reproduced on synthetic fixtures):
- **Columns carry across the pages of one invoice** whether or not `layout-memory` is on: a continuation
  page rarely prints a header, so the previous page's column bands are used (fractions of the page width).
- **Sr.No takes only short figures:** a token with a word in it is never assigned to the serial-number
  column, even when its header box is read wide and overlaps the description.
- **Header cells read as one OCR box** ("Description of Goods Quantity") are split at the second keyword.
- **Row slope, always on, no image work.** With a header found, the slope comes from the header keywords
  (Description, Quantity, Batch, Rate, Amount ...: one row, 4 to 8 points across the page, topmost short
  token per keyword, median over pairs). Without one, from NEIGHBOURING tokens of a row only (a little to
  the right, less than 0.9 text heights apart in y). Sharpness over all tokens is used only to confirm:
  it is ambiguous when the drift across the table is about one row pitch (a slope that shifts the far-left
  descriptions by exactly one row sharpens the rows equally well, and every row then loses its
  description). Applied above ~0.2 degrees, only for row grouping.
- **Thresholds follow the text height**, not pixels (row tolerance, label offsets), so the same page at
  2200 or 3000 px groups alike.
- **A box over two cells** ("ITEM NAME 5 Pkt") is split at the column boundary when the right-hand part
  reads as a figure and at least 30 % of the box lies in that column.
- **Upright without confidence:** two invoice words read (Description, Quantity, Batch ...) mark a page
  upright whatever the mean confidence of a dot-matrix photo is, so such pages pay no orientation probe;
  the orientation score also uses the share of consistently cased tokens (upside-down text reads as
  `AeW`-style gibberish) and the invoice-word count.
- **The OCR reads at most 2200 px on the long side** (`--ocr-max-side` in the harness, or
  `ocr-max-side=3000` in the app's `localStorage['dawa.reader.flags']`, e.g. `all,ocr-max-side=3000`, to try
  another value without a release; 800 to 6000 px). Measured
  here on one photo scaled to different sizes (wasm, one thread): 4000 px 9.8 s, 3000 px 6.6 s, 2200 px
  4.8 s, 1600 px 4.2 s, 1200 px 3.2 s, with the same number of text boxes found. A photo no larger than
  the cap goes to the OCR untouched; a larger one is scaled once (one decode per page; the 768 px probe
  copy is made from it).

Always on (bug fixes the two supplier layouts needed, not flags): `Sr.No`, `Tax` and `per` columns
are recognised and ignored; column bands come from the gaps between headers and a token goes to the
column it overlaps most (right-aligned numbers, long descriptions); rows are clustered on box
centres; `5 Pkt` / `10+2` quantities; `Invoice No.` / `Dated` labels with the value on the next line;
`TAX INVOICE` is no longer read as an invoice number.

The two preprocessing flags are **off by default in the app** until the private-set A/B shows they
help real photos (they change the picture the OCR sees). Run `--ab` on the private set and flip the
defaults in `packages/ingest/src/photo-reader.ts` (`DEFAULT_READER_FLAGS`) accordingly.

## 5. The synthetic set and the regression gate

`fixtures/synthetic-invoices/` is checked in: 16 invoices (8 of layout A, 8 of layout B), 19 photos, one of them stored 1.7 times larger (2550 x 3400 px, so the 2200 px cap and its real-codec downscale run in the gate), four of them stored sideways (90, 270 degrees) or upside down (180) and one an upright page on a landscape canvas (a phone held sideways; it must NOT be turned), with
`truth/*.json` in the format above and `catalogue.csv`. Everything is invented (suppliers, trade
names, batch numbers); each page says `SYNTHETIC TEST DATA`. Layout A imitates the dot-matrix
"Tax Invoice" (`Sr.No | Description of Goods | Quantity | Batch | Expiry (dd-Mon-yy) | Rate | Amount | Tax`,
three of the four photos skewed on a dark folder, blue/violet/black ticks and strike-throughs through
the batch column, one invoice whose second page has no header). Layout B imitates the Tally-style
invoice (`SI No | Description of Goods | Quantity | Rate | per | Amount`, no batch or expiry).

Regenerate with `pnpm fixtures:synthetic-invoices` (headless Chromium; the spec is
`packages/ingest/src/synthetic/spec.ts`, seeded). Only do so when the spec changes: fonts differ
between machines, so the pixels will too.

CI runs the gate (`reader-eval.mjs --variants "default=default;all=all" --assert "all/...,default/..."`) in the e2e job, with one floor for every improvement on and one for the app's default flags and uploads the report.

Measured on the synthetic set (this container, headless Chromium, wasm, one CPU thread; the numbers
are about the synthetic renderer, **not** a forecast for real photos):

| Variant (flags) | Line recall | Precision | Qty | Rate | Amount | Batch | Expiry | Grand total | ms/page (median) |
| --------------- | ----------: | --------: | --: | ---: | -----: | ----: | -----: | ----------: | ---------------: |
| default (what the app ships) | 99.6 | 100.0 | 99.6 | 97.5 | 98.8 | 91.9 | 97.0 | 100.0 | 4411 |
| all | 100.0 | 100.0 | 100.0 | 100.0 | 100.0 | 95.6 | 99.3 | 100.0 | 5105 |

The single-flag rows of the earlier 8-invoice run (baseline 52.9 % recall, `deskew` alone 93.5 %,
`layout-memory` alone 58.0 %, the others unchanged) are not repeated: the set grew with the rotated
photos, and `default` is what the app runs. Percent of the 241 truth lines (end-to-end, a missed line counts as wrong). `reference`, `row-check`
and `cleanup` show no change alone: matching and flags do not alter these cells, and the synthetic
set has no misread row to flag. Their unit tests cover them.

To see where the seconds per page go, the harness page has a timing aid
(`window.__dawaReader.timeSizes(imageUrl, [4000, 3000, 2200, 1600])`: it re-scales one photo to each
longest side and returns encode time, OCR time and number of boxes found); it is driven from a small
Playwright script against `startReaderBrowser` in `scripts/lib/reader-browser.mjs` (not part of
`reader:eval`). Run it on a private photo, never share the photo or the boxes.

## 6. Private-set workflow (for the machine that holds the real invoices)

1. Put the photos and truth JSON on that machine. Optional: a catalogue CSV of the pharmacy's products.
2. `pnpm reader:eval --truth <dir> --images-root <dir> --catalogue <csv> --ab --out ab.json`
3. Read `ab.json` (aggregate-only): `comparison[]` says which flag helps by how many points;
   `bySupplier` shows whether it helps both layouts; `metrics.failures` says what still goes wrong.
4. Share `ab.json` and a few sentences describing failures in your own words. Do not share images,
   truth files, `--no-aggregate-only` reports or `--dump-pages` files.
5. Flip `DEFAULT_READER_FLAGS` only on the numbers, or set `localStorage['dawa.reader.flags']` on the
   pilot PC to try a combination there first.

## 7. Limits

- The OCR models are unchanged (`scripts/ocr-model-pins.mjs`). No training or fine-tuning here.
- Orientation is detected from OCR output only; a page with almost no text (a photo of a pack, a blank sheet) is left as stored.
- A multi-page invoice is read as pages of one invoice; the GRN archive keeps the **first** photo as
  the original document (carry-over: archive every page).
- A saved layout that fits a page badly (fewer than 60 % of the rows with qty, rate and amount agree; with fewer than three such rows, none agrees) yields no lines and the app says so ("the saved photo layout did not fit this page").
- Layout memory stores columns as bands of the page width; a supplier whose layout changes needs the
  columns confirmed again.
- An expiry that was readable only after repairing an OCR slip is shown amber. Row check flags, it never corrects: the clerk confirms every cell.

## Field accuracy (P2a-3)

With the `cleanup` flag the reader also:

- reads amount cells through OCR slips: the last separator followed by one or two digits is the decimal point, any other separator (`,` `.` `'`) is a thousands separator, and `O`/`I`/`S`/`B` inside an otherwise numeric cell are digits (`92.000.00`, `92'000.00` and `92,000.00` all read 92000);
- takes the quantity from an `N Pkt` box as the number before the unit, and never from pack text such as `10x10`;
- repairs ONE misread field of a row from the other two (qty × rate = amount) only when exactly one field has a whole-number replacement within one digit of what was read; the repaired cell is amber;
- repairs a letter inside a run of digits in a batch (`99O99` → `99099`, amber), never the ends of the token;
- reads `DD-Mon-YY` and the month slips `0ct`, `Mav`, `Jui`; a day past the month's end clamps to the month's last day.

Speed: a photo taken the same way up as the previous photo in the same read tries that turn first on the small probe copy, so a rotated invoice pays one small probe on its later pages instead of a wasted full pass. Upright pages never probe.

Carried columns (a continuation page without a header) keep the pixel positions measured on the page that had the header, unless that page's size differs by more than 15%: a continuation page's width can be the reach of its totals or amount-in-words text, and scaling by it would move the rate and amount columns.

## Pairing of predicted and truth lines

Lines are paired by an order-preserving alignment on description plus figures (`pairing: order+content`). Rows left unpaired between two pairs, with the same number unpaired on each side, are then paired by ORDER ONLY. These count in the field scores (`fieldsOnTruth` and `fieldsOnMatched`) but not in `matched`, recall or precision, and their number is reported as `lines.orderPaired`. A row read with a noisy description and misread figures is therefore scored against the row it sits in, instead of dropping out of the field scores.

Order-paired rows feed the per-field counters (`fieldsOnTruth`, `fieldsOnMatched`, the failure kinds) but never `matched`, recall, precision or `exactLine`. Such a row also appears in `line.missed` and `line.extra`, so its field failures are a second view of the same row. `fieldsOnMatched` is therefore "given the row is in the right place", not "given the line was found". Field rates from reports with a different `pairing` tag are not comparable.

## Debugging counts (`diag`)

Every report carries `diag`, numbers only (no text, names or values):

- `diag.<source>.<name>`: per page, by how its columns were found (`header`, `carry`, `template`, `none`; the first page of an invoice is `<source>.first`): `pages`, `rows` (rows that reached the figure parse), `droppedNoFigures`, `droppedNoName`, `withRate`, `agreeing` (qty × rate = amount as read), `fitRejected` (the layout-fit check emptied the page) and `emptyPages`.
- `diag.positional.*`, for invoices where the predicted and truth line counts are equal: `rows`, `sameQtyAmount` (row i read with the same qty and amount as truth row i) and `alignedSameIndex` (rows the alignment paired at the same index). The two should be close; a large gap means the pairing, not the reading, is losing rows.

A qty box that runs into the batch ("20 PktA9AAA999", "3 Pkt 999999") is split into qty and batch with the `cleanup` flag; a leading "Pkt" is stripped from a batch.

## Pairing tie-breakers and column snapping (P2a-4)

- The alignment now lets a weak pair (similarity 0.25 to 0.4) hold its place, so neighbours cannot slide onto a row read with a noisy name and misread figures. Such a pair is not "found" (recall is unchanged); equal-count gaps are then paired by order for the field scores. Between rows that look alike (the same product in several batches) a matching batch, a matching expiry month, and being at the same place in the list break the tie; with equal counts, a row whose qty and amount agree at its own index keeps that index.
- New counts in `diag`: `pairing.offset0/offset1/offset2plus` (content pairs by distance from the same index), `pairing.truthRowsWithRepeatedFigures`, and `positional.pairedSameIndex` (content or order pair at the same index).
- Carried or saved columns are fitted to the page's own data (`cleanup` flag): the expiry-shaped and money-shaped boxes show where the expiry, rate and amount columns really are, and the boundaries between them move to the gaps between those clusters. Only when there are three expiry boxes and two money clusters, the data lies within 8 text heights of the old columns, expiry, rate and amount are side by side, and the carried columns do not already split the clusters cleanly.

## Where the junk rows come from (`diag.unmatchedPred.*`)

Predicted lines that pair with no truth line (not even by order) are counted by kind, first matching kind wins: `footerOrHeaderText` (the name has total, VAT, bank, invoice, terms, ... words), `noName` (fewer than 3 letters), `duplicateOfMatched` (same qty and amount and nearly the same name as a matched line), `noQty`, `noPriceNoAmount`, and the rest, which look like lines: `plausible{NearTruthName|NoTruthName}{Agreeing|Disagreeing}` (a truth row has a similar name or none does; qty × rate = amount as read, or not). These feed precision: the biggest kind is the one to cut first.

`diag.<source>.snap.<status>` counts what the column snapping did per page: `applied`, `clean` (columns already fit), `clusters_0`, `clusters_1`, `clusters_3`, `clusters_4plus` (money clusters other than two: snapping skipped), `not_adjacent`, `few_boxes`, `far`, `no_pair`, `unordered`, `refused`. To tell whether a change comes from the `cleanup` flag, run a variant without it: `--variants "default=default;nocleanup=-cleanup"`.

`pairing.offset1` is high when rows are inserted or missed: with a few times as many predicted lines as truth lines, every inserted junk row moves the index of the rows after it. It is the index within the whole invoice, not within a page.

## Truth coverage (`line_items_status`)

A truth file may say how much of the invoice it covers in `line_items_status`: text starting "not transcribed" (no lines, or the batch and expiry columns are known but the lines were not written down) or "partly transcribed" (only some pages). An invoice with an empty `line_items` list counts as not transcribed. A line the reader finds where the truth has none cannot be called wrong, so:

- **Not transcribed:** left out of precision and of `diag.unmatchedPred.*`. Counted in `diag.excluded.untranscribed.invoices` and `.linesRead`. Header fields, timing and the sum-versus-total check still count.
- **Partly transcribed, with `page` on the truth lines and on the images:** precision counts only the predicted lines on pages that have truth rows (`diag.excluded.partly.invoices`, `.pagesLeftOut`, `.linesRead` count the rest).
- **Partly transcribed, without that page information:** recall is scored, precision is not (`diag.excluded.partlyNoPageInfo.invoices`, `.linesRead`).

`lines.predicted` is the number of lines the reader produced, whatever the truth covers. `lines.matched`, recall and the field metrics are computed against the truth rows (for a partly transcribed invoice with page information, against the predicted lines on pages with truth rows). Precision is `precisionMatched / precisionPredicted` over the covered lines only. Page information means `page` on the truth lines; an image without a `page` is taken to be page k+1 by its position, and the per-page line counts of the run must add up to the lines read, or the invoice is treated as having no page information.

## Why a field is wrong (`diag.cause.<field>.<cause>`)

For every wrong field on a paired line the report counts a cause, first match wins, from how the wrong value relates to the truth (no values are reported):

- **qty:** `read_as_zero_or_missing`, `took_free_qty` (the free quantity, or qty plus free), `took_pack_size` (a number in the truth's pack text), `took_rate`, `took_amount`, `from_neighbour_row` (the qty of a row up to two above or below), then the digit-error shape (`one_digit_substituted`, `several_digits_wrong`, `digit_dropped`, `digit_added`, `factor_of_ten`, `other`).
- **unitPrice / amount:** `read_as_zero_or_missing`, `took_amount` / `took_rate` / `took_qty` (another field of the same row), `from_neighbour_row`, then the digit-error shape.
- **batch:** `read_as_empty`, `from_neighbour_row`, `unit_prefix` (a leading PKT the truth has not), `truncated`, `extra_characters`, then `one_character`, `two_characters`, `different`.
- **expiry:** `read_as_empty`, `from_neighbour_row`, `month_wrong_year_ok`, `year_off_by_one`, `year_wrong_month_ok`, `month_and_year_wrong`.

`from_neighbour_row` tells whether dense rows take values from the row above or below. A neighbour value that equals the right value is not counted as a neighbour read.

## Is it row assembly or scorer pairing? (`diag.shift.*`, `diag.rows.*`, `diag.slope.*`)

`from_neighbour_row` can come from two places, and these counts separate them.

- `diag.shift.<kind>.<figuresFromAbove|figuresFromBelow>.<top|middle|bottom>`: for a paired line whose figures (two of qty, rate, amount) do not match its own truth row but match the row one or two above or below. `assembly`: the reader's name matches this truth row and its figures match the neighbour (the name was attached to another row's figures). `pairing`: name and figures both match the neighbour (the scorer paired the line with the wrong truth row). `unclear`: neither name is close. `top`, `middle` and `bottom` are thirds of the invoice by truth row index: an offset that grows down the page points at skew.
- `diag.rows.*`, from the reader (all pages): `descOnly` (a name and no figures at all), `figuresOnly` (figures and no name), `nameAndFigures`, `qtyCellEmpty` and `qtyCellNoDigits` (a rate or amount is there, the qty cell is empty or has no digits). Lots of `descOnly` next to `figuresOnly` means the descriptions and the figures were read as separate rows.
- `diag.slope.<none|<0.5|0.5-1|1-2|2+>`: pages by the row slope (degrees) they were straightened by.

## Rows put together in reading order, and qty at the end of a name (P2a-9)

Both apply with the `cleanup` flag.

- **Names and figures drifting apart.** A bowed or curled page can shift the figures against the names more and more down the page, which one global slope cannot undo. When the left side of the table (serial, name, pack) and the right side (everything else) each give the same number of lines, line i of the one belongs with line i of the other. This is used only when: the offset between the two sides changes smoothly from line to line (at most 0.35 of a line step to step, 2.5 lines in all: cumulative drift, not an accident of counting); the FIRST line is already in line (within 0.4 of a line; drift builds up from the top, and a heading above the table would otherwise shift a correct read by one line); the clustering by height disagrees with the order. The table ends at the first TOTAL, SUB TOTAL, VAT, TAX or DISCOUNT row, and pairing starts below the header row. With a different number of lines on the two sides nothing is changed. `diag.rows.pairedByOrderPages` counts the pages where this happened.
- **Qty at the end of a name.** When the qty cell is empty and a rate or amount is there, a name that ends in `<number> <unit word>` ("... 5 Pkt") gives the quantity back (shown amber), only when that number times the rate equals the amount (a pack size such as "6 Tabs" or "100 NOS" does not). A bare number is never taken ("250 TABS" is a strength). `diag.rows.qtyFromName` counts them; `diag.rows.qtyEmptyNameEndsInNumber` and `diag.rows.qtyEmptyBatchStartsWithNumber` count empty qty cells where the name ends in a bare number or the batch cell starts with one, which is what is left after the rule.

## Qty at the front of the batch cell, and why order pairing was refused (P2a-10)

- **Qty in the batch cell.** With the `cleanup` flag, when the qty cell is empty and the batch cell starts with an integer followed by a batch-shaped token with no unit word between ("20 A9AAA999"), the integer is taken as the quantity only when integer × rate = amount (within 0.5%). It is shown amber. Never without that check. `diag.rows.qtyFromBatchCell` counts them; `diag.rows.qtyEmptyBatchStartsWithNumber` counts the empty qty cells whose batch cell starts with a number, whether or not the rule applied.
- **`diag.rows.orderRefused.<reason>`** (pages where pairing by order was tried and refused): `tooFew` (fewer than 4 lines), `noSides`, `countsDiffer_moreNames<1|2|3plus>` / `countsDiffer_moreFigures<1|2|3plus>` (the two sides give a different number of lines, and which side has more), `noPitch`, `tooFar`, `firstPairOff`, `notSmooth`, `agrees` (height clustering already agrees with the order).

## Fragment lines, summary-row headings, batch extras (P2a-11)

- **Fragment lines before the line counts are compared (pairing by order).** When the two sides of the table give a different number of lines, the side with more lines first merges neighbouring lines that are within 0.6 of a line of each other and do not both hold a value in the same column (a figure that sits a little lower than the rest of its row, a serial number on its own line), closest pair first, until the counts agree or no merge is allowed. Any remaining difference still refuses pairing; the arithmetic of the figures says nothing about which name goes with which line, so no difference is tolerated. `diag.rows.fragmentsMerged` counts the lines merged, paired or not.
- **A total or summary-looking line within the first three rows of the table** (a page heading such as "TAX INVOICE") is no longer taken as the end of the table: the table starts after it. `orderRefused` reasons `tooFewRows` (fewer than 4 rows in the table) and `tooFewLines` (fewer than 4 lines on a side) replace `tooFew`.
- **Qty in the batch cell, what is left.** `diag.rows.qtyBatchCellRefused.<noSplit|noRateAmount|noArithmetic|notBatchShaped>` split the empty-qty rows whose batch cell starts with a number and where the rule did not apply; with `qtyFromBatchCell` they add up to `qtyEmptyBatchStartsWithNumber`.
- **Batch with extra characters** is split into `diag.cause.batch.extra_leadingDigits`, `extra_leadingUnitWord`, `extra_leadingOther`, `extra_trailingDate`, `extra_trailingOther` and `extra_middle`.

## Drift alignment replaces pairing by order (P2a-12)

With the `cleanup` flag the name lines (serial, name, pack) and the figure lines (everything else) of the table are aligned as two sequences in order, like a sequence alignment with gaps, instead of being paired only when their counts agree. A pair (name line i, figure line j) has an offset dy = y(j) - y(i). Drift makes that offset change slowly from pair to pair, so a pair costs how much its offset differs from the previous pair's (the first pair: from zero, weighted three times, because the header slope has lined the top up and a first pair a line off is far more likely a heading than the start of a drift); a line left unmatched costs 0.6 of a line (a run of up to 11 unmatched lines of one side can be crossed between two pairs: a long wrapped name, a block of notes; when the alignment would pair fewer name-and-figure rows than the height clustering already had, it is refused: `fewerPairs`); a pair is never more than 2.5 lines apart. Drift is gradual, so the offset never jumps by more than 0.6 of a line from one pair to the next and the first pair is at most 0.75 of a line off: a jump of about a line is a shift by one (a name-only line against a figures-only line), not drift, and would give every row below it its neighbour's figures. Unequal counts are handled: unmatched lines stay rows of their own (a figures-only row, as with height clustering). Fragment lines are still merged first when the counts differ (see P2a-11).

The alignment is used only where it changes at least two rows of the height clustering, and never moves a token by more than two lines; the rows it changed are shown amber (all their fields at most 0.6). Counts: `diag.rows.dpAligned` (pages), `diag.rows.dpMoved` (rows changed), `diag.rows.orderRefused.<reason>` with reasons `tooFewRows`, `tooFewLines`, `noSides`, `noPitch`, `noMatches`, `agrees` (fewer than two rows would change) and `movedTooFar`. `pairedByOrder` and the equal-count reasons of P2a-10 and P2a-11 are gone.

## Qty at the front of the batch cell, second pass; leading extras of a batch

- With the arithmetic (number × rate = amount) satisfied, a quantity above 1 now also takes a plain token after it (not a date, not a unit word: a quantity of 1 matches by accident too easily); what is not a batch is dropped from the batch cell by the usual cleaning. A date-like token is never accepted. `diag.rows.qtyBatchCellRest.<singleLetter|digits1to4|lettersOnly|dateLike|other>` gives the shape of the rest of the cell where the rule was still refused.
- `diag.cause.batch.extra_leadingOther` is split by the shape of the leading extra: `_singleLetter`, `_oneTwoChars`, `_word`, `_mixed`. No class is cut yet.

## Header detection on unseen layouts (P2a-13)

- **Why a header was missed or incomplete** (`diag.header.*`, one count per page, any layout source): `status.<used|fewKeys|none>` (`used`: 4 or more distinct columns named; `fewKeys`: exactly 3, the minimum; `none`: no header read), `none.bestKeys<0|1|2>` (for `none`: the most distinct column words any single line named, 2 meaning "one short"), `twoLineCandidate` (see below) and `missing.<description|invoicedQty|unitCostUgx|lineTotalUgx|batchNo|expiryDate>` (which of those columns a found header did not name; a missing rate column here is what makes `cause.unitPrice.read_as_zero_or_missing` high).
- **A header split over two lines** is only REPORTED (`diag.header.twoLineCandidate`): no single line names three columns, but two neighbouring lines (within 2.4 text heights) together name the name column or both a quantity and an amount. It is not used as the header: a footer ("Received the above goods ... VAT" next to "Total Qty ... Total Amount") can look the same and, as the first layout on an invoice, would hide the real header of the next page; and the header slope estimate takes the topmost token per column word, so a two-line header looks like a tilted line to it. Using such a header needs both problems solved first (see the count to decide whether it is worth it).
- **More column words, one flag per group, OFF by default:** `hdr-name` (goods, details, article: name column), `hdr-expiry` (expiration, exp. dt), `hdr-qty` (quan), `hdr-rate` (PTR, P.T.R.). `all` turns them on. For an ablation: `--variants "base=default;name=+hdr-name;expiry=+hdr-expiry;qty=+hdr-qty;rate=+hdr-rate"`. `diag.header.extraWord.<name|expiry|qty|rate>` counts the pages where that group named a column of the header that was found. "MRP" stays a rate word as before; if a layout has both MRP and a rate column the left-most wins, so check `missing.*` and the field counts for such layouts.

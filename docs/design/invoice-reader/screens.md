# Invoice Reader — Screen Sketches (Phase 0)

Plain, phone-friendly screens for `apps/invoice-reader` (see [ADR-036](../../adr/036-invoice-reader-for-other-systems.md)).
Wording stays plain and short throughout: **"invoice"**, **"read"**, **"check"**, **"save file"**, **"strip"** (never "GRN", "OCR", or "blister").

---

## Screen 1 — Start (and First-Run Setup)

```text
+----------------------------------------------------------------------+
|  DawaTill Invoice Reader              [Settings]  [Licence: Active]  |
+----------------------------------------------------------------------+
|                                                                      |
|  First-run checklist (shown until done; safe steps can be skipped):  |
|  [x] 1. Licence activated                                            |
|  [ ] 2. Upload your product list (CSV/Excel)   [Upload]  [Skip]      |
|         Matches invoice lines to your own product codes.             |
|  [ ] 3. Pick or set up your export format      [Set up]  [Skip]      |
|         Shapes the file for your pharmacy system's import screen.    |
|                                                                      |
|  +------------------------------+  +------------------------------+  |
|  |                              |  |                              |  |
|  |      [ Read an invoice ]     |  |     [ Use my phone (QR) ]    |  |
|  |   Take or choose photos      |  |   Take photos on your phone  |  |
|  |                              |  |          (Phase 3)           |  |
|  +------------------------------+  +------------------------------+  |
|                                                                      |
|  Recent saved files (this computer only)                             |
|  ------------------------------------------------------------------  |
|  Sample Supplier Ltd     | INV-2026-0418 | 12 lines | Today 10:14    |
|  Example Distributor Co. | INV-2026-0399 | 28 lines | Yesterday      |
+----------------------------------------------------------------------+
```

---

## Screen 2 — Photos

```text
+----------------------------------------------------------------------+
|  < Back    Invoice photos (2 pages)                                  |
+----------------------------------------------------------------------+
|                                                                      |
|   +-----------------+   +-----------------+   +-----------------+    |
|   |   [ Page 1 ]    |   |   [ Page 2 ]    |   |   + Add page    |    |
|   |                 |   |                 |   |  Take or choose |    |
|   |   thumbnail     |   |   thumbnail     |   |     a photo     |    |
|   |                 |   |                 |   |                 |    |
|   |  [<] [>] [X]    |   |  [<] [>] [X]    |   |                 |    |
|   +-----------------+   +-----------------+   +-----------------+    |
|                                                                      |
|  Reading mode: Cloud reading (online) · Falls back to this computer  |
|                                                                      |
|                                          [ Read invoice (2 pages) ]  |
+----------------------------------------------------------------------+
```

---

## Screen 3 — Check (Review every line)

```text
+----------------------------------------------------------------------+
|  < Photos    Check invoice                 [ 2 lines left to check ] |
+----------------------------------------------------------------------+
|  Supplier: [ Sample Supplier Ltd     ]  Invoice #: [ INV-2026-0418 ] |
|  Date:     [ 2026-12-17              ]  Total UGX: [ 609,000       ] |
|  Note: Lines add up to UGX 609,000 (matches invoice total).          |
+----------------------------------------------------------------------+
|  [!] 2 amber cells to check first   [ Jump to next amber cell ]      |
+----------------------------------------------------------------------+
| OK | As read / Your product     | Pack  | Qty | Free| Batch   | Exp  | Cost   | Total   |
|----+----------------------------+-------+-----+-----+---------+------+--------+---------|
| [x]| AMOXICILLIN 500MG CAPS     | 10x10 |  10 |   0 | AMX2604 |08/28 | 18,500 | 185,000 |
|    | -> AMX500 · Amoxicillin 500mg cap (matched)                     |        |         |
|----+----------------------------+-------+-----+-----+---------+------+--------+---------|
| [ ]| PARACETAMOL 500MG TABS     | 10x10 |  20 |   2 |*PCM9912*|11/28 |  4,500 |  90,000 |
|    | -> [ Search your products: pcm... v ]  (unmatched)              |        |         |
|----+----------------------------+-------+-----+-----+---------+------+--------+---------|
|  *amber cell* = uncertain or qty x cost != total; tap/edit to check  |
+----------------------------------------------------------------------+
|  Keyboard: Tab / Enter / Arrows               [ Continue to Save > ] |
|  (Disabled until every amber cell is checked and every line ticked)  |
+----------------------------------------------------------------------+
```

---

## Screen 4 — Save (Export for your pharmacy system)

```text
+----------------------------------------------------------------------+
|  < Check    Save file                                                |
+----------------------------------------------------------------------+
|  Export format: [ DawaTill standard (CSV) v ]   [ Edit / New format ]|
|  File name:     sample-supplier-ltd-INV-2026-0418-2026-12-17.csv     |
|                                                                      |
|  (If already exported on this computer:)                             |
|  [!] You exported this invoice on 2026-12-17. Export again?          |
|                                                                      |
|  [ Save file for DawaTill standard ]                                 |
|  [ Save to folder (Phase 3) ]   [ Copy rows (Phase 3) ]              |
|                                                                      |
|  After saving:                                                       |
|  "Now import sample-supplier-ltd-INV-2026-0418-2026-12-17.csv        |
|   in your system."                                                   |
|  (Plus optional short note from the export profile.)                 |
+----------------------------------------------------------------------+
```

---

## Custom Export Format Mapper (inside Settings / Save)

```text
+----------------------------------------------------------------------+
|  Custom export format                                                |
+----------------------------------------------------------------------+
|  Name: [ My System Purchases ]   System: [ (optional)              ] |
|  Start from a sample file from your system: [ Choose sample CSV/XLSX]|
|                                                                      |
|  File type: (o) CSV   ( ) Excel (.xlsx)                              |
|  Delimiter: [ Comma , v ]  Encoding: [ UTF-8 v ]  Line end: [CRLF v] |
|  Date format: [ DD/MM/YYYY v ]  Month-only expiry: [ Last day v ]    |
|  Unmatched lines: [ Block export v ]                                 |
|                                                                      |
|  Columns (drag / up / down):                                         |
|   1. Header: [ ItemCode    ]  Source: [ Product code          v ]    |
|   2. Header: [ Quantity    ]  Source: [ Qty                   v ]    |
|   3. Header: [ BatchNo     ]  Source: [ Batch number          v ]    |
|   4. Header: [ ExpiryDate  ]  Source: [ Expiry date           v ]    |
|   5. Header: [ UnitCost    ]  Source: [ Unit cost             v ]    |
|   [ + Add column ]                                                   |
|                                                                      |
|  Exact preview (first 3 lines):                                      |
|  ItemCode,Quantity,BatchNo,ExpiryDate,UnitCost                       |
|  AMX500,10,AMX2604,31/08/2028,18500                                  |
|  PCM500,20,PCM9912,30/11/2028,4500                                   |
|                                                                      |
|                                        [ Cancel ]   [ Save format ]  |
+----------------------------------------------------------------------+
```

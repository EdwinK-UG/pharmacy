# ADR-019: Counting with staff phones (file-based, no sync, no licence on the phone)

- **Status:** Accepted
- **Date:** 2026-12-03
- **Milestone:** P1d
- **References:** ADR-017 (opening stock count), ADR-013 (ledger and migrations), ADR-010 (licensing), `docs/REVIEW_GUIDE.md` §2

## Context

The pilot pharmacy has no barcode scanners but its staff have Android phones with Chrome. Devices do
not sync yet (LAN sync is Phase 2). The owner wants several people to count different shelves at once,
with the phones scanning barcodes with their cameras, and the results to end up as the same opening
stock the PC count produces.

## Decision

1. **Two plain JSON files with a version and a content hash**, not a sync protocol.
   - The **count pack** (computer to phone): `{ format, version, packId, createdAt, products[] }`
     where a product is `{ id, name, strength, form, kind, barcodes[], units[{ level, name, baseQty }] }`.
     No prices, no stock quantities, no batches, no sales, no customers, no users.
   - The **count file** (phone to computer): `{ format, version, fileId, packId, counter, section,
     startedAt, exportedAt, lines[] }` and a line is `{ lineId, countedAt, barcode, productId | newItem,
     unitLevel, unitQty, expiry, batchNo, costPerUnitUgx }`.
   - `contentHash` is SHA-256 of the file's canonical JSON (keys sorted) without the hash itself.
     It detects a file that was cut short, edited or damaged, and it is the file's identity. **It is
     not a signature**: anyone can compute it, so the computer never trusts a file: the owner reviews
     and accepts every line.
   - Both are validated strictly (zod) on both sides; a higher `version` than the app knows is
     refused with a plain "update DawaTill" message. Code: `packages/core/src/count-transfer.ts`.
2. **The phone mode is a separate, tiny app selected by the address** (`/?count=phone`), decided in
   `main.tsx` before the licence gate, the ledger or the till exist. It opens no database and no
   licence, so there is no code path to a sale, a receipt or a price. A test
   (`phone-count/isolation.test.ts`) walks every module the phone app can reach and fails if one is
   outside a short allowed list or reaches the ledger, licence, sign-in, till, printing, receiving,
   reports or backup. Nothing is fetched beyond loading the PWA itself; the camera reader and the NDA
   dictionary are local files, warmed into the service-worker cache while the phone is online.
3. **State lives on the phone** in IndexedDB, written after every change, with a storage-persistence
   request. A reload, a closed tab or a flat battery loses nothing.
4. **Import creates ordinary `opening_stock.counted` ops.** The payload gains two optional fields,
   `counterName` and `importFileHash` (audit: "counted by Grace on a phone at <time>"); the op
   envelope and the hash chain are untouched, and projections need no new column or migration.
   `countedAt` is the phone's time (never later than the import time: a phone clock that runs ahead
   cannot swallow sales that are still owed), so sales made between `countedAt` and the import are
   reconciled by the existing unallocated-movement rules.
5. **Importing twice is refused, and importing is safe to repeat.** Ids come from the phone's line id
   (`oc-ph-<lineId>`, `batch-ph-…`, `mov-ocph-…`) and the section id from the file hash
   (`sec-ph-<hash32>`). A file is "imported" when its section is **finished**, which happens only after
   every ticked line is in. A power cut half way leaves an unfinished section; opening the same file
   again resumes (lines already in are skipped) and then closes it. A later export of the same phone
   count is a different file, but its old lines are recognised by line id and skipped.
6. **The review is the computer's safety net:** matched product (by product id, else barcode), new
   items to create (Quick Add, prefilled with the typed name, barcode and, if the counter picked one, the
   NDA entry, and the owner sets the price), duplicates against lines already counted here or from
   another phone, expired packs, a phone clock that was ahead, units the product lacks, products since
   switched off. Exact duplicates, repeats within a file and unresolved items start unticked.

## Consequences

- No new infrastructure and no network calls beyond loading the app; sharing is the user's choice
  (share sheet, WhatsApp, Bluetooth, USB, a nearby share).
- An accepted line sits in a finished section like any finished section: correct it with a stock
  adjustment, not by editing the line (ADR-017).
- When LAN sync arrives (Phase 2) the count file stays useful as the offline fallback; the ids
  already make a line the same line wherever it arrives from.

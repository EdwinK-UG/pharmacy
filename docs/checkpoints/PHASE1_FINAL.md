# Phase 1 final checkpoint (REVIEW_PROTOCOL rule 8)

**Pilot build for Titanium Family Medicare Limited.** All fifteen milestones (M00 to M14) are
implemented on the integration branch `dev/phase-1`. This is the document the planning reviewer
uses for the final review of `dev/phase-1` as a whole (from commit `2b9f3d4`, which Claude had
already reviewed), and the document the product owner reads before the pilot.

> Status: written by the M14 implementer (numbers from the performance run on the final M14 code). The M14 PR is **#16**; its review result and merge
> are recorded on that PR. Phase 1 is ready for final review once it is merged.

## 1. Milestone pull requests

| Milestone | PR  | What                                                                                                    |
| --------- | --- | ------------------------------------------------------------------------------------------------------- |
| M00       | #1  | Kick-off plan, ADR template, questions log                                                              |
| M01       | #2  | pnpm + Turborepo monorepo, Tauri 2 shell, CI, Windows installer job                                     |
| M02       | #3  | Spikes: dual SQLite/Kysely (OPFS + native), 20k search, offline PaddleOCR (ADR-002 to 004)              |
| M03       | #4  | Core ledger: ULID, HLC, hash chain, command bus, projections, money/units/FEFO                          |
| M04       | #6  | Catalogue, INN seeds, importer stubs, quick-add, demo generator                                         |
| M05       | #7  | Retail POS: search, scanner/GS1, shorthand, shifts, Z-report, background printing                       |
| M06       | #8  | Receiving (GRN), invoice ingestion (CSV/XLSX/PDF/photo OCR), data capture kit                           |
| M07       | #9  | Wholesale desk: accounts, price lists, invoices, credit, returns to quarantine                          |
| M08       | #10 | Alerts and notifications (+ M07 carry-overs)                                                            |
| M09       | #11 | Labels and receipts (+ M08 carry-overs)                                                                 |
| M10       | #12 | Users, roles, PIN switching, audit viewer (+ M09 label carry-overs)                                     |
| M11       | #13 | Licensing and branding (+ M10 carry-overs)                                                              |
| M12       | #14 | Encrypted backup and restore, Google Drive                                                              |
| M13       | #15 | Reports, Excel and PDF export                                                                           |
| M14       | #16 | Pilot hardening (this milestone)                                                                        |
| tracking  | #5  | "Phase 1 tracking": the long-lived PR into the default branch, **not to be merged until pilot release** |

## 2. Measured numbers

**Read this before trusting any "4x" figure.** Chromium's CPU throttle (`Emulation.setCPUThrottlingRate`)
slows the page's **main thread only**. This app runs SQLite-WASM and the POS search index in
**dedicated workers, which the throttle does not slow**. So a "4x" figure is a _lower bound_ for a PC
that is really 4x slower, not a stand-in for it. To be honest about that, the performance spec also
computes the **uniform-4x upper bound** (4 x the unthrottled figure, as if the workers were slowed
too). **None of these is a measurement on the real 4 GB PC**; that is the go/no-go in
`docs/pilot/RUNBOOK.md` §11, and the one budget at risk is **cold start** (§2.1).

### 2.1 PLAN §4.1 budgets, in the real POS screen (M14 performance CI, `e2e/performance.spec.ts`)

Reference pharmacy: **20,000 products with stock and 2 years of sales** in the app's own
SQLite-WASM database (OPFS), measured with the main thread throttled 4x in headless Chromium on a development
machine (the CI runner has different hardware; the CI job prints its own numbers in the run summary).

| Budget (PLAN §4.1)                                          | Target                                        | Unthrottled         | Main thread throttled 4x (lower bound)  | Uniform-4x upper bound (4 x unthrottled)                                    |
| ----------------------------------------------------------- | --------------------------------------------- | ------------------- | --------------------------------------- | --------------------------------------------------------------------------- |
| Keystroke to search results rendered                        | < 50 ms p95                                   | p95 4 ms (max 5 ms) | **p95 30 ms** (median 10 ms, max 32 ms) | p95 16 ms: **inside the budget** (asserted in CI)                           |
| Scan to line added                                          | < 100 ms                                      | max 2 ms            | **max 10 ms** (median 5 ms)             | max 8 ms: **inside the budget** (asserted in CI)                            |
| 3-item cash sale, first scan to receipt printing            | < 10 s, at most 12 keystrokes/scans, no mouse | n/a                 | **0.53 s** (3 scans + F9 = 4 events)    | not computed (the time is dominated by test driver round trips)             |
| Cold start to ready-to-sell, including PIN and first search | < 3 s desktop, < 4 s PWA                      | 2.3 s               | 3.7 s                                   | **9.1 s: over the budget; AT RISK** (not proven either way for the real PC) |
| Power cut mid-sale                                          | completed sales never lost; cart restored     | see 2.3             | see 2.3                                 | see 2.3                                                                     |

Seeding the reference pharmacy took 3.6 minutes in the browser.

**Same run on the GitHub CI runner** (ubuntu-24.04, job "PLAN §4.1 budgets", commit `b7fbd37`, 20,000
products): search p95 6 ms unthrottled, 22 ms main thread throttled, 24 ms uniform-4x bound; scan max
2 ms, 9 ms, 8 ms; 3-item sale 0.54 s; cold start 2.4 s unthrottled, 3.7 s throttled, 9.6 s uniform-4x
bound (flagged at risk). The runner and the development machine agree within noise. (Earlier
versions of this job were green without measuring anything, because the packages were not built
and the exit status was hidden by `tee`; the review caught it, and the job now fails if it produces
no numbers.)

Reading the cold-start row honestly: 3.7 s with the main thread throttled is inside the 4 s PWA
budget, but that figure leaves out the slowdown of the work done in workers, which is most of it.
Cold start includes typing the PIN and, above all, building the 20,000-product search index, which
starts only after sign-in (about 1.3 s unthrottled; the throttle moved it only to 2.5 s because most
of it runs in a worker). If the PC really is about 4x slower than the development machine in every
respect, cold start would be about 9 s: **over both the 4 s PWA and the 3 s desktop budget. CI
cannot prove or disprove this; only the real PC can** (RUNBOOK §11 rows 1 to 5 are a go/no-go
before go-live). Two things lower the risk: the pilot's real catalogue is far smaller than 20,000
products, so its index is a fraction of this build; and a cheap fix exists if the pilot PC measures
slow: start the index build before sign-in (hiding it behind PIN entry). It is not done in Phase 1.
Earlier spike (ADR-003): the index alone builds 20,000 products in 159 ms and answers at 6.9 ms p95
in the worker (on a faster machine).

### 2.2 Reports on the 20,000-product, 2-year database (ADR-012 §8, M13)

43,975 sales, 138,313 ops. Two-year groupings take about 1.6 to 2.6 s in browser SQLite-WASM
(0.29 to 0.54 s native); stock valuation by product 0.36 s; day close 12 ms. The long benchmark
(`e2e/reports-perf.spec.ts`) now runs nightly and on demand in `.github/workflows/perf.yml`.

### 2.3 Crash safety (M14)

- `packages/core/src/crash-recovery.test.ts`: a child process sells against a WAL, `synchronous =
FULL` file database and is SIGKILLed at varied moments six times in a row. Every announced sale
  is present and whole, `PRAGMA integrity_check` is ok, the hash chain verifies, projections equal a
  rebuild from the ops, and the till continues on the same chain. Repeated five times with no failure.
- `e2e/crash.spec.ts`: the whole browser is SIGKILLed mid-cart on a persistent profile and started
  again; the committed sale is present, the ledger verifies and the half-built cart is back and can be
  paid. **Finding:** browser `localStorage` (this PC's device key and the backup key set, written once
  at first run) is flushed a few seconds late, so a kill within seconds of first run or key set-up
  forgets them ("Licence needed"; recovery path exists); the ledger device id lives in the same store. Documented in RUNBOOK §11 and ADR-013;
  moving them into the database is Phase 2.
- **What is not proven:** SIGKILL is not a power cut (the OS still flushes its cache). The pull-the-plug
  check on the real pilot PC is RUNBOOK §11 item 10.

### 2.4 Other numbers

- Scrypt PIN verification: about 60 ms in Node; the browser/4 GB figure is RUNBOOK §11 (Speed check).
- Argon2id (64 MiB, 3 passes) for the backup passphrase: about 3 s in Node; browser figure pending.
- Schema upgrade of an existing 20k/2-year ledger (ADR-012): 0.23 s native. Starting a database that
  is already current is now one `PRAGMA` read (ADR-013).
- OCR models: 6.03 MB (two files), served locally; a page of OCR in WASM is in ADR-004.

## 3. Deviations from PLAN.md and ADRs

| ADR | Topic                     | Deviation from PLAN                                                                                                                                                                                               |
| --- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 001 | Tauri CSP, PWA scaffold   | none                                                                                                                                                                                                              |
| 002 | Dual SQLite behind Kysely | none; documents that the PWA's OPFS pool uses a rollback journal (accepted), the desktop uses WAL                                                                                                                 |
| 003 | Search index (20k)        | none                                                                                                                                                                                                              |
| 004 | Offline PaddleOCR ONNX    | none                                                                                                                                                                                                              |
| 005 | Receiving parsers         | libraries recorded (`xlsx`, `pdfjs-dist`)                                                                                                                                                                         |
| 006 | Wholesale ledger design   | settings are ops; returns go to a quarantined batch                                                                                                                                                               |
| 007 | Alerts and notifications  | trimmed scope, see Q28 (days-of-cover, SMS, push, recalls and others not built)                                                                                                                                   |
| 008 | Labels and receipts       | none (raw printing writer left to the pilot printer, see §5)                                                                                                                                                      |
| 009 | Users, roles, credentials | interpretations Q36 to Q38; no PLAN change                                                                                                                                                                        |
| 010 | Licensing and branding    | none                                                                                                                                                                                                              |
| 011 | Backup and restore        | **deviation:** a logical snapshot read through the shared executor instead of `VACUUM INTO` (Q56), because the browser worker and the Tauri bridge give no file copy and a byte copy cannot leave credentials out |
| 012 | Reports and exports       | none; "customer credit ageing" is receivables ageing                                                                                                                                                              |
| 013 | Pilot hardening           | none; `PRAGMA user_version` is the schema version store (not a table), because a backup snapshot dumps every table                                                                                                |

The questions log (`docs/QUESTIONS.md`) records every default. Answered by the product owner:
Q05 (compliance opt-in), Q23 (wholesale returns pay back by default), Q39 (default roles) and Q41
(pharmacist-on-duty scope, default Class A and B). Many others are `defaulted` and flagged
`[VALIDATE]` with the owner or counsel (Q17 class mapping, Q41 citation, the licence agreement text).

## 4. What changed in M14 (for the final review)

- **Schema migrations (ADR-013):** versioned, ordered, one transaction per step (`PRAGMA
user_version`), refuse-newer, optional rebuild step. The M13 `movement_id` ALTER and backfill are
  now atomic, and the backfill is exact (it reads the line/movement pairs out of the
  `sale.completed` op instead of guessing).
- **Q23:** a wholesale return pays back the part the invoice no longer owes (cash from a shift, or
  MoMo/card), unless this return keeps it as account credit; owner setting `wholesale.returnExcess`
  makes credit the default; a walk-in is always paid back.
- **Q41:** `compliance.pharmacistOnDutyScope` (`classes_a_b` default, `classes_a_b_c`). The rule is
  still off by default. **Behaviour change:** before M14 the rule covered Class C by default; it
  now covers Class A, B and controlled by default (the owner's answer).
- Performance CI, crash tests, env-gated Windows signing, OCR model mirror (script and workflow;
  the release itself is a manual step), in-app **Speed check** on the Backups page.
- `docs/pilot/RUNBOOK.md` and a demo script. ADR-012 wording (§7 shifts, §8 reports and the till).

## 5. Known gaps (Phase 1 does not do these)

Not built, by design (HANDOFF §3 "out of scope"); see `docs/PILOT_EXTRAS.md` for the planned
pull-forward of several of them:

- assisted dispensing and guideline packs (no clinical content exists anywhere in the system);
  forecasting; LAN hub and cloud sync; EFRIS and mobile-money APIs; SMS; stock taking; pack-photo
  onboarding; local VLM.
- **Direct (raw ESC/POS) printing is not wired.** All printing goes through the Windows print dialog
  at the exact paper size. The formatting and `RawBytesTransport` exist and are tested; the device
  writer needs the real printer (RUNBOOK §7.3). With a receipt printer and a label printer each sale
  opens two dialogs until then.
- **Printer geometry is assumed** (42-column 80 mm receipt; 50×30 and 60×40 labels at 203 dpi) and must be
  confirmed on the real label printer (RUNBOOK §7.2).
- **Not yet done by the product owner:** the logo, the licence agreement text (a DRAFT is shown),
  the vendor licence key and `LICENCE_PUBLIC_KEYS`, the Google OAuth client and one live Drive test,
  the OCR-model GitHub Release (one click: Actions, "Mirror OCR models", Run workflow; creating releases is
  not permitted from the implementing session), a code-signing certificate (until then Windows
  SmartScreen warns on install).
- **The Windows installer has only been built by CI** (the product owner has no Windows PC); it has
  not been run on the pilot PC yet. The first real install is the pilot's first test.
- OPFS (PWA) uses a rollback journal rather than WAL (ADR-002); the desktop shell uses WAL.
- Phase 2 items recorded in earlier reviews: elect one notifier device under sync (ADR-007);
  per-field LWW for user fields and the last-owner rule under concurrent edits (M10); change the
  backup passphrase or issue a new recovery key, a streaming snapshot writer for large ledgers,
  desktop "write backups to a chosen folder", and a second device holding the chain head (ADR-011);
  a rule for devices on different schema versions once sync exists (ADR-013).
- **Cold start on the 4 GB PC is unproven and at risk** (§2.1): CI throttles only the main thread.
  RUNBOOK §11 is the go/no-go.
- A report that runs for 2 to 2.6 s on a large 2-year range holds the single SQLite connection, so a
  sale committed at that moment waits for it (ADR-012 §8, now stated plainly).

## 6. SHOULD and NIT items from the reviews that are still open

Every review MUST item was fixed before its PR merged. The SHOULD/NIT/carry-over items were each
routed to a later milestone by `docs/REVIEW_GUIDE.md` §7. Status at the end of M14:

| Item (source)                                                                                                                                                                                            | Status                                              | Reason                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M12 SHOULD: wrap `finishRestoreRecords` in `serial()` (M12 review)                                                                                                                                       | **Fixed in M13**, confirmed by the M13 review       |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M13 SHOULD: `movement_id` backfill not crash-safe                                                                                                                                                        | **Fixed in M14**                                    | one transaction with the ALTER (ADR-013)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| M13 NIT: backfill skips lines it could link exactly                                                                                                                                                      | **Fixed in M14**                                    | exact link via the op payload                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| M13 NIT: ADR-012 §7 and §8 wording                                                                                                                                                                       | **Fixed in M14**                                    |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M08: a real migration/versioning mechanism before the pilot                                                                                                                                              | **Fixed in M14**                                    | ADR-013                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| M10: `batch.status_changed` release needs a permission; system principal; approver cleared on user switch                                                                                                | **Fixed in M11** (Q39, Q52 and tests)               |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M10/M09 NITs (label grouping by base unit, phone numbers on labels, `buildLine` warnings)                                                                                                                | **Fixed in M10/M11** (Q33, Q53)                     |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M06: mirror OCR models to a GitHub Release                                                                                                                                                               | **Code done in M14; the release itself is manual**  | releases cannot be created from the implementing session; one click, RUNBOOK §1.5                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| M06: PWA runtime caching for `/ocr-models/` and `/ort/`                                                                                                                                                  | **Done** (CacheFirst in `vite.config.ts`)           |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M11 NIT: after licence recovery the owner may have to sign in twice                                                                                                                                      | **Open, not fixed**                                 | `RecoveryScreen` has its own `AuthProvider`; the cost is one extra PIN entry in a rare recovery flow, and keeping the session across the swap risks the "no anonymous identity once users exist" rule that Q55 relies on. Revisit with sync                                                                                                                                                                                                                                                                                       |
| M07 NITs: non-splittable pack splits on wholesale, op-order-dependent `credited_ugx`, walk-in partial refunds, unapplied account credit                                                                  | **Fixed in M08/M14**                                | `appliedToInvoiceUgx` is carried in the payload; a walk-in is always paid back in full; account credit is now an explicit per-return choice (Q23)                                                                                                                                                                                                                                                                                                                                                                                 |
| M08: outbox coverage by alert id; PWA cancel sweep over all rows                                                                                                                                         | **Fixed in M09** (test "even behind 20+ live ones") |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| M13 NIT carry-over: measure 2-year groupings and the largest export on the pilot PC                                                                                                                      | **Open: a manual pilot step**                       | RUNBOOK §11 items 5 and 9; the in-app Speed check times the groupings                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| First-run browser settings in `localStorage` (this PC's licence device key, the backup key set, **and the ledger device id** `dawa.deviceId`) can be lost by a hard kill within seconds of being written | **Open, documented**                                | Chromium flushes `localStorage` late. A lost device key gives "Licence needed" (Q55); a lost backup key set means using the printed recovery key; a lost device id starts a new device chain on the same ledger, so a shift opened under the old id cannot be closed on the new one (the owner/vendor resolves it). No sale data is lost. RUNBOOK §11 says to wait a minute after activation and key set-up. Fix in Phase 2: store them in the database (a device id row needs thought about restores, which replace every table) |
| ADR-011 §4 "honest limit": a forged op chain with a forged `ledger.restored` op verifies on a never-restored ledger                                                                                      | **Open, documented**                                | needs a second device holding the chain head (Phase 2)                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

If the planning reviewer finds an item above that is not actually closed, it goes into a "Final
review fixes" PR as REVIEW_PROTOCOL rule 8 describes.

## 7. What the product owner must do before the pilot

In order (the RUNBOOK has the exact steps):

1. **Create the licence key** on your own computer, keep the private key offline and backed up, and
   set the public key as the GitHub repository variable `LICENCE_PUBLIC_KEYS` (RUNBOOK §1.1 and §1.2).
2. **Build the branded installer** (GitHub Actions: Windows Desktop Build, brand `titanium`) and
   issue the pilot licence (§1.3 and §1.4).
3. **Optional, once:** click **Actions, Mirror OCR models, Run workflow** so builds do not depend on
   the original model website (RUNBOOK §1.5).
4. **Decide about code signing** (§13): the pilot works with the SmartScreen warning ("More info",
   "Run anyway"); buy a certificate when you want it gone.
5. **Replace the DRAFT licence agreement** with text a lawyer has reviewed (Q14), and supply the logo.
6. **Create the Google OAuth Desktop client** and run one live Drive backup (§9.3) before relying on it.
7. **At the pharmacy:** install, activate, create the owner, add staff, tick **"Open business reports"**
   on any customised role (Q65), confirm printers and label geometry, print the recovery key and
   store it safely, and **make a restore test** on a second PC (§9.4).
8. **Take the measurements** in RUNBOOK §11 on the real 4 GB PC (including the Speed check and the
   pull-the-plug test) and send them back. **Rows 1 to 5 are a go/no-go before go-live**; the budget at
   risk is **cold start** (§2.1): if it is over, the vendor starts the index build before sign-in.
9. **Start the data capture kit:** 40 supplier invoices and 60 pack photos with the consent box
   ticked; copy the files to a USB stick; never commit them (§10).
10. **Answer the open product questions** marked `[VALIDATE]` in `docs/QUESTIONS.md` that matter to
    you (class mapping for buyer checks, the pharmacist-on-duty citation, rounding).
11. **Decide the next step** from `docs/PILOT_EXTRAS.md`: option A (one bigger pilot build before the
    first visit) or option B (visit 1 with Phase 1, visit 2 a few weeks later with the extras).
    Option B is recommended: forecasting then has real sales data.

# Cold start: measurement, baseline and PERF1 results

The owner's goal: start in about 1 to 2 seconds, "without breaking the code". This page records how
start-up is measured, what it was, what PERF1 changed and what it achieved. Unless a figure is
marked "CI runner", it comes from a headless Chromium on a development machine (4 cores); those are
comparable with each other, not with the CI runner or the pilot PC. **The real PC is the go/no-go** (RUNBOOK §11). Backups, Speed check shows this PC's own
start-up times after every start.

## How to measure

`pnpm test:coldstart` (a TEST build, the full sample set loaded: 5,098 products from the whole NDA
register) opens the app again in a fresh page, as after closing and reopening it, and times:

- **sign-in**: the sign-in screen showing the names (and the PIN box usable);
- **sell ready**: after the PIN, a Sell search shows a result.

It runs at 1x and at 4x main-thread CPU throttle (Chromium CDP; workers are not slowed). With
`COLD_UNIFORM=1 DAWA_REAL_CHROMIUM=<chrome> DAWA_CHROMIUM_PATH=scripts/chromium-one-core.sh` it runs
Chromium on ONE core shared with three busy loops: every thread, workers included, about 4x slower
(an artificial worst case for parallelism). Real scrypt costs are used. User Timing marks
(`dawa:main`, `db-opened`, `ledger-ready`, `auth-settled`, `login-ready`, `catalogue-read`,
`index-built`) are printed as `[COLD_START_MARKS]`, and long main-thread tasks as
`[COLD_START_LONGTASKS]`. The 20,000-product budget run is `e2e/performance.spec.ts` (CI job
"PLAN §4.1 budgets").

Single runs vary by 10 to 40 percent on a shared machine, so every figure below is a median of 5
runs, baseline and PERF1 measured back to back in the same session.

## Where start-up time goes (baseline, 5,098 products, one core, about 4x)

| Step                                                     | At (ms from page start) |
| -------------------------------------------------------- | ----------------------- |
| JavaScript loaded and running (`main`)                   | 390                     |
| Database file open (SQLite WASM and OPFS)                | 750                     |
| Migrations checked, licence and bus ready                | 940                     |
| Auth settled, sign-in screen showing                     | 1,090                   |
| Catalogue read from the database (about 600 ms of reads) | 2,000                   |
| Search index built                                       | 2,650                   |

## Results

In-page marks (ms from page start; lower is better), medians of 5 runs:

| Mode                                 | Metric                          | Before | After PERF1                                     |
| ------------------------------------ | ------------------------------- | ------ | ----------------------------------------------- |
| 4 cores, unthrottled                 | sign-in screen showing          | 303    | **253**                                         |
| 4 cores, unthrottled                 | Sell search ready (index built) | 807    | **680**                                         |
| 4 cores, main thread 4x              | sign-in screen showing          | 736    | **701**                                         |
| 4 cores, main thread 4x              | Sell search ready               | 1,418  | **1,354**                                       |
| one core shared, about 4x everywhere | sign-in screen showing          | 974    | 1,102 (within noise; earlier runs 850 to 1,000) |
| one core shared, about 4x everywhere | Sell search ready               | 2,421  | 2,641 (earlier runs 2,000 to 2,200)             |

20,000 products (the PLAN §4.1 reference pharmacy), main thread throttled 4x, `e2e/performance.spec.ts`:

- **CI runner, before PERF1** (the last 8 runs of the "PLAN §4.1 budgets" job on `dev/phase-1`):
  ready-to-sell 2.7 to 3.9 s (median about 3.0 s; 2.73 s on the PR's base commit); sign-in screen
  0.5 to 1.2 s.
- **Development machine, after PERF1** (one run): sign-in screen 0.36 s, ready-to-sell 2.5 s. This
  is NOT an A/B against the CI figures above (different hardware and day), so it is not a measured
  improvement. The CI effect of PERF1 is still to be measured: dispatch the perf workflow on this
  branch a few times and compare with the figures above.

**Honest reading.** The start-up was already well tuned (the catalogue load waits behind the
sign-in screen, the NDA dictionary and OCR never load at start). PERF1 gains are real but modest on a
machine with several cores (about 5 to 15 percent), and neutral on one busy core, where there is
nothing to run beside the main thread. A start of "several seconds" on the pilot laptop was **not
reproducible here**: it points to things a test cannot see (antivirus scanning the app's files on
first open, a slow disk, many browser tabs competing for memory, WebView2's own start-up). Backups,
Speed check, now shows this PC's own times so the cause can be found on that PC.

## What PERF1 changed

1. **Only Sell is in the first download.** Receive, Products, Reports, Wholesale, Alerts, Users,
   Audit, Backups, Licence and the Add product form load on first use (a few milliseconds from the
   local cache) and are warmed a few seconds after start when the browser is idle. The JavaScript loaded at start
   (entry, app and database client files together) shrank from 1.69 MB to 1.03 MB.
2. **The database opens while the app's code loads** (it used to wait for it). Not in the demo (it
   may have to erase its data first) and not on the E2E spike page.
3. **Saved search index.** The search worker keeps a copy of its documents in the browser's storage
   and builds the index while the main thread reads the database. It is reused only if a content
   fingerprint of the documents just read matches; any difference, a missing, damaged or unreadable
   copy, or no storage at all falls back to a normal rebuild. The database stays the only truth.
   Used only on PCs with 4 or more logical processors (measured: it saves 50 to 100 ms there, and
   costs about as much on one busy core). Nothing else new is written to disk.
4. **Measurement and budgets.** User Timing marks, `pnpm test:coldstart`, this page, the Speed check
   line, and a new CI budget (PLAN §4.1): the sign-in screen under 1.8 s at 20,000 products with
   the main thread throttled 4x. The ready-to-sell budget stays at 4 s: CI runs before PERF1 already
   gave 2.7 to 3.9 s, so a tighter figure would fail on noise.

## Not done

- **"Start with Windows" (tray).** It needs a new Rust plugin and a Windows build to verify; it
  cannot be proven here without risking the Windows smoke test. Left for a separate change.
- **Splitting the catalogue read into pages** was tried (to keep clicks responsive during the
  load) and removed: no measurable gain, more reads.

# ADR-013: Pilot hardening (schema migrations, crash tests, performance CI, signing hook)

- **Status:** Accepted
- **Date:** 2026-11-28
- **Milestone:** M14
- **PLAN references:** §3.4 (ledger and projections), §4.1 (targets), §14.3 (licensing, signing), §16 (engineering rules)

## Context

Once the pilot has a real ledger, three things stop being optional:

1. **The projection schema must be able to change safely.** Until M13 the schema was a list of
   `CREATE TABLE IF NOT EXISTS` statements run on every start, with two ad-hoc data fixes (the M09
   outbox backfill, the M13 `sale_lines.movement_id` column). The M13 review found that the
   column's `ALTER TABLE` and its backfill were two separate commits: a power cut between them
   left a column that was never filled, and the next start skipped the backfill for good.
2. **The §4.1 budgets and "power cut mid-sale" must be proved in CI**, not once in a spike.
3. **An installer that Windows SmartScreen warns about cannot be handed to a pharmacy** without a
   written workaround, and the owner will want to buy a certificate eventually.

## Decision

### 1. Versioned, ordered, transactional migrations

`runLedgerMigrations(db, options?)` (packages/db `ledger-schema.ts`) applies the list
`LEDGER_MIGRATIONS`, numbered 1..n with no gaps:

1. the baseline schema (everything up to M13, all `IF NOT EXISTS`, so it is idempotent);
2. the M09 outbox projection backfill;
3. the M13 `sale_lines.movement_id` column, its backfill and its index.

- **Where the version lives:** `PRAGMA user_version`, a number in the database file header. It is
  written inside the same transaction as the step it records, so a step and its version commit or
  roll back together. It is deliberately **not** a table: a backup snapshot dumps every user table
  (Q56), so a version table would travel in a backup and a restore would overwrite this install's
  real version with the backup's. The header describes the schema of _this file_.
- **Each step runs in one transaction** (SQLite DDL is transactional), including its data backfill.
  A power cut leaves the database exactly as before the step; the next start repeats it.
- **Steps must be idempotent** too. A database written before versioning has version 0 with all
  the tables present; migration 1 is a no-op there, migration 2 only fills what is missing,
  migration 3 checks `PRAGMA table_info` before the `ALTER`. A rerun after any interruption works.
- **Projection changes:** a step may set `rebuildProjections`. The runner then performs the DDL in
  one transaction, calls the supplied `rebuild` (the app passes core's `rebuildProjections`), and
  only **then** records the version. A power cut in between repeats both. Nothing currently needs
  it; the mechanism is tested with a probe step.
- **Newer than the app is refused.** A database whose version is above the latest known step
  throws a plain "install the newest version" error instead of running old code on a schema it
  does not understand.
- **Cost on a normal start:** one `PRAGMA user_version` read. The baseline no longer re-runs 130
  `CREATE ... IF NOT EXISTS` statements on every launch.
- **Rule for the future:** never edit a shipped step; add a new one at the end.

### 2. The M13 `movement_id` backfill is exact

The old backfill guessed (product + date + "exactly one line and one row"), and skipped a sale
with two no-stock lines of one product. The link is in the ledger: the `sale.completed` op payload
holds each line's `lineId` and `movementId`. The migration reads those payloads and fills every
legacy line exactly, in the same transaction as the `ALTER`. A rebuild from the ops gives the
same result (tested).

### 3. Crash tests

- **Native, real process kill** (`packages/core/src/crash-recovery.test.ts`): a child process
  sells against a FILE database opened as the desktop app does (WAL, `synchronous = FULL`) and
  reports each commit; the test SIGKILLs it at varied moments over six rounds. After each kill:
  `PRAGMA integrity_check` is ok, every announced sale is present and whole (all lines, payments
  and movements), the hash chain verifies, projections equal a rebuild from the ops, stock equals
  the sales, and the till reopens and continues the same chain.
- **Browser** (`e2e/crash.spec.ts`): Chromium runs on a persistent profile and is killed with
  SIGKILL while a cart is half built, then started again on the same profile folder; the fresh start
  finds the committed sale, a valid ledger and the cart restored line for line, and can pay it. (A
  renderer-only crash was tried first: two tabs of one site share a renderer, so it cannot separate
  "the old page" from "the new page".)
- **Found by the browser test:** the browser is killed with SIGKILL on a persistent profile and
  restarted. The ledger is intact at every instant, but Chromium writes `localStorage` a few
  seconds late, so a kill within seconds of first run forgets the device key (`dawa.device.key.v1`),
  the backup key set and the ledger device id (`dawa.deviceId`; a new id starts a new device chain on
  the same ledger, and a shift opened under the old id cannot be closed on the new one). The test therefore pauses before the kill, and the RUNBOOK tells the owner
  not to cut the power in the first minute after activation or key set-up. Moving these two items
  into the database (restored by a backup) is Phase 2 work; the consequence today is the documented
  recovery path (Q55 for the licence, the printed recovery key for backups), not data loss.
- **Honest limit:** SIGKILL kills the process, not the power: the OS still flushes its file cache.
  What protects against a real power cut is `synchronous = FULL` (asserted in the test) and
  SQLite's guarantees on the PC's disk. The RUNBOOK has a pull-the-plug check on the pilot PC.
  OPFS on the PWA uses a rollback journal (ADR-002, accepted).

### 4. Performance CI

`e2e/performance.spec.ts` seeds the app's own database with 20,000 products and 2 years of sales
(the deterministic demo generator, written as a separate device chain, as history synced from
another till would be), then measures the real POS screen with Chromium's 4x CPU throttle on the main thread:
search p95 < 50 ms, scan to line < 100 ms, 3-item sale < 10 s with at most 12 keystrokes/scans,
cold start to ready-to-sell < 4 s (PWA), including that a half-built cart survives the reload.
`.github/workflows/perf.yml` runs it on relevant pull requests, on every push to `dev/phase-1`,
nightly and on demand; the long `reports-perf.spec.ts` runs nightly, on demand or behind the
`perf-reports` label. Retries are off: a budget that passes only the second time is not a pass.
The measured numbers are in `docs/checkpoints/PHASE1_FINAL.md`.

**What the throttle does and does not prove (M14 review).** CDP `Emulation.setCPUThrottlingRate`
slows the page's main thread only; the SQLite-WASM worker and the search worker run at full speed.
The "4x" column is therefore a lower bound for a PC that is really 4x slower. The spec also computes
the uniform-4x upper bound (4 x the unthrottled figure) and **asserts it for search and scan**
(16 ms and 8 ms against 50 ms and 100 ms). The 3-item sale and the cold start are asserted with the
main thread throttled only, and the cold-start upper bound (about 9 s against 4 s) is printed and
flagged as at risk. CI therefore enforces main-thread budgets plus the stricter bound for search
and scan; it does **not** prove cold start for the 4 GB PC. The real-PC measurement (RUNBOOK §11) is
the go/no-go.

### 5. Windows code-signing hook (env-gated)

`windowsSigningConfig` (packages/licensing) turns `DAWA_WINDOWS_CERT_THUMBPRINT` into the Tauri
`bundle.windows` signing fragment (sha256 digest, RFC 3161 timestamp). With no thumbprint the
installer is built unsigned, exactly as before. The workflow imports a base64 `.pfx` from the
repository secrets `WINDOWS_CERTIFICATE` / `WINDOWS_CERTIFICATE_PASSWORD` into the runner's
certificate store only when they exist, then verifies every installer's Authenticode signature.
Certificate procurement and the SmartScreen workaround are in `docs/pilot/RUNBOOK.md`. The
timestamp server is contacted at **build** time only; the app never calls it.

### 6. OCR models mirror

`scripts/prepare-ocr-assets.mjs` takes the models from this repository's `ocr-models-v1` GitHub
Release first (through the API with the workflow token, so it also works while the repository is
private), then the original CDN, always checking the pinned SHA-256; CI caches them by pin.
`scripts/mirror-ocr-models.mjs` creates or updates the release (idempotent, and it re-downloads and
re-checks the assets). Creating releases is not permitted from the implementing session, so the
owner clicks **Actions, Mirror OCR models, Run workflow** (`.github/workflows/mirror-ocr-models.yml`,
`workflow_dispatch` only, `contents: write`), see RUNBOOK §1.5.

## Deviations from PLAN.md

None. §4.1 and §16 asked for performance budgets in CI and crash safety; this implements them.
`PRAGMA user_version` rather than a version table is an implementation choice recorded above.

## Alternatives Considered

- **A `schema_migrations` table:** readable history, but it is dumped into backups and overwritten
  by a restore (see above). Rejected. (If a history is wanted later, store it in a table that the
  snapshot excludes.)
- **"Bump a number and rebuild everything":** correct but a rebuild of a 2-year ledger takes
  minutes; kept only as the option for steps that really change projections.
- **A renderer-only crash (CDP `Page.crash`) for the browser test:** takes down every tab of the
  same site together, so it cannot show a restart.

## Consequences

### Positive

- A power cut during any schema change is safe, and old databases upgrade in order.
- The budgets are enforced on every relevant change and nightly, with numbers in the run summary.

### Negative / Trade-offs

- The perf job takes about 10 minutes (seeding dominates), so it is path-filtered.
- CPU throttling does not slow workers (above): cold start on the 4 GB PC is unproven.
- SIGKILL is not a power cut (see above).

### Follow-up / Validation

- Re-measure on the real 4 GB PC (RUNBOOK §9): upgrade step, search/scan, scrypt, Argon2id,
  snapshot/restore, 2-year reports, largest export.
- Phase 2 (sync): a migration list shared by several devices needs a rule for devices on different
  versions.

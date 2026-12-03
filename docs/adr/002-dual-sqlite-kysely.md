# ADR-002: Dual SQLite Backends (OPFS SAH-Pool WASM + Tauri Native) Behind One Kysely Interface

- **Status:** Accepted
- **Date:** 2026-11-27
- **Milestone:** M02 (Phase 0 Spike a)
- **PLAN references:** §3.2, §3.3, §3.4, §16

## Context

The system must run offline-first on every device from one React/TypeScript codebase in two shells:

1. **PWA (Chrome/Edge on Windows & Android):** durable browser storage without requiring COOP/COEP
   headers (which complicate PWA hosting and third-party OAuth popups such as Google Drive).
2. **Tauri 2 Desktop (Windows first):** durable native SQLite file with `PRAGMA journal_mode = WAL`
   and `PRAGMA synchronous = FULL` to survive power cuts mid-sale.

Both shells must share one Kysely query layer, one schema, and one set of migrations.

## Decision

1. **Shared Kysely dialect (`@dawa/db`):**
   - Pin `kysely@0.29.9` (MIT) and implement `DawaSqliteDialect` wrapping a minimal single-connection
     `SqliteExecutor` interface serialized by an `AsyncMutex`.
   - Three executors implement `SqliteExecutor`:
     - `SqliteWasmWorkerExecutor` (PWA): dedicated Web Worker running `@sqlite.org/sqlite-wasm@3.54.1-build1`
       (Apache-2.0) over `installOpfsSAHPoolVfs({ name: 'dawa-opfs-sahpool', initialCapacity: 6, clearOnInit: false })`.
       Calls `navigator.storage.persist()` on open and surfaces `storagePersisted` to mitigate browser
       storage eviction (PLAN §3.2).
     - `TauriSqliteExecutor` (Desktop): Tauri IPC commands backed by `rusqlite@0.32` (MIT, `bundled`
       SQLite feature) in `apps/desktop/src-tauri/src/db.rs`. `db_open` rejects any `db_name`
       containing path separators or `..` so databases stay strictly inside `app_data_dir`.
     - `NodeSqliteExecutor` (Unit tests): Node 22 built-in `node:sqlite` (`@dawa/db/node`).
   - **Single app-wide instance:** Callers must hold a single `SqliteExecutor` + `Kysely` instance
     per open database because `DawaSqliteDriver`'s `AsyncMutex` serialises within one instance.
2. **Pragmas applied on open (`REQUIRED_SQLITE_PRAGMAS`):**
   - `PRAGMA journal_mode = WAL;`
   - `PRAGMA synchronous = FULL;`
   - `PRAGMA foreign_keys = ON;`
   - **Important OPFS SAH-pool nuance verified in this spike:** SQLite's OPFS SAH-pool VFS does not
     support shared-memory `-shm`/`-wal` sidecars, so SQLite keeps `journal_mode = delete` (atomic
     rollback journal) on OPFS SAH-pool while honoring `synchronous = FULL (2)` and `foreign_keys = 1`.
     Native SQLite (`rusqlite` in Tauri desktop and `node:sqlite`) honors both `journal_mode = wal`
     and `synchronous = FULL (2)`.

## Measured Numbers (M02 Spike)

Measured via Playwright Chromium (`e2e/spikes.spec.ts`) on a Linux x64 devbox, running 100
transactional op inserts, a forced-rollback transaction, 20 point `SELECT` queries, and a full page
reload persistence check:

| Metric                                          |                               Unthrottled (1×) |                           4× CDP CPU Throttled | Notes                                                 |
| ----------------------------------------------- | ---------------------------------------------: | ---------------------------------------------: | ----------------------------------------------------- |
| Active VFS                                      |                                 `opfs-sahpool` |                                 `opfs-sahpool` | Zero COOP/COEP headers required                       |
| `journal_mode` / `synchronous` / `foreign_keys` |                    `delete` / `2 (FULL)` / `1` |                    `delete` / `2 (FULL)` / `1` | Native `rusqlite` unit test: `wal` / `2 (FULL)` / `1` |
| Cold DB open + pragmas                          |                                   **194.3 ms** |                                   **268.2 ms** | Includes WASM + OPFS SAH-pool init                    |
| 100-op single transaction insert                |                     **145.5 ms** (~1.46 ms/op) |                     **280.4 ms** (~2.80 ms/op) | With `synchronous = FULL`                             |
| Point `SELECT` (p95, 20 runs)                   |                                     **3.3 ms** |                                     **5.3 ms** | Worker RPC round-trip included                        |
| Rollback isolation & reload persistence         | **100/100 rows persisted**, 0 rolled-back rows | **100/100 rows persisted**, 0 rolled-back rows | Verified across full `page.reload()`                  |

## Go / No-Go Conclusion

**GO.** One Kysely dialect cleanly drives both SQLite-WASM (OPFS SAH-pool, no COOP/COEP required)
and native Tauri `rusqlite` with identical migrations and transactions. Even under 4× CPU
throttling with `synchronous = FULL`, point reads are 5.3 ms p95 and 100-op transactions take
280 ms — well within the §4.1 POS latency and crash-safety budgets.

## Deviations from PLAN.md

None. Documents the expected SQLite OPFS SAH-pool `journal_mode = delete` behaviour in PWA while
preserving `WAL + synchronous = FULL` on native desktop SQLite.

## Alternatives Considered

- **`tauri-plugin-sql` (sqlx pool):** Connection pooling complicates single-connection SQLite
  transactions and `VACUUM INTO` backups; direct `rusqlite` (`bundled`) with a `Mutex<Option<Connection>>`
  is simpler, smaller, and gives exact transaction/pragma control.
- **OPFS synchronous VFS (requires SharedArrayBuffer + COOP/COEP):** Breaks third-party OAuth
  popups and complicates static PWA hosting; OPFS SAH-pool avoids COOP/COEP entirely.

## Consequences

### Positive

- Identical type-safe Kysely queries and migrations across PWA, desktop, and Vitest unit tests.
- No COOP/COEP header requirements for PWA deployment.
- Direct control over `WAL`, `synchronous = FULL`, and future `VACUUM INTO` (`.dawabak` in M12).

### Negative / Trade-offs

- OPFS SAH-pool is single-tab exclusive per origin; M03/M05 must add a `navigator.locks` tab guard
  so opening a second PWA tab shows a clear notice instead of an OPFS lock error.

### Follow-up / Validation

- Verify `rusqlite` unit test and Windows installer build in CI on `windows-latest`.
- Add manual "measure on pilot PC" step to `docs/pilot/RUNBOOK.md` in M14.

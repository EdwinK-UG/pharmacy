# Till speed benchmark

`pnpm bench:till` times the steps a till user waits on, against a pharmacy-size database, so that a
speed change can be measured before it is kept. It is for comparing one change with another on the
same machine. The PLAN §4.1 budgets stay with `e2e/performance.spec.ts` (browser, throttled CPU).

## How to run

```sh
pnpm -r --filter "./packages/*" run build    # the bench imports the built packages
pnpm bench:till                                # 3 rounds x 10 runs per step
node scripts/bench-till.mjs --only backup.,start. --rounds 5 --iter 15
node scripts/bench-till.mjs --json tmp/till-bench/before.json
node scripts/bench-till.mjs --compare tmp/till-bench/before.json
```

The first run builds the reference pharmacy once in `tmp/till-bench/` (about a minute): 20,000
products, two years of synthetic sales at 60 a day, two older sold-out deliveries per product. Each
round copies it and runs `apps/web/src/perf/till-bench.test.ts` in a fresh process, so rounds do not
share caches. The output gives each step's median, the 10th to 90th percentile of every run, and
each round's own median. Treat a change as faster only when every round median beats every round
median of the run before it; single runs on a shared machine vary by 10 to 40 percent.

The test file is skipped in the normal `pnpm test` run (it needs `DAWA_TILL_BENCH_DB`).
`DAWA_TILL_BENCH_PROFILE=<step>` writes a CPU profile of that step next to the JSON results.

## Steps measured

| Step | What the till user waits for |
|---|---|
| start.open_ledger | the database opened and checked at start-up |
| start.load_catalogue | the whole catalogue with stock read for the Sell screen |
| start.build_search | the search index built from it |
| search.keystroke | one search as the user types (prefixes and common short forms) |
| scan.add_line | a barcode scan turned into a cart line |
| cart.save_draft | the open cart saved after a change |
| sale.complete | a three-line cash sale written to the ledger |
| receipt.build | the receipt laid out for the printer |
| sale.refresh_after | stock and search updated after the sale |
| shift.z_report | the end-of-shift report (150 sales) |
| day_close.report | the day-close report |
| backup.snapshot | a full encrypted backup file made |

## Baseline (dev/phase-1, 20,000 products, 4-core machine, Node, no throttle)

| Step | Median | p10 to p90 |
|---|---|---|
| start.open_ledger | 1.2 ms | 1.0 to 1.4 ms |
| start.load_catalogue | 256 ms | 238 to 296 ms |
| start.build_search | 64 ms | 59 to 69 ms |
| search.keystroke | 0.16 ms | 0.11 to 0.94 ms |
| scan.add_line | 5 µs | 4 to 6 µs |
| cart.save_draft | 42 µs | 31 to 110 µs |
| sale.complete | 2.4 ms | 2.2 to 4.0 ms |
| receipt.build | 0.18 ms | 0.12 to 0.28 ms |
| sale.refresh_after | 4.0 ms | 3.6 to 4.9 ms |
| shift.z_report | 0.92 ms | 0.83 to 1.0 ms |
| day_close.report | 0.92 ms | 0.84 to 1.1 ms |
| backup.snapshot | 6.5 s | 5.9 to 7.4 s |

#!/usr/bin/env node
// Move-in import bench (T27). Synthetic data only.
//
//   node scripts/make-legacy-fixture.mjs --large tmp/layout-a-100mb.sql --products 5000 --inventory 20000 --sales 1000000
//   node scripts/make-legacy-fixture.mjs --xlsx tmp/layout-a-20k.xlsx --inventory 20000
//   node scripts/bench-move-in-import.mjs sql tmp/layout-a-100mb.sql [--runs 3]
//   node scripts/bench-move-in-import.mjs xlsx tmp/layout-a-20k.xlsx [--runs 3]
//
// Every run is a fresh child process so peak RSS (process.resourceUsage().maxRSS) is per run.
// The .sql file is read through fs.openAsBlob, a disk-backed Blob like a browser File, so the
// RSS is the reader's own memory rather than a copy of the whole file. Needs packages/ingest
// built (pnpm --filter @dawa/ingest build).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openAsBlob, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const [mode, file] = args;
const runsIdx = args.indexOf('--runs');
const runs = runsIdx >= 0 ? Number(args[runsIdx + 1]) : 3;

if (!['sql', 'xlsx', 'tokenize'].includes(mode) || !file) {
  console.error(
    'Usage: node scripts/bench-move-in-import.mjs <sql|xlsx|tokenize> <file> [--runs N]',
  );
  process.exit(1);
}

if (process.env.BENCH_CHILD !== '1') {
  const results = [];
  for (let i = 0; i < runs; i++) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, file], {
      env: { ...process.env, BENCH_CHILD: '1' },
      encoding: 'utf8',
      maxBuffer: 1 << 24,
    });
    if (child.status !== 0) {
      process.stderr.write(child.stderr);
      process.exit(child.status ?? 1);
    }
    const line = child.stdout.trim().split('\n').pop();
    results.push(JSON.parse(line));
  }
  const keys = Object.keys(results[0]).filter((k) => typeof results[0][k] === 'number');
  const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const out = { mode, file, bytes: statSync(file).size, runs };
  for (const k of keys) {
    out[k] = { median: median(results.map((r) => r[k])), all: results.map((r) => r[k]) };
  }
  for (const k of Object.keys(results[0]).filter((k) => typeof results[0][k] !== 'number')) {
    out[k] = results[0][k];
  }
  console.log(JSON.stringify(out, null, 2));
  process.exit(0);
}

const legacy = await import(
  resolve(fileURLToPath(new URL('.', import.meta.url)), '../packages/ingest/dist/legacy/index.js')
);
const ms = (t) => Math.round(Number(process.hrtime.bigint() - t) / 1e5) / 10;
const rssMb = () => Math.round(process.resourceUsage().maxRSS / 102.4) / 10;
const baseRss = rssMb();

if (mode === 'tokenize') {
  const blob = await openAsBlob(file);
  const t0 = process.hrtime.bigint();
  let rows = 0;
  let warnings = 0;
  for await (const ev of legacy.readDumpTables(blob, {
    // Same tables as LAYOUT_A_TABLES in packages/ingest/src/legacy/layout-a-sql.ts.
    tables: new Set([
      'medicine_list',
      'inventory',
      'supplier',
      'types',
      'sales_list',
      'wsa_credit_details',
    ]),
    onWarning: () => {
      warnings++;
    },
  })) {
    if (ev) rows++;
  }
  console.log(
    JSON.stringify({ tokenizeMs: ms(t0), rows, warnings, baseRssMb: baseRss, peakRssMb: rssMb() }),
  );
} else if (mode === 'sql') {
  const blob = await openAsBlob(file);
  const t0 = process.hrtime.bigint();
  const bundle = await legacy.readLayoutASqlDump(blob, { fileName: 'bench.sql' });
  const readMs = ms(t0);
  const readRss = rssMb();
  const t1 = process.hrtime.bigint();
  const cleaned = await legacy.cleanMoveInBundle(bundle);
  const cleanMs = ms(t1);
  console.log(
    JSON.stringify({
      readMs,
      cleanMs,
      totalMs: Math.round((readMs + cleanMs) * 10) / 10,
      baseRssMb: baseRss,
      readPeakRssMb: readRss,
      peakRssMb: rssMb(),
      products: bundle.products.length,
      lots: bundle.lots.length,
      cleanedProducts: cleaned.products.length,
      sha: bundleDigest(bundle),
    }),
  );
} else {
  // Same steps as apps/web/src/move-in/parse.worker.ts for a Layout A .xlsx.
  const data = new Uint8Array(readFileSync(file));
  const t0 = process.hrtime.bigint();
  const input = { kind: 'xlsx', data };
  // One parse for the preview and the bundle where the reader offers it (T27 PERF-8), as the worker.
  let sheets =
    typeof legacy.readMoveInSheets === 'function' ? legacy.readMoveInSheets(input) : undefined;
  const preview = legacy.inspectMoveInSpreadsheet(input, sheets);
  const inspectMs = ms(t0);
  if (!preview.isLayoutAExcel) throw new Error('not a Layout A spreadsheet');
  const t1 = process.hrtime.bigint();
  const bundle = await legacy.readMoveInSpreadsheet(input, {
    fileName: 'bench.xlsx',
    asOf: null,
    ...(sheets ? { sheets } : {}),
  });
  const readMs = ms(t1);
  // The worker lets the sheets go before the review cleans the bundle.
  sheets = undefined;
  const t2 = process.hrtime.bigint();
  const cleaned = await legacy.cleanMoveInBundle(bundle);
  const cleanMs = ms(t2);
  console.log(
    JSON.stringify({
      inspectMs,
      readMs,
      parseTotalMs: Math.round((inspectMs + readMs) * 10) / 10,
      cleanMs,
      baseRssMb: baseRss,
      peakRssMb: rssMb(),
      lots: bundle.lots.length,
      cleanedProducts: cleaned.products.length,
      sha: bundleDigest(bundle),
    }),
  );
}

function bundleDigest(bundle) {
  // Whole-bundle digest, so a before/after pair of runs can be checked for identical output.
  return createHash('sha256').update(JSON.stringify(bundle)).digest('hex').slice(0, 16);
}

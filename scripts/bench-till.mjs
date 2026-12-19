#!/usr/bin/env node
/**
 * The till speed benchmark (apps/web/src/perf/till-bench.test.ts), run in rounds, with medians and
 * spread. Native SQLite in Node, no throttle: for comparing one change with another on the same
 * machine, not for the PLAN §4.1 budgets (those are e2e/performance.spec.ts).
 *
 *   pnpm -r --filter "./packages/*" run build     # once: the bench imports the built packages
 *   node scripts/bench-till.mjs                     # 3 rounds x 10 runs per case
 *   node scripts/bench-till.mjs --rounds 5 --iter 15 --only sale.,search.
 *   node scripts/bench-till.mjs --json tmp/till-bench/after.json --compare tmp/till-bench/before.json
 *
 * The reference pharmacy (built once, then reused from tmp/till-bench/): 20,000 products, two
 * years of sales at 60 a day, two older sold-out deliveries per product. Each round works on a
 * fresh copy of it (the bench writes sales), in its own process.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');

function arg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

/** Sorted-sample quantile (nearest rank). */
export function quantile(sorted, q) {
  if (sorted.length === 0) return NaN;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * q) - 1))];
}

export function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  if (n === 0) return NaN;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** One case over all rounds: median, p10-p90 of every sample, and each round's own median. */
export function summarise(rounds) {
  const byName = new Map();
  for (const round of rounds) {
    for (const r of round.results) {
      const e = byName.get(r.name) ?? { name: r.name, what: r.what, samples: [], roundMedians: [] };
      e.samples.push(...r.samplesMs);
      e.roundMedians.push(median(r.samplesMs));
      byName.set(r.name, e);
    }
  }
  return [...byName.values()].map((e) => {
    const s = [...e.samples].sort((a, b) => a - b);
    return {
      name: e.name,
      what: e.what,
      n: s.length,
      medianMs: median(s),
      p10Ms: quantile(s, 0.1),
      p90Ms: quantile(s, 0.9),
      roundMediansMs: e.roundMedians,
    };
  });
}

function fmt(ms) {
  if (!Number.isFinite(ms)) return '-';
  if (ms < 0.1) return `${(ms * 1000).toFixed(0)} us`;
  if (ms < 10) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(ms < 100 ? 1 : 0)} ms`;
}

export function table(summary, before) {
  const prev = new Map((before ?? []).map((r) => [r.name, r]));
  const rows = summary.map((r) => {
    const b = prev.get(r.name);
    const change = b ? `${(((r.medianMs - b.medianMs) / b.medianMs) * 100).toFixed(1)}%` : '';
    return [
      r.name,
      fmt(r.medianMs),
      `${fmt(r.p10Ms)} - ${fmt(r.p90Ms)}`,
      r.roundMediansMs.map(fmt).join(' / '),
      b ? fmt(b.medianMs) : '',
      change,
    ];
  });
  const head = ['case', 'median', 'p10 - p90', 'round medians', 'before', 'change'];
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) =>
    cells
      .map((c, i) => c.padEnd(width[i]))
      .join('  ')
      .trimEnd();
  return [line(head), line(width.map((w) => '-'.repeat(w))), ...rows.map(line)].join('\n');
}

/** Builds the reference pharmacy once (about a minute), with the app's own demo generator. */
async function buildReference(path, products, days, salesPerDay, soldOut) {
  const core = await import(pathToFileURL(join(ROOT, 'packages/core/dist/index.js')).href);
  const dbm = await import(pathToFileURL(join(ROOT, 'packages/db/dist/index.js')).href);
  const node = await import(pathToFileURL(join(ROOT, 'packages/db/dist/node-executor.js')).href);
  const tmp = `${path}.building`;
  rmSync(tmp, { force: true });
  const db = dbm.createDawaDb(new node.NodeSqliteExecutor(tmp));
  try {
    await dbm.runLedgerMigrations(db);
    const t0 = Date.now();
    const summary = await core.generateDemoCatalogueAndSales(db, {
      productCount: products,
      daysOfSales: days,
      salesPerDay,
      soldOutBatchesPerProduct: soldOut,
      seed: 20261216,
      tenantId: 'ten-local',
      branchId: 'br-main',
      // history from another till, as a synced pharmacy holds it
      deviceId: 'dev-bench-seed',
    });
    console.log(
      `[bench-till] reference built in ${String(Date.now() - t0)} ms:`,
      JSON.stringify(summary),
    );
  } finally {
    await db.destroy();
  }
  copyFileSync(tmp, path);
  rmSync(tmp, { force: true });
}

async function main() {
  const rounds = Number(arg('--rounds', '3'));
  const iter = arg('--iter', '10');
  const only = arg('--only', '');
  const products = Number(arg('--products', '20000'));
  const days = Number(arg('--days', '730'));
  const salesPerDay = Number(arg('--sales-per-day', '60'));
  const soldOut = Number(arg('--sold-out', '2'));
  const jsonOut = arg('--json', null);
  const compare = arg('--compare', null);

  const dir = join(ROOT, 'tmp/till-bench');
  mkdirSync(dir, { recursive: true });
  const ref = join(
    dir,
    `ref-${String(products)}-${String(days)}d-${String(salesPerDay)}-${String(soldOut)}.sqlite3`,
  );
  if (!existsSync(ref)) await buildReference(ref, products, days, salesPerDay, soldOut);

  const all = [];
  for (let r = 0; r < rounds; r++) {
    const work = join(dir, `work-${String(r)}.sqlite3`);
    for (const ext of ['', '-wal', '-shm']) rmSync(work + ext, { force: true });
    copyFileSync(ref, work);
    const out = join(dir, `round-${String(r)}.json`);
    rmSync(out, { force: true });
    const res = spawnSync(
      'pnpm',
      [
        '--filter',
        '@dawa/web',
        'exec',
        'vitest',
        'run',
        'src/perf/till-bench.test.ts',
        '--reporter=dot',
      ],
      {
        cwd: ROOT,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: {
          ...process.env,
          DAWA_TILL_BENCH_DB: work,
          DAWA_TILL_BENCH_OUT: out,
          DAWA_TILL_BENCH_ITER: iter,
          DAWA_TILL_BENCH_ONLY: only,
        },
      },
    );
    for (const ext of ['', '-wal', '-shm']) rmSync(work + ext, { force: true });
    if (res.status !== 0 || !existsSync(out)) {
      console.error(`[bench-till] round ${String(r + 1)} failed`);
      process.exit(1);
    }
    all.push(JSON.parse(readFileSync(out, 'utf8')));
    console.log(`[bench-till] round ${String(r + 1)}/${String(rounds)} done`);
  }

  const summary = summarise(all);
  const before = compare ? JSON.parse(readFileSync(compare, 'utf8')).summary : null;
  console.log(
    `\nTill benchmark: ${String(products)} products, ${String(days)} days at ${String(salesPerDay)} sales/day, ${String(rounds)} rounds x ${iter} runs\n`,
  );
  console.log(table(summary, before));
  if (jsonOut) {
    writeFileSync(
      jsonOut,
      JSON.stringify(
        { products, days, salesPerDay, soldOut, rounds, iter: Number(iter), summary },
        null,
        1,
      ),
    );
    console.log(`\n[bench-till] wrote ${jsonOut}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}

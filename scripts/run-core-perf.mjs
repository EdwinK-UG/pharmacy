// The core timing gates (PLAN §4.1 budgets), run alone and serially.
//
//   node scripts/run-core-perf.mjs             every core test titled "perf: ..." (`pnpm test:perf`,
//                                              CI's "Performance gates (serial)" and perf.yml)
//   node scripts/run-core-perf.mjs --move-in   the move-in benchmark (MOVE_IN_BENCH, perf.yml)
//   node scripts/run-core-perf.mjs --rebuild-100k
//                                              the full rebuild of a 98,724-op ledger (REBUILD_100K,
//                                              perf.yml only: about a minute with its set-up)
//
// Timing tests are skipped in the parallel unit run (`pnpm test`) because other suites steal the
// CPU. This script runs them with their flag set and FAILS if none ran: a renamed test, a changed
// filter or a missing flag would otherwise leave vitest exiting 0 with "skipped" and the gate a
// silent no-op. Every core test whose title starts with "perf:" and is gated on DAWA_PERF_CORE=1
// is a gate here, in any file. Only the files that hold such a test are run, one file at a time,
// so two gates never compete for the CPU. (Statement-count and EXPLAIN checks are deterministic:
// they belong in the normal suite, with no flag, and run in CI's "Unit tests".)
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Patients search, guided-sale rule match, voice-sale 5-line parse+match and full rebuild (R1-T3): if one stops running, this fails. */
export const MIN_PERF_TESTS = 4;

/**
 * The move-in benchmark's budgets (R5-S9): about 3x a local 4-CPU run, not yet a CI one (perf.yml
 * does not run on pull requests). The machine runs core's patients perf gate as fast as CI does
 * (520-650 ms there, 457 ms on CI): 700+700 took 2.6-2.9 s and 6,500+700 took 13.4-13.9 s. A
 * budget is only ever tightened (when the importer gets faster), never loosened to make a slower
 * change pass.
 */
export const MOVE_IN_BUDGETS_MS = {
  '700+700': 9_000,
  '6500+700': 42_000,
};

/**
 * The full rebuild of a 98,724-op ledger (R1-T3 follow-up): about 3x a local 4-CPU run (19.2-19.5
 * s, three runs). Only ever tightened, never loosened to make a slower change pass.
 */
export const REBUILD_100K_BUDGET_MS = 60_000;

/** The long rebuild's line: `[REBUILD_100K] ops=98724 elapsedMs=19233 statements=… maxRows=2000`. */
export function parseRebuild100k(output) {
  const m = /\[REBUILD_100K\] ops=(\d+) elapsedMs=(\d+)/.exec(output);
  return m ? { ops: Number(m[1]), elapsedMs: Number(m[2]) } : null;
}

/** Throws unless the long rebuild ran and stayed within its budget. Returns the summary line. */
export function assertRebuild100k(result, budget = REBUILD_100K_BUDGET_MS) {
  if (!result) throw new Error('Rebuild 100k: did not run (no "[REBUILD_100K]" line)');
  const line = `${String(result.elapsedMs)} ms for ${String(result.ops)} ops (budget ${String(budget)} ms)`;
  if (result.elapsedMs > budget) throw new Error(`Rebuild 100k: ${line}: OVER BUDGET`);
  return line;
}

/** The test files under `srcDir` that hold a "perf:" test, as paths relative to its parent. */
export function perfTestFiles(srcDir, base = 'src') {
  const files = [];
  for (const entry of readdirSync(srcDir, { recursive: true, encoding: 'utf8' })) {
    if (!/\.test\.tsx?$/.test(entry)) continue;
    if (/['"`]perf:/.test(readFileSync(join(srcDir, entry), 'utf8'))) {
      files.push(join(base, entry).split('\\').join('/'));
    }
  }
  return files.sort();
}

/** Throws unless the vitest JSON report shows at least `min` passed perf tests and nothing failed. */
export function assertPerfResult(report, min = MIN_PERF_TESTS) {
  const passed = Number(report.numPassedTests ?? 0);
  const failed = Number(report.numFailedTests ?? 0);
  if (failed > 0) throw new Error(`${String(failed)} performance test(s) failed`);
  if (passed < min) {
    throw new Error(
      `Only ${String(passed)} performance test(s) passed (expected at least ${String(min)}): the gate did not run. ` +
        'Check the "perf:" test title, the -t filter and DAWA_PERF_CORE=1.',
    );
  }
}

/** The benchmark's own lines: `[MOVE_IN_BENCH 700+700] ops=2802 elapsedMs=2803`. */
export function parseMoveInBench(output) {
  const out = new Map();
  for (const m of output.matchAll(/\[MOVE_IN_BENCH ([^\]]+)\] ops=(\d+) elapsedMs=(\d+)/g)) {
    out.set(m[1], { ops: Number(m[2]), elapsedMs: Number(m[3]) });
  }
  return out;
}

/** Throws unless every budgeted case ran and stayed within its budget. Returns the summary lines. */
export function assertMoveInBench(results, budgets = MOVE_IN_BUDGETS_MS) {
  const lines = [];
  const problems = [];
  for (const [name, budget] of Object.entries(budgets)) {
    const r = results.get(name);
    if (!r) {
      problems.push(`${name}: did not run (no "[MOVE_IN_BENCH ${name}]" line)`);
      continue;
    }
    const line = `${name}: ${String(r.elapsedMs)} ms for ${String(r.ops)} ops (budget ${String(budget)} ms)`;
    lines.push(line);
    if (r.elapsedMs > budget) problems.push(`${line}: OVER BUDGET`);
  }
  if (problems.length > 0) throw new Error(`Move-in benchmark: ${problems.join('; ')}`);
  return lines;
}

function vitest(args, env) {
  const out = join(mkdtempSync(join(tmpdir(), 'dawa-perf-')), 'report.json');
  const r = spawnSync(
    'pnpm',
    [
      '--filter',
      '@dawa/core',
      'exec',
      'vitest',
      'run',
      ...args,
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${out}`,
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...env },
      shell: process.platform === 'win32',
    },
  );
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  let report = {};
  try {
    report = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    report = {};
  }
  return { status: r.status, output: `${r.stdout ?? ''}${r.stderr ?? ''}`, report };
}

function summary(text) {
  const file = process.env['GITHUB_STEP_SUMMARY'];
  if (file) appendFileSync(file, `${text}\n`);
}

function main() {
  const moveIn = process.argv.includes('--move-in');
  const rebuild100k = process.argv.includes('--rebuild-100k');
  try {
    if (rebuild100k) {
      const r = vitest(['src/replay-cost.test.ts', '-t', 'rebuild 100k'], { REBUILD_100K: '1' });
      if (r.status !== 0) process.exit(r.status ?? 1);
      assertPerfResult(r.report, 1);
      const line = assertRebuild100k(parseRebuild100k(r.output));
      summary(`### Rebuild 100k\n\n- ${line}`);
      console.log(`[test:perf] rebuild 100k OK: ${line}`);
      return;
    }
    if (moveIn) {
      const r = vitest(['src/move-in.test.ts', '-t', 'move-in performance benchmark'], {
        MOVE_IN_BENCH: '1',
      });
      if (r.status !== 0) process.exit(r.status ?? 1);
      assertPerfResult(r.report, Object.keys(MOVE_IN_BUDGETS_MS).length);
      const lines = assertMoveInBench(parseMoveInBench(r.output));
      summary(['### Move-in benchmark', '', ...lines.map((l) => `- ${l}`)].join('\n'));
      console.log(`[test:perf] move-in OK\n  ${lines.join('\n  ')}`);
      return;
    }
    const files = perfTestFiles(fileURLToPath(new URL('../packages/core/src', import.meta.url)));
    if (files.length === 0)
      throw new Error('No core test file has a "perf:" test: the gate did not run.');
    const r = vitest([...files, '-t', 'perf:', '--no-file-parallelism'], { DAWA_PERF_CORE: '1' });
    if (r.status !== 0) process.exit(r.status ?? 1);
    assertPerfResult(r.report);
    console.log(`[test:perf] OK (${String(r.report.numPassedTests)} gate(s))`);
  } catch (err) {
    console.error(`[test:perf] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

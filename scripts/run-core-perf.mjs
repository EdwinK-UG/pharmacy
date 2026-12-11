// The core timing gates (PLAN §4.1 budgets), run alone and serially: `pnpm test:perf`.
//
// They are skipped in the parallel unit run (`pnpm test`) because other suites steal the CPU. This
// script runs them with DAWA_PERF_CORE=1 and FAILS if none ran: a renamed test, a changed filter or a
// missing flag would otherwise leave vitest exiting 0 with "skipped" and the gate a silent no-op.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MIN_PERF_TESTS = 2;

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

function main() {
  const out = join(mkdtempSync(join(tmpdir(), 'dawa-perf-')), 'report.json');
  const r = spawnSync(
    'pnpm',
    [
      '--filter',
      '@dawa/core',
      'exec',
      'vitest',
      'run',
      'src/patients.test.ts',
      'src/guided-sale/guided-sale.test.ts',
      '-t',
      'perf:',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${out}`,
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, DAWA_PERF_CORE: '1' },
      shell: process.platform === 'win32',
    },
  );
  if (r.status !== 0) process.exit(r.status ?? 1);
  try {
    assertPerfResult(JSON.parse(readFileSync(out, 'utf8')));
  } catch (err) {
    console.error(`[test:perf] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  console.log('[test:perf] OK');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

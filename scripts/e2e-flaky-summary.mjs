#!/usr/bin/env node
/**
 * Lists the flaky E2E tests (failed, then passed on the retry) of a CI run, so they are seen
 * instead of passing silently (R5-S8). Reads the merged Playwright JSON report and writes:
 *   - a table in the job summary ($GITHUB_STEP_SUMMARY),
 *   - one warning annotation per flaky test (shown on the pull request),
 *   - the same list on stdout.
 * It does not fail the run itself: `failOnFlakyTests` (playwright.config.ts) already fails the
 * shard that had the flaky test, and so the "Playwright E2E" check.
 *
 *   node scripts/e2e-flaky-summary.mjs <report.json> [--dir e2e]
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Every test whose final status is "flaky": [{ file, line, title, project }]. */
export function flakyTests(report) {
  const out = [];
  const walk = (suite, titles) => {
    const here =
      suite.title && !suite.file?.endsWith(suite.title) ? [...titles, suite.title] : titles;
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        if (t.status !== 'flaky') continue;
        out.push({
          file: spec.file ?? suite.file ?? '',
          line: Number(spec.line ?? 0),
          title: [...here, spec.title].join(' › '),
          project: t.projectName ?? '',
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child, here);
  };
  for (const s of report?.suites ?? []) walk(s, []);
  return out;
}

/** The job summary: a count line and, when there are any, a table. */
export function summaryMarkdown(flaky, stats = {}) {
  const head = `### E2E: ${String(flaky.length)} flaky test(s)`;
  const counts = `${String(stats.expected ?? 0)} passed, ${String(stats.unexpected ?? 0)} failed, ${String(stats.flaky ?? flaky.length)} flaky, ${String(stats.skipped ?? 0)} skipped.`;
  if (flaky.length === 0) return `${head}\n\n${counts}\n`;
  const rows = flaky.map((f) => `| \`${f.file}:${String(f.line)}\` | ${f.title} | ${f.project} |`);
  return [
    head,
    '',
    counts,
    'Each failed once and passed on the retry. A flaky test still needs fixing.',
    '',
    '| Where | Test | Project |',
    '|---|---|---|',
    ...rows,
    '',
  ].join('\n');
}

/** GitHub annotation line for one flaky test (`dir` is the Playwright testDir, from the repo root). */
export function annotation(f, dir = 'e2e') {
  const esc = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const path = f.file.startsWith(`${dir}/`) ? f.file : `${dir}/${f.file}`;
  const project = f.project ? ` [${f.project}]` : '';
  return `::warning file=${path},line=${String(f.line)},title=Flaky E2E test::${esc(`${f.title}${project} failed, then passed on the retry`)}`;
}

function main(argv) {
  const file = argv.find((a) => !a.startsWith('--'));
  const dirIdx = argv.indexOf('--dir');
  const dir = dirIdx >= 0 ? (argv[dirIdx + 1] ?? 'e2e') : 'e2e';
  if (!file) throw new Error('usage: e2e-flaky-summary.mjs <report.json> [--dir e2e]');
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const flaky = flakyTests(report);
  const md = summaryMarkdown(flaky, report.stats ?? {});
  if (process.env['GITHUB_STEP_SUMMARY']) appendFileSync(process.env['GITHUB_STEP_SUMMARY'], md);
  for (const f of flaky) console.log(annotation(f, dir));
  console.log(md);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`[e2e-flaky-summary] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

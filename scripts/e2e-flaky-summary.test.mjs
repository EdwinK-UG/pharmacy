import assert from 'node:assert/strict';
import { test } from 'node:test';
import { annotation, flakyTests, summaryMarkdown } from './e2e-flaky-summary.mjs';

// The shape `playwright merge-reports --reporter json` writes (checked against a real sharded run):
// a suite per file (title = file), nested describe suites, specs with one test per project.
const report = {
  stats: { expected: 3, unexpected: 0, flaky: 2, skipped: 1 },
  suites: [
    {
      title: 'move-in.spec.ts',
      file: 'move-in.spec.ts',
      specs: [
        {
          title: 'top-level flaky',
          file: 'move-in.spec.ts',
          line: 9,
          tests: [{ projectName: 'chromium', status: 'flaky' }],
        },
        {
          title: 'steady',
          file: 'move-in.spec.ts',
          line: 20,
          tests: [{ projectName: 'chromium', status: 'expected' }],
        },
      ],
      suites: [
        {
          title: 'group one',
          file: 'move-in.spec.ts',
          specs: [
            {
              title: 'flaky in a group',
              file: 'move-in.spec.ts',
              line: 3,
              tests: [
                { projectName: 'chromium', status: 'flaky' },
                { projectName: 'pixel-7', status: 'expected' },
              ],
            },
          ],
        },
      ],
    },
  ],
};

test('lists every flaky test with its file, line, describe path and project', () => {
  assert.deepEqual(flakyTests(report), [
    { file: 'move-in.spec.ts', line: 9, title: 'top-level flaky', project: 'chromium' },
    {
      file: 'move-in.spec.ts',
      line: 3,
      title: 'group one › flaky in a group',
      project: 'chromium',
    },
  ]);
  assert.deepEqual(flakyTests({ suites: [] }), []);
  assert.deepEqual(flakyTests({}), []);
});

test('the summary counts them and the annotation points at the line', () => {
  const md = summaryMarkdown(flakyTests(report), report.stats);
  assert.match(md, /### E2E: 2 flaky test\(s\)/);
  assert.match(md, /3 passed, 0 failed, 2 flaky, 1 skipped/);
  assert.match(md, /\| `move-in.spec.ts:3` \| group one › flaky in a group \| chromium \|/);
  assert.match(summaryMarkdown([], {}), /0 flaky test\(s\)/);
  assert.equal(
    annotation(flakyTests(report)[0]),
    '::warning file=e2e/move-in.spec.ts,line=9,title=Flaky E2E test::top-level flaky [chromium] failed, then passed on the retry',
  );
});

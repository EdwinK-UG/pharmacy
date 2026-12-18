import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertPerfResult, perfTestFiles } from './run-core-perf.mjs';

test('runs only the test files that hold a "perf:" test', () => {
  const src = mkdtempSync(join(tmpdir(), 'perf-files-'));
  mkdirSync(join(src, 'nested'));
  writeFileSync(join(src, 'a.test.ts'), "it('perf: searches within budget', () => {});");
  writeFileSync(join(src, 'b.test.ts'), "it('finds a patient', () => {});");
  writeFileSync(join(src, 'nested', 'c.test.ts'), 'it(`perf: rebuild`, () => {});');
  writeFileSync(join(src, 'd.ts'), "const label = 'perf: not a test file';");
  assert.deepEqual(perfTestFiles(src), ['src/a.test.ts', 'src/nested/c.test.ts']);
});

test("core's perf gates are found where they are", () => {
  const files = perfTestFiles(fileURLToPath(new URL('../packages/core/src', import.meta.url)));
  assert.ok(files.includes('src/patients.test.ts'), files.join(', '));
  assert.ok(files.includes('src/replay-cost.test.ts'), files.join(', '));
  assert.ok(files.includes('src/voice-sale/voice-sale.test.ts'), files.join(', '));
});

test('passes when every perf test passed and none failed', () => {
  assertPerfResult({ numPassedTests: 4, numFailedTests: 0, numPendingTests: 51 });
});
test('fails when one of the four gates did not run', () => {
  assert.throws(
    () => assertPerfResult({ numPassedTests: 3, numFailedTests: 0, numPendingTests: 52 }),
    /did not run/,
  );
});
test('fails when every test was skipped (the gate did not run)', () => {
  assert.throws(
    () => assertPerfResult({ numPassedTests: 0, numFailedTests: 0, numPendingTests: 52 }),
    /did not run/,
  );
});
test('fails when nothing was collected at all', () => {
  assert.throws(() => assertPerfResult({}), /did not run/);
});
test('fails when a perf test failed', () => {
  assert.throws(() => assertPerfResult({ numPassedTests: 2, numFailedTests: 1 }), /failed/);
});

test('reads the move-in benchmark lines', async () => {
  const { parseMoveInBench } = await import('./run-core-perf.mjs');
  const r = parseMoveInBench(
    'stdout | x\n[MOVE_IN_BENCH 700+700] ops=2802 elapsedMs=2803\nnoise\n[MOVE_IN_BENCH 6500+700] ops=16952 elapsedMs=13777\n',
  );
  assert.deepEqual(r.get('700+700'), { ops: 2802, elapsedMs: 2803 });
  assert.deepEqual(r.get('6500+700'), { ops: 16952, elapsedMs: 13777 });
});

test('the move-in benchmark fails over budget, and when a case did not run', async () => {
  const { assertMoveInBench, MOVE_IN_BUDGETS_MS } = await import('./run-core-perf.mjs');
  const budgets = { a: 1000, b: 5000 };
  const ok = new Map([
    ['a', { ops: 10, elapsedMs: 900 }],
    ['b', { ops: 20, elapsedMs: 5000 }],
  ]);
  assert.equal(assertMoveInBench(ok, budgets).length, 2);
  assert.throws(
    () => assertMoveInBench(new Map([...ok, ['a', { ops: 10, elapsedMs: 1001 }]]), budgets),
    /a: 1001 ms .*OVER BUDGET/,
  );
  assert.throws(() => assertMoveInBench(new Map([['a', ok.get('a')]]), budgets), /b: did not run/);
  // The real budgets cover both benchmark cases, tighter than the test's own 2 and 10 minutes.
  assert.deepEqual(Object.keys(MOVE_IN_BUDGETS_MS), ['700+700', '6500+700']);
  assert.ok(MOVE_IN_BUDGETS_MS['700+700'] < 120_000 && MOVE_IN_BUDGETS_MS['6500+700'] < 600_000);
});

test('reads the long rebuild line, and fails over budget or when it did not run', async () => {
  const { parseRebuild100k, assertRebuild100k, REBUILD_100K_BUDGET_MS } =
    await import('./run-core-perf.mjs');
  const r = parseRebuild100k(
    'noise\n[REBUILD_100K] ops=98724 elapsedMs=19233 statements=465171 maxRows=2000\n',
  );
  assert.deepEqual(r, { ops: 98724, elapsedMs: 19233 });
  assert.match(assertRebuild100k(r, 20_000), /19233 ms for 98724 ops/);
  assert.throws(() => assertRebuild100k(r, 19_000), /OVER BUDGET/);
  assert.throws(() => assertRebuild100k(parseRebuild100k('nothing here')), /did not run/);
  // The real budget is tighter than the test's own 10 minutes.
  assert.ok(REBUILD_100K_BUDGET_MS < 600_000);
});

test('the long rebuild is not one of the "perf:" gates run on every PR', () => {
  const src = readFileSync(
    fileURLToPath(new URL('../packages/core/src/replay-cost.test.ts', import.meta.url)),
    'utf8',
  );
  assert.match(src, /'rebuild 100k: /);
  assert.doesNotMatch(src, /'perf: rebuild 100k/);
});

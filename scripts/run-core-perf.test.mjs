import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertPerfResult } from './run-core-perf.mjs';

test('passes when at least one perf test passed and none failed', () => {
  assertPerfResult({ numPassedTests: 1, numFailedTests: 0, numPendingTests: 51 });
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
  assert.throws(() => assertPerfResult({ numPassedTests: 1, numFailedTests: 1 }), /failed/);
});

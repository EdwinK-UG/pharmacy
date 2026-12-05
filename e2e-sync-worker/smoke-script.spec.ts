/**
 * The staging smoke script (`scripts/staging-sync-smoke.mjs`) against the real relay Worker this
 * config runs locally: it must pass here before the owner runs it against staging (RUNBOOK §16).
 */
import { spawnSync } from 'node:child_process';
import { expect, test } from '@playwright/test';

test('the staging smoke script passes against the local relay Worker', () => {
  const r = spawnSync(
    process.execPath,
    ['scripts/staging-sync-smoke.mjs', '--relay', 'http://127.0.0.1:8788'],
    { encoding: 'utf8', timeout: 120_000 },
  );
  console.log(r.stdout);
  expect(r.stderr).toBe('');
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('PASS: cloud sync works end to end against this relay.');
  expect(r.stdout).not.toContain('FAIL');
});

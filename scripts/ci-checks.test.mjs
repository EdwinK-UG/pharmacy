import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { e2eBuildCommand } from './e2e-web-build.mjs';

/**
 * The required checks keep their names and meaning (branch protection matches checks by NAME):
 * "Lint, Typecheck, Test & Build", "Playwright E2E" and "Sync through the real Worker (E2E)".
 * "Playwright E2E" is the job after the shards; it must fail unless every shard and the invoice
 * reader gate passed. Read as text (job blocks by their indentation), as release-gate.test.mjs does.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ci = readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8');
const config = readFileSync(resolve(root, 'playwright.config.ts'), 'utf8');

function job(name) {
  const lines = ci.split('\n');
  const start = lines.findIndex((l) => l === `  ${name}:`);
  assert.ok(start >= 0, `job ${name} exists`);
  const end = lines.findIndex((l, i) => i > start && /^ {2}\S/.test(l));
  return lines.slice(start, end < 0 ? lines.length : end).join('\n');
}

test('the three required checks keep their exact names', () => {
  assert.match(job('verify'), /^ {4}name: Lint, Typecheck, Test & Build$/m);
  assert.match(job('e2e'), /^ {4}name: Playwright E2E$/m);
  assert.match(job('sync-worker-e2e'), /^ {4}name: Sync through the real Worker \(E2E\)$/m);
  // No other job may take the name "Playwright E2E" (the shards carry their number).
  assert.equal(ci.match(/^ {4}name: Playwright E2E$/gm)?.length, 1);
  assert.match(job('e2e-shard'), /name: Playwright E2E \(shard \$\{\{ matrix\.shard \}\} of 4\)/);
  // The name guard stays in the Lint/Test job.
  assert.match(job('verify'), /run: node scripts\/check-names\.mjs/);
});

test('"Playwright E2E" needs every shard and the reader gate, and fails unless all passed', () => {
  const e2e = job('e2e');
  assert.match(e2e, /^ {4}needs: \[e2e-shard, reader-gate\]$/m);
  assert.match(e2e, /^ {4}if: always\(\)$/m);
  assert.match(e2e, /SHARDS: \$\{\{ needs\.e2e-shard\.result \}\}/);
  assert.match(e2e, /READER: \$\{\{ needs\.reader-gate\.result \}\}/);
  assert.match(e2e, /if \[ "\$SHARDS" != "success" \] \|\| \[ "\$READER" != "success" \]; then/);
  assert.match(e2e, /node scripts\/e2e-flaky-summary\.mjs e2e-results\.json/);
  // Every shard runs its slice and keeps its report; fail-fast off so one red shard reports all.
  const shard = job('e2e-shard');
  assert.match(shard, /shard: \[1, 2, 3, 4\]/);
  assert.match(shard, /fail-fast: false/);
  assert.match(shard, /--shard=\$\{\{ matrix\.shard \}\}\/4/);
  assert.match(shard, /timeout-minutes: \d+/);
});

test('the E2E jobs start at once: none waits for "Lint, Typecheck, Test & Build"', () => {
  for (const name of ['e2e-shard', 'reader-gate', 'sync-worker-e2e']) {
    assert.doesNotMatch(job(name), /^ {4}needs:/m, `${name} has no needs`);
  }
});

test('a flaky E2E test fails CI: one retry to name it, failOnFlakyTests to fail it', () => {
  assert.match(config, /^ {2}failOnFlakyTests: !!process\.env\['CI'\],$/m);
  assert.match(config, /^ {2}retries: process\.env\['CI'\] \? 1 : 0,$/m);
  assert.doesNotMatch(config, /TODO\(T49\)/);
  // The shards run that config as is: no flag may switch it off.
  assert.doesNotMatch(ci, /--retries|--fail-on-flaky-tests|--pass-with-no-tests/);
});

test('the E2E app is built once, by the same command as the Playwright web server', () => {
  const build = e2eBuildCommand(config);
  assert.match(build, /pnpm --filter @dawa\/web build$/);
  assert.match(build, /node scripts\/e2e-licence-keys\.mjs/);
  assert.match(build, /DAWA_BRAND=\S+/);
  assert.doesNotMatch(build, /preview/);
  // CI runs that build (never a copy of it), and the shards only serve it.
  assert.match(job('e2e-shard'), /run: node scripts\/e2e-web-build\.mjs/);
  assert.doesNotMatch(ci, /DAWA_BRAND=/);
  assert.match(job('e2e-shard'), /DAWA_E2E_PREBUILT: '1'/);
  assert.match(
    config,
    /DAWA_E2E_PREBUILT'\] === '1'[\s\S]*webServer\.command = 'pnpm --filter @dawa\/web preview --host 127\.0\.0\.1'/,
  );
});

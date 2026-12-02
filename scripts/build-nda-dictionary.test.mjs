import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDictionaryFile, newestRegister } from './build-nda-dictionary.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the committed drug dictionary is exactly what the newest NDA register builds', async () => {
  const { file, report } = await buildDictionaryFile(newestRegister());
  const committed = readFileSync(join(root, 'apps/web/src/reference/nda-dictionary.json'), 'utf8');
  assert.equal(
    committed,
    `${JSON.stringify(file)}\n`,
    'Run `pnpm nda:build` and commit apps/web/src/reference/nda-dictionary.json',
  );
  assert.equal(report.skipped.length, 0, 'no register row should be skipped');
  assert.ok(report.entries > 3000);
});

test('the build is deterministic', async () => {
  const a = await buildDictionaryFile(newestRegister());
  const b = await buildDictionaryFile(newestRegister());
  assert.equal(JSON.stringify(a.file), JSON.stringify(b.file));
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readVersions } from './check-version-sync.mjs';

test('the desktop app version is the same in the installer, the crate, its lock entry and the package', () => {
  const v = readVersions();
  for (const [file, version] of Object.entries(v)) {
    assert.match(String(version), /^\d+\.\d+\.\d+$/, `${file} has no semantic version`);
  }
  assert.equal(new Set(Object.values(v)).size, 1, JSON.stringify(v, null, 2));
});

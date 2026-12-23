import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { androidTestConfig } from './android-test-config.mjs';

test('only the staging APK adds the staging Worker to connect-src', () => {
  const base = JSON.parse(
    readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
  );
  const android = JSON.parse(
    readFileSync(new URL('../src-tauri/tauri.android.conf.json', import.meta.url), 'utf8'),
  );
  assert.equal(android.app.security?.csp, undefined);
  const csp = base.app.security.csp;
  assert.doesNotMatch(csp, /reader-staging/);
  const expected = csp.replace(
    /connect-src [^;]+/,
    '$& https://reader-staging.dawatill.app wss://reader-staging.dawatill.app',
  );
  assert.notEqual(csp, expected);
  assert.deepEqual(androidTestConfig({ DAWA_ENV: 'staging' }), {
    app: { security: { csp: expected } },
  });
});

test('a missing or non-staging environment cannot generate an APK override', () => {
  for (const env of [
    {},
    { DAWA_ENV: 'production' },
    { DAWA_ENV: 'demo' },
    { DAWA_ENV: 'preview' },
  ]) {
    assert.throws(() => androidTestConfig(env), /requires DAWA_ENV=staging/);
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * scripts/upload-updates.sh, run for real. Every case here stops BEFORE any network call or
 * signing: the setup checks (RELEASES_LIVE) and the release gate (the start-up check of each
 * exact installer).
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SHA = 'a'.repeat(64);

function run(env) {
  const r = spawnSync('bash', ['scripts/upload-updates.sh'], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A pubkey file and one brand's downloaded update folder, optionally with its start-up check. */
function fixture({ pubkey = 'dW50cnVzdGVkIGNvbW1lbnQ=\n', check } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-upload-'));
  writeFileSync(join(dir, 'pubkey.txt'), pubkey);
  const brand = join(dir, 'in', 'update-default');
  mkdirSync(brand, { recursive: true });
  writeFileSync(
    join(brand, 'update-meta.json'),
    JSON.stringify({
      brand: 'default',
      channel: 'default',
      version: '0.5.0',
      file: 'default-0.5.0-x64-setup.exe',
      sha256: SHA,
    }),
  );
  if (check) writeFileSync(join(brand, 'launch-check.json'), JSON.stringify(check));
  return { UPDATE_PUBKEY_FILE: join(dir, 'pubkey.txt'), UPDATES_IN: join(dir, 'in') };
}

const SECRETS = {
  CLOUDFLARE_API_TOKEN: 'test-token',
  CLOUDFLARE_ACCOUNT_ID: 'test-account',
  TAURI_PRIVATE_KEY: 'test-key',
  TAURI_PRIVATE_KEY_PASSWORD: 'test-password',
};

test('while releases are not live, missing setup is a warning and the run stays green', () => {
  const f = fixture();
  for (const env of [
    { ...f },
    { ...f, ...SECRETS, TAURI_PRIVATE_KEY: '' },
    { ...fixture({ pubkey: '' }), ...SECRETS },
  ]) {
    const r = run(env);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /::warning::/);
  }
});

test('RELEASES_LIVE=true: a missing secret or public key FAILS instead of publishing nothing', () => {
  const f = fixture();
  const live = { RELEASES_LIVE: 'true' };
  for (const [env, what] of [
    [{ ...f, ...live }, /Cloudflare secrets are not set/],
    [{ ...f, ...SECRETS, CLOUDFLARE_ACCOUNT_ID: '', ...live }, /Cloudflare secrets are not set/],
    [{ ...f, ...SECRETS, TAURI_PRIVATE_KEY: '', ...live }, /TAURI_SIGNING_PRIVATE_KEY is not set/],
    [{ ...fixture({ pubkey: '' }), ...SECRETS, ...live }, /is empty/],
  ]) {
    const r = run(env);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /::error::/);
    assert.match(r.out, what);
    assert.match(r.out, /RELEASES_LIVE=true/);
  }
  // An empty key password fails either way.
  assert.equal(run({ ...f, ...SECRETS, TAURI_PRIVATE_KEY_PASSWORD: '' }).code, 1);
});

test('release gate: no start-up check of the exact installer, nothing is published', () => {
  const missing = run({ ...fixture(), ...SECRETS });
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.out, /no start-up check of this installer was recorded/);
  assert.match(missing.out, /update-default: the start-up check of its exact installer/);

  const other = run({
    ...fixture({ check: { brand: 'default', version: '0.5.0', sha256: 'b'.repeat(64), ok: true } }),
    ...SECRETS,
  });
  assert.equal(other.code, 1, other.out);
  assert.match(other.out, /different installer/);
});

test('release gate: a matching start-up check lets the run go on to the feed check', () => {
  // A closed local port stands in for the download host: the run gets PAST the gate and then
  // stops at "could not check the feed", without touching the network.
  const r = run({
    ...fixture({ check: { brand: 'default', version: '0.5.0', sha256: SHA, ok: true } }),
    ...SECRETS,
    BASE_URL: 'http://127.0.0.1:9',
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Release gate: OK/);
  assert.match(r.out, /Could not check the 'default' feed/);
});

test('release gate: another artifact of the run (a test report) is not taken for a brand', () => {
  const f = fixture({ check: { brand: 'default', version: '0.5.0', sha256: SHA, ok: true } });
  mkdirSync(join(f.UPDATES_IN, 'desktop-update-test-report'));
  writeFileSync(join(f.UPDATES_IN, 'desktop-update-test-report', 'index.html'), '<html></html>');
  const r = run({ ...f, ...SECRETS, BASE_URL: 'http://127.0.0.1:9' });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /Release gate: OK/);
  assert.doesNotMatch(r.out, /desktop-update-test-report/);
  assert.match(r.out, /Could not check the 'default' feed/);
});

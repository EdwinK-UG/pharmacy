import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_PUBLIC_KEY_HEX as REAL_TEST_KEY } from '../packages/licensing/dist/index.js';
import {
  TEST_PUBLIC_KEY_HEX,
  assertRealPublicKeys,
  buildManifest,
  prepare,
  releaseNames,
  shouldPublish,
} from './publish-installer.mjs';

const REAL = 'ab'.repeat(32);

test("the literal test key in this script is the licensing package's test key", () => {
  assert.equal(TEST_PUBLIC_KEY_HEX, REAL_TEST_KEY);
});

test('the public installer refuses an empty key list (never the ephemeral smoke build)', () => {
  for (const empty of [undefined, '', '   ', ' , ']) {
    assert.throws(() => assertRealPublicKeys(empty), /LICENCE_PUBLIC_KEYS is empty/);
  }
});

test('it refuses the test key and malformed keys, and accepts real keys (deduplicated)', () => {
  assert.throws(() => assertRealPublicKeys(`${REAL},${TEST_PUBLIC_KEY_HEX}`), /TEST key/);
  assert.throws(() => assertRealPublicKeys('not-hex'), /64 lowercase hex/);
  assert.deepEqual(assertRealPublicKeys(` ${REAL.toUpperCase()}, ${REAL} `), [REAL]);
});

test('release names are fixed, and only a plain version is accepted', () => {
  assert.deepEqual(releaseNames('0.2.0'), {
    versioned: 'DawaTill-Setup-0.2.0.exe',
    latest: 'DawaTill-Setup-latest.exe',
    manifest: 'latest.json',
  });
  assert.throws(() => releaseNames('0.2'), /plain version/);
  assert.throws(() => releaseNames('../../x'), /plain version/);
});

test('prepare writes both installer names and a latest.json with the real hash and size', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-pub-'));
  const exe = join(dir, 'DawaTill_0.2.0_x64-setup.exe');
  writeFileSync(exe, 'pretend installer bytes');
  const out = join(dir, 'out');
  const m = prepare({
    installer: exe,
    version: '0.2.0',
    commit: 'abcdef1234567',
    outDir: out,
    builtAt: '2026-12-02T10:00:00.000Z',
  });
  assert.equal(m.file, 'DawaTill-Setup-0.2.0.exe');
  assert.equal(m.size, 'pretend installer bytes'.length);
  assert.match(m.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'latest.json'), 'utf8')), m);
  assert.equal(
    readFileSync(join(out, 'DawaTill-Setup-latest.exe'), 'utf8'),
    'pretend installer bytes',
  );
  assert.equal(
    readFileSync(join(out, 'DawaTill-Setup-0.2.0.exe'), 'utf8'),
    'pretend installer bytes',
  );
});

test('prepare refuses an installer whose file name does not carry the app version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dawa-pub-'));
  const exe = join(dir, 'DawaTill_0.1.0_x64-setup.exe');
  writeFileSync(exe, 'x');
  assert.throws(
    () => prepare({ installer: exe, version: '0.2.0', commit: 'abcdef1', outDir: join(dir, 'o') }),
    /does not carry the app version/,
  );
});

test('the manifest is validated', () => {
  const ok = {
    version: '0.2.0',
    file: 'f.exe',
    sha256: 'a'.repeat(64),
    size: 10,
    builtAt: 'x',
    commit: 'abcdef1',
  };
  assert.doesNotThrow(() => buildManifest(ok));
  assert.throws(() => buildManifest({ ...ok, sha256: 'zz' }), /sha256/);
  assert.throws(() => buildManifest({ ...ok, size: 0 }), /size/);
  assert.throws(() => buildManifest({ ...ok, commit: 'not a sha' }), /commit/);
});

test('a tab, newline or space separated key list is accepted and normalised', () => {
  assert.deepEqual(assertRealPublicKeys(`${REAL}\t${'cd'.repeat(32)}\n${REAL}`), [
    REAL,
    'cd'.repeat(32),
  ]);
});

test('a version that is already published is not overwritten unless republish is asked', () => {
  const published = { version: '0.2.0', sha256: 'a'.repeat(64) };
  assert.equal(shouldPublish(null, '0.2.0').publish, true);
  assert.equal(shouldPublish(undefined, '0.2.0').publish, true);
  assert.equal(shouldPublish(published, '0.3.0').publish, true);
  const same = shouldPublish(published, '0.2.0');
  assert.equal(same.publish, false);
  assert.match(same.reason, /already published/);
  assert.equal(shouldPublish(published, '0.2.0', true).publish, true);
});

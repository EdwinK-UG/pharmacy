import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  brandNames,
  compareVersions,
  feedFromMeta,
  prepareUpdate,
  readNotes,
  shouldPublishUpdate,
  updateFileName,
} from './publish-updates.mjs';

test('every brand pack is a channel and "default" comes first', () => {
  assert.deepEqual(brandNames(['titanium.json', 'default.json', 'README.md']), [
    'default',
    'titanium',
  ]);
});

test('UPDATE_BRANDS narrows the list and unknown names are refused', () => {
  assert.deepEqual(brandNames(['titanium.json', 'default.json'], 'titanium'), ['titanium']);
  assert.throws(() => brandNames(['default.json'], 'nope'), /does not exist/);
  assert.throws(() => brandNames(['titanium.json']), /default.json is missing/);
});

test('versions compare numerically', () => {
  assert.equal(compareVersions('0.2.10', '0.2.9'), 1);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.2.0', '1.0.0'), -1);
  assert.equal(compareVersions('x', '1.0.0'), null);
});

test('a published version is never overwritten unless "republish"', () => {
  assert.equal(shouldPublishUpdate(null, '0.2.0').publish, true);
  assert.equal(shouldPublishUpdate({ version: '0.2.0' }, '0.3.0').publish, true);
  assert.equal(shouldPublishUpdate({ version: '0.3.0' }, '0.3.0').publish, false);
  assert.equal(shouldPublishUpdate({ version: '0.3.0' }, '0.3.0', true).publish, true);
});

test('a feed never goes back to an older version, even with "republish"', () => {
  assert.equal(shouldPublishUpdate({ version: '0.4.0' }, '0.3.0', true).publish, false);
  assert.match(shouldPublishUpdate({ version: '0.4.0' }, '0.3.0').reason, /never goes back/);
});

test('public file names carry the brand and version, with no spaces', () => {
  assert.equal(updateFileName('titanium', '0.3.0'), 'titanium-0.3.0-x64-setup.exe');
  assert.throws(() => updateFileName('Titanium Co', '0.3.0'));
  assert.throws(() => updateFileName('titanium', '0.3'));
});

test('prepare copies the installer, hashes it and reads the release notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'upd-'));
  const installer = join(dir, 'Titanium Family Medicare POS_0.3.0_x64-setup.exe');
  writeFileSync(installer, 'installer-bytes');
  writeFileSync(join(dir, '0.3.0.txt'), '  Faster search.\nNew receipt layout.\n');
  const meta = prepareUpdate({
    brand: 'titanium',
    installer,
    version: '0.3.0',
    outDir: join(dir, 'out'),
    notesDir: dir,
  });
  assert.equal(meta.file, 'titanium-0.3.0-x64-setup.exe');
  assert.equal(meta.size, 'installer-bytes'.length);
  assert.equal(meta.notes, 'Faster search.\nNew receipt layout.');
  assert.match(meta.sha256, /^[0-9a-f]{64}$/);
  assert.equal(readFileSync(join(dir, 'out', meta.file), 'utf8'), 'installer-bytes');
  assert.equal(readNotes(dir, '9.9.9'), 'This version has improvements and fixes.');
});

test('prepare refuses an installer that does not carry the version', () => {
  assert.throws(
    () =>
      prepareUpdate({
        brand: 'default',
        installer: '/x/DawaTill_0.2.0_x64-setup.exe',
        version: '0.3.0',
        outDir: tmpdir(),
      }),
    /does not carry the app version/,
  );
});

test('the feed points at the brand folder and carries the signature', () => {
  const feed = feedFromMeta({
    meta: { brand: 'titanium', version: '0.3.0', file: 'titanium-0.3.0-x64-setup.exe', notes: 'N' },
    signature: 'SIG\n',
    baseUrl: 'https://downloads.dawatill.app/',
    pubDate: '2026-12-03T00:00:00.000Z',
  });
  assert.equal(feed.version, '0.3.0');
  assert.equal(feed.notes, 'N');
  assert.deepEqual(feed.platforms['windows-x86_64'], {
    signature: 'SIG',
    url: 'https://downloads.dawatill.app/updates/titanium/0.3.0/titanium-0.3.0-x64-setup.exe',
  });
});

import { execFileSync } from 'node:child_process';
import { minisignKeyId, signatureMatchesKey } from './publish-updates.mjs';

// Real minisign formats, made with a throw-away key: id AAAAAAAAAAAAAAAA-style bytes are enough here.
const mk = (id, tag) =>
  Buffer.from(
    `untrusted comment: test\n${Buffer.concat([Buffer.from(tag), Buffer.from(id, 'hex'), Buffer.alloc(32, 7)]).toString('base64')}\n`,
  ).toString('base64');

test('a signature must come from the key the apps trust', () => {
  const pub = mk('0123456789abcdef', 'Ed');
  assert.equal(minisignKeyId(pub, 'public key'), '0123456789abcdef');
  assert.equal(signatureMatchesKey(pub, mk('0123456789abcdef', 'Ed')), true);
  assert.equal(signatureMatchesKey(pub, mk('ffffffffffffffff', 'Ed')), false);
  assert.throws(() =>
    minisignKeyId(Buffer.from('untrusted comment: x\n').toString('base64'), 'signature'),
  );
});

test('check-key exits non-zero for a key mix-up', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ck-'));
  writeFileSync(join(dir, 'pub'), mk('0123456789abcdef', 'Ed'));
  writeFileSync(join(dir, 'good.sig'), mk('0123456789abcdef', 'Ed'));
  writeFileSync(join(dir, 'bad.sig'), mk('1111111111111111', 'Ed'));
  const run = (sig) =>
    execFileSync(
      process.execPath,
      [
        'scripts/publish-updates.mjs',
        'check-key',
        '--pubkey',
        join(dir, 'pub'),
        '--sig',
        join(dir, sig),
      ],
      { stdio: 'pipe' },
    );
  assert.doesNotThrow(() => run('good.sig'));
  assert.throws(() => run('bad.sig'), /Command failed/);
});

test('decide refuses to overwrite a published feed it cannot read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dec-'));
  const run = (file) =>
    execFileSync(
      process.execPath,
      ['scripts/publish-updates.mjs', 'decide', '--published', file, '--version', '0.3.0'],
      { stdio: 'pipe' },
    );
  writeFileSync(join(dir, 'html.json'), '<html>oops</html>');
  writeFileSync(join(dir, 'empty.json'), '{}');
  writeFileSync(join(dir, 'ok.json'), JSON.stringify({ version: '0.2.0' }));
  assert.throws(() => run(join(dir, 'html.json')), /Command failed/);
  assert.throws(() => run(join(dir, 'empty.json')), /Command failed/);
  assert.equal(run(join(dir, 'ok.json')).toString().trim(), 'publish=true');
  assert.equal(run('none').toString().trim(), 'publish=true');
});

test('release gate: the start-up check must be of the exact installer being published', async () => {
  const { launchCheckProblem } = await import('./publish-updates.mjs');
  const sha = 'a'.repeat(64);
  const meta = { brand: 'pilot', version: '0.5.0', sha256: sha };
  const ok = { brand: 'pilot', version: '0.5.0', sha256: sha, ok: true };
  assert.equal(launchCheckProblem(meta, ok), null);
  // the public installer's latest.json has no brand: the version and bytes still must match
  assert.equal(
    launchCheckProblem({ version: '0.5.0', sha256: sha }, { ...ok, brand: 'default' }),
    null,
  );
  assert.match(launchCheckProblem(meta, null), /no start-up check/);
  assert.match(launchCheckProblem(meta, { ...ok, ok: false }), /did not pass/);
  assert.match(launchCheckProblem(meta, { ...ok, sha256: 'b'.repeat(64) }), /different installer/);
  assert.match(launchCheckProblem(meta, { ...ok, version: '0.4.9' }), /version 0.4.9/);
  assert.match(launchCheckProblem(meta, { ...ok, brand: 'default' }), /brand "default"/);
  assert.match(launchCheckProblem({ ...meta, sha256: '' }, ok), /no SHA-256/);
});

test('release gate: the update and start-up test must have passed for this commit', async () => {
  const { gateProblem } = await import('./publish-updates.mjs');
  const gate = { commit: 'c0ffee', passed: true };
  assert.equal(gateProblem(gate, 'c0ffee'), null);
  assert.match(gateProblem(null, 'c0ffee'), /did not run/);
  assert.match(gateProblem({ ...gate, passed: false }, 'c0ffee'), /did not pass/);
  assert.match(gateProblem(gate, 'deadbeef'), /ran on commit c0ffee, not deadbeef/);
  assert.match(gateProblem(gate, undefined), /not undefined/);
});

test('release gate: every brand folder is checked before anything is uploaded', async () => {
  const { launchChecksProblems } = await import('./publish-updates.mjs');
  const sha = 'a'.repeat(64);
  const dir = mkdtempSync(join(tmpdir(), 'launch-all-'));
  const brandDir = (name, brand, check) => {
    mkdirSync(join(dir, name));
    writeFileSync(
      join(dir, name, 'update-meta.json'),
      JSON.stringify({ brand, version: '0.5.0', sha256: sha }),
    );
    if (check) writeFileSync(join(dir, name, 'launch-check.json'), JSON.stringify(check));
  };
  const readJson = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  };
  assert.deepEqual(launchChecksProblems(dir, readJson), ['no in-app update files were downloaded']);
  brandDir('update-default', 'default', {
    brand: 'default',
    version: '0.5.0',
    sha256: sha,
    ok: true,
  });
  // A folder that is not a brand's update files (a test report) is not taken for one.
  mkdirSync(join(dir, 'desktop-update-test-report'));
  assert.deepEqual(launchChecksProblems(dir, readJson), []);
  // One brand without its start-up record stops everything, and is named.
  brandDir('update-pilot', 'pilot', null);
  const problems = launchChecksProblems(dir, readJson);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^update-pilot: no start-up check/);
  const run = () =>
    execFileSync(
      process.execPath,
      ['scripts/publish-updates.mjs', 'check-launch-all', '--dir', dir],
      { stdio: 'pipe' },
    );
  assert.throws(run, /update-pilot: no start-up check/);
  writeFileSync(
    join(dir, 'update-pilot', 'launch-check.json'),
    JSON.stringify({ brand: 'pilot', version: '0.5.0', sha256: sha, ok: true }),
  );
  assert.match(String(run()), /Release gate: OK for every brand/);
});

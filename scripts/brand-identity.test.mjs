import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { updaterPluginConfig } from '../apps/desktop/scripts/update-config.mjs';
import { applyIdentity, assertAppName, resolveBrandIdentity } from './brand-identity.mjs';
import { feedFromMeta, prepareUpdate } from './publish-updates.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pack = { id: 'pilot', appName: 'DawaTill Pilot', shortName: 'DawaTill' };
// Made-up stand-ins for the values the owner keeps in GitHub Actions secrets.
const REAL = { DAWA_UPDATE_CHANNEL: 'zorblax-co', DAWA_APP_NAME: 'Zorblax Chemists POS' };
const RELEASE = { DAWA_RELEASE_BUILD: '1' };

/** What update.rs does with the compiled-in feed address: the folder before latest.json. */
const channelFromEndpoint = (url) => url.split(/[?#]/)[0].split('/').slice(-2)[0];

test('a pull request build of the pilot brand uses the neutral values', () => {
  assert.deepEqual(resolveBrandIdentity({ brandName: 'pilot', pack, env: {} }), {
    channel: 'pilot',
    appName: 'DawaTill Pilot',
    shortName: 'DawaTill',
    overridden: false,
  });
});

test('FAIL CLOSED: a pilot release build without its real channel and name stops', () => {
  assert.throws(
    () => resolveBrandIdentity({ brandName: 'pilot', pack, env: RELEASE }),
    /release build of the "pilot" brand needs its real update channel and app name.*PILOT_UPDATE_CHANNEL.*PILOT_APP_NAME/s,
  );
  // Half set is never a build, release or not.
  for (const env of [{ DAWA_UPDATE_CHANNEL: 'zorblax-co' }, { DAWA_APP_NAME: 'Zorblax POS' }]) {
    assert.throws(() => resolveBrandIdentity({ brandName: 'pilot', pack, env }), /BOTH/);
    assert.throws(
      () => resolveBrandIdentity({ brandName: 'pilot', pack, env: { ...env, ...RELEASE } }),
      /BOTH/,
    );
  }
  // Never the neutral channel, never a malformed one.
  assert.throws(
    () =>
      resolveBrandIdentity({
        brandName: 'pilot',
        pack,
        env: { ...REAL, DAWA_UPDATE_CHANNEL: 'pilot', ...RELEASE },
      }),
    /cannot be the neutral id/,
  );
  assert.throws(() =>
    resolveBrandIdentity({
      brandName: 'pilot',
      pack,
      env: { ...REAL, DAWA_UPDATE_CHANNEL: 'Zorblax Co', ...RELEASE },
    }),
  );
});

test('a pilot release build with its settings compiles, names and publishes the REAL channel', () => {
  const id = resolveBrandIdentity({ brandName: 'pilot', pack, env: { ...REAL, ...RELEASE } });
  assert.deepEqual(id, {
    channel: 'zorblax-co',
    appName: 'Zorblax Chemists POS',
    shortName: 'DawaTill',
    overridden: true,
  });
  assert.deepEqual(applyIdentity(pack, id), { ...pack, appName: 'Zorblax Chemists POS' });

  // The feed compiled into the app (tauri-run.mjs) ...
  const pub = Buffer.from('untrusted comment: minisign public key: AB12\nRWQabc123\n').toString(
    'base64',
  );
  const cfg = updaterPluginConfig({ channel: id.channel, pubkey: pub });
  const compiled = channelFromEndpoint(cfg.endpoints[0]);
  assert.equal(compiled, 'zorblax-co');

  // ... is the channel the update is prepared, signed (its file name) and published under.
  const dir = mkdtempSync(join(tmpdir(), 'dawa-identity-'));
  const installer = join(dir, 'Zorblax Chemists POS_0.5.0_x64-setup.exe');
  writeFileSync(installer, 'x');
  const meta = prepareUpdate({
    brand: 'pilot',
    channel: id.channel,
    installer,
    version: '0.5.0',
    outDir: join(dir, 'out'),
  });
  assert.equal(meta.brand, 'pilot');
  assert.equal(meta.channel, compiled);
  // update.rs signed_file_matches(channel, version, sig): the signed file must be <channel>-<version>-...
  assert.equal(meta.file, `${compiled}-0.5.0-x64-setup.exe`);
  const feed = feedFromMeta({ meta, signature: 'c2ln', baseUrl: 'https://downloads.dawatill.app' });
  assert.equal(
    feed.platforms['windows-x86_64'].url,
    `https://downloads.dawatill.app/updates/${compiled}/0.5.0/${meta.file}`,
  );
});

test('other brands build with their own pack, and refuse the private settings', () => {
  const def = { id: 'default', appName: 'DawaTill', shortName: 'DawaTill' };
  assert.equal(
    resolveBrandIdentity({ brandName: 'default', pack: def, env: RELEASE }).channel,
    'default',
  );
  assert.throws(
    () => resolveBrandIdentity({ brandName: 'default', pack: def, env: { ...REAL, ...RELEASE } }),
    /only for the pilot brand/,
  );
});

test('an app name must be usable as a Windows product and file name', () => {
  assert.equal(assertAppName('Zorblax Chemists POS'), 'Zorblax Chemists POS');
  for (const bad of ['', ' lead', 'trail ', 'a/b', 'a:b', 'a?b', 'dots.', 'x'.repeat(65)]) {
    assert.throws(() => assertAppName(bad), undefined, bad);
  }
});

test('the workflow check command fails closed the same way', () => {
  const run = (env) =>
    execFileSync(process.execPath, ['scripts/brand-identity.mjs', 'app-name'], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env['PATH'], DAWA_BRAND: 'pilot', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  assert.equal(run({}), 'DawaTill Pilot');
  assert.equal(run({ ...REAL, ...RELEASE }), 'Zorblax Chemists POS');
  assert.throws(() => run(RELEASE), /needs its real update channel/);
});

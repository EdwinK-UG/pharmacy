import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertChannel,
  buildLatestJson,
  feedUrl,
  parsePublicKey,
  updaterPluginConfig,
} from './update-config.mjs';

const b64 = (s) => Buffer.from(s).toString('base64');
const PUB = b64('untrusted comment: minisign public key: AB12\nRWQabc123\n');
const SECRET = b64('untrusted comment: rsign encrypted secret key\nRWRTY0Iy...\n');

test('each brand gets its own feed address', () => {
  assert.equal(
    feedUrl('https://downloads.dawatill.app/', 'titanium'),
    'https://downloads.dawatill.app/updates/titanium/latest.json',
  );
  assert.equal(
    feedUrl('https://downloads.dawatill.app', 'default'),
    'https://downloads.dawatill.app/updates/default/latest.json',
  );
});

test('a bad channel name is refused (no path tricks)', () => {
  for (const bad of ['', 'Ti', '../x', 'a/b', 'a b', '-x']) {
    assert.throws(() => assertChannel(bad), /Bad update channel/, bad);
  }
});

test('no key means no updater section (the build still works)', () => {
  assert.equal(updaterPluginConfig({ channel: 'default', pubkey: '' }), null);
  assert.equal(updaterPluginConfig({ channel: 'default', pubkey: '  \n' }), null);
});

test('a public key gives the brand feed, passive install and https only', () => {
  const cfg = updaterPluginConfig({ channel: 'titanium', pubkey: `${PUB}\n` });
  assert.equal(cfg.pubkey, PUB);
  assert.deepEqual(cfg.endpoints, ['https://downloads.dawatill.app/updates/titanium/latest.json']);
  assert.equal(cfg.windows.installMode, 'passive');
  assert.equal(cfg.dangerousInsecureTransportProtocol, undefined);
});

test('a PRIVATE key is refused everywhere', () => {
  assert.throws(() => parsePublicKey(SECRET), /PRIVATE update key/);
  assert.throws(() => updaterPluginConfig({ channel: 'default', pubkey: SECRET }), /PRIVATE/);
});

test('garbage is not accepted as a key', () => {
  assert.throws(() => parsePublicKey('hello world'), /base64/);
  assert.throws(() => parsePublicKey(b64('just text')), /not a Tauri update public key/);
});

test('plain http is only allowed for a local test feed', () => {
  assert.throws(
    () => updaterPluginConfig({ channel: 'default', pubkey: PUB, baseUrl: 'http://example.com' }),
    /https/,
  );
  const local = updaterPluginConfig({
    channel: 'default',
    pubkey: PUB,
    baseUrl: 'http://127.0.0.1:8099',
  });
  assert.equal(local.dangerousInsecureTransportProtocol, true);
  assert.equal(local.endpoints[0], 'http://127.0.0.1:8099/updates/default/latest.json');
});

test('the feed has the version, notes, signature and address Tauri expects', () => {
  const feed = buildLatestJson({
    version: '0.3.0',
    notes: 'Faster search.',
    pubDate: '2026-12-03T10:00:00.000Z',
    url: 'https://downloads.dawatill.app/updates/default/0.3.0/DawaTill_0.3.0_x64-setup.exe',
    signature: 'SIG==\n',
  });
  assert.equal(feed.version, '0.3.0');
  assert.equal(feed.platforms['windows-x86_64'].signature, 'SIG==');
  assert.throws(() => buildLatestJson({ version: 'v1', url: 'u', signature: 's' }), /Bad version/);
  assert.throws(
    () => buildLatestJson({ version: '1.0.0', url: '', signature: '' }),
    /installer address/,
  );
});

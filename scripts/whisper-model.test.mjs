import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/whisper-model/[[path]].js';
import manifest from '../apps/web/src/voice-sale/whisper-files.json' with { type: 'json' };

const base = 'https://example.com/whisper-model/' + manifest.revision + '/';

test('model route rejects arbitrary files, query strings and uploads before making a request', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('unexpected fetch');
  });
  for (const request of [
    new Request(base + 'unknown.json'),
    new Request(base + 'config.json?extra=1'),
    new Request(base + 'config.json', { method: 'POST', body: 'test' }),
    new Request(base.replace(manifest.revision, 'main') + 'config.json'),
  ]) {
    assert.equal((await onRequest({ request })).status, 404);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('only pinned files are streamed with no caller headers passed upstream', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('sample'));
  let bytes = 0;
  for (const [file, metadata] of Object.entries(manifest.files)) {
    bytes += metadata.bytes;
    assert.match(metadata.sha256, /^[0-9a-f]{64}$/);
    const request = new Request(base + file, { headers: { 'x-test': 'local' } });
    const response = await onRequest({ request });
    assert.equal(await response.text(), 'sample');
    assert.deepEqual(upstream.mock.calls.at(-1).arguments, [
      'https://huggingface.co/Xenova/whisper-medium.en/resolve/' + manifest.revision + '/' + file,
      { redirect: 'follow' },
    ]);
  }
  assert.equal(bytes, 954562154);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALLOWED_HOSTS, findViolations } from './check-dist-no-external-urls.mjs';

test('allowed namespace, documentation and runtime hosts pass', () => {
  const ok = [
    'xmlns="http://www.w3.org/2000/svg"',
    'see https://github.com/Hopding/pdf-lib for details',
    'fetch("https://www.googleapis.com/drive/v3/files")',
    'location.href = "https://accounts.google.com/o/oauth2/v2/auth?x=1"',
    'redirect "http://127.0.0.1:1/dawa-oauth"',
    'const u = `http://${host}/x` and `http://[${ip}]`',
  ].join('\n');
  assert.deepEqual(findViolations(ok), []);
});

test('any host that is not listed fails, whatever it is', () => {
  for (const url of [
    'https://cdn.jsdelivr.net/npm/x',
    'https://fonts.googleapis.com/css2?family=Inter',
    'https://api.some-analytics.io/collect',
    'https://totally-new-cdn.example.org/lib.js',
  ]) {
    const v = findViolations(`import("${url}")`);
    assert.equal(v.length, 1, url);
    assert.match(v[0].reason, /not in the reviewed allowlist/);
  }
});

test('a model or WASM download fails even on an allowed host', () => {
  for (const url of [
    'https://github.com/org/repo/releases/download/v1/model.onnx',
    'https://www.googleapis.com/x/ort.wasm?v=2',
    'http://localhost/ocr.tar',
  ]) {
    const v = findViolations(url);
    assert.equal(v.length, 1, url);
    assert.match(v[0].reason, /served from the app/);
  }
});

test('every allowlist entry says why it is there', () => {
  for (const [host, why] of ALLOWED_HOSTS) assert.ok(why.length > 5, host);
});

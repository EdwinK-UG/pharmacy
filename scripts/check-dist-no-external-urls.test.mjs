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

import {
  checkDeployment,
  findProductionLeaks,
  PAGES_MAX_FILE_BYTES,
  PRODUCTION_FORBIDDEN,
} from './check-dist-no-external-urls.mjs';

const FILES = ['index.html', '_headers', '_redirects', '404.html', 'dawa-build.json', 'sw.js'].map(
  (path) => ({ path, size: 100 }),
);

test('a production build with any test-mode marker is refused', () => {
  assert.deepEqual(findProductionLeaks('const a = 1; render(<App/>)'), []);
  for (const [needle] of PRODUCTION_FORBIDDEN) {
    assert.equal(findProductionLeaks(`x "${needle}" y`).length, 1, needle);
  }
});

test('a deployable build passes, and the expected environment must match', () => {
  const info = { env: 'preview', testMode: true };
  assert.deepEqual(checkDeployment({ files: FILES, info, expectEnv: 'preview' }), []);
  assert.match(checkDeployment({ files: FILES, info, expectEnv: 'production' })[0], /expected/);
  assert.match(
    checkDeployment({
      files: FILES,
      info: { env: 'production', testMode: true },
      expectEnv: null,
    })[0],
    /inconsistent/,
  );
});

test('missing Pages files, an oversize file or no build info are all problems', () => {
  const info = { env: 'production', testMode: false };
  const missing = checkDeployment({ files: FILES.filter((f) => f.path !== '_headers'), info });
  assert.match(missing.join('\n'), /missing _headers/);
  const big = checkDeployment({
    files: [...FILES, { path: 'assets/huge.wasm', size: PAGES_MAX_FILE_BYTES + 1 }],
    info,
  });
  assert.match(big.join('\n'), /25 MiB/);
  assert.match(
    checkDeployment({ files: FILES, info: null }).join('\n'),
    /dawa-build\.json is missing/,
  );
});

import { findUnusedOrtRuntimes } from './check-dist-no-external-urls.mjs';

test('only the CPU onnxruntime build ships, once, in ort/: other runtimes and copies are refused', () => {
  const cpu = [
    'ort/ort-wasm-simd-threaded.wasm',
    'ort/ort-wasm-simd-threaded.mjs',
    'assets/index-abc.js',
    'assets/export-B8y1ufgc.js',
    'assets/sqlite3-k2cTanUO.wasm',
    'models/ppocr-det.onnx',
  ];
  assert.deepEqual(findUnusedOrtRuntimes(cpu), []);
  const unused = [
    // A second, never-loaded copy of the CPU runtime emitted by the bundler.
    'assets/ort-wasm-simd-threaded-B1c2D3e4.wasm',
    'assets/ort-wasm-simd-threaded.jsep-Dt5UNR3U.wasm',
    'ort/ort-wasm-simd-threaded.jsep.wasm',
    'ort/ort-wasm-simd-threaded.jsep.mjs',
    'ort/ort-wasm-simd-threaded.jspi.wasm',
    'ort/ort-wasm-simd-threaded.asyncify.wasm',
    'ort/ort-wasm-simd-threaded.asyncify.mjs',
  ];
  assert.deepEqual(findUnusedOrtRuntimes([...cpu, ...unused]), unused);
});

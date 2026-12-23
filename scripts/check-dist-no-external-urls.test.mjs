import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ALLOWED_HOSTS,
  findStringEvaluation,
  findViolations,
} from './check-dist-no-external-urls.mjs';

test('allowed namespace, documentation and runtime hosts pass', () => {
  const ok = [
    'new Request("https://lan-hub.dawatill.invalid/v1/sync/count-file")',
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

// R5-S14: a socket or a protocol-relative address reaches a host just as https:// does.
test('WebSocket and protocol-relative addresses are checked against the allowlist too', () => {
  for (const [text, host] of [
    ['new WebSocket("wss://relay.some-cdn.io/socket")', 'relay.some-cdn.io'],
    ['new WebSocket("ws://10.0.0.5:9000/x")', '10.0.0.5'],
    ['<script src="//cdn.some-cdn.io/lib.js"></script>', 'cdn.some-cdn.io'],
    ['@import url(//fonts.gstatic.com/s/inter.woff2);', 'fonts.gstatic.com'],
    ['<img src=//tracker.example.org/p.gif>', 'tracker.example.org'],
    ['<img srcset="a.png 1x, //cdn.other-cdn.net/b.png 2x">', 'cdn.other-cdn.net'],
    ['<img srcset="a.png 1x,//cdn.next-cdn.net/b.png 2x">', 'cdn.next-cdn.net'],
    ['.x { background: url( //img.other-cdn.net/f.png) }', 'img.other-cdn.net'],
  ]) {
    const v = findViolations(text);
    assert.equal(v.length, 1, text);
    assert.match(v[0].reason, new RegExp(`"${host.replaceAll('.', '\\.')}"`), text);
  }
  // The same schemes on allowed hosts pass, and a URL is not counted twice.
  assert.deepEqual(
    findViolations(
      [
        'new WebSocket("ws://127.0.0.1:8787/lan")',
        'const ns = "//www.w3.org/2000/svg"',
        'see https://github.com/x/y',
      ].join('\n'),
    ),
    [],
  );
  // A scheme only counts where a word starts: `news://` is not a WebSocket address.
  assert.deepEqual(findViolations('const feed = "news://group.example.org/x"'), []);
  // A model fetched over a protocol-relative address is still a download.
  assert.match(findViolations('fetch("//localhost/ocr.onnx")')[0].reason, /served from the app/);
});

test('comments, empty strings and source-map lines are not taken for addresses', () => {
  const code = [
    '// a comment about //things',
    'a = "//" + b;',
    'x.replace(/^\\/\\//, "")',
    '//# sourceMappingURL=index.js.map',
    'const re = /news:\\/\\/x/',
  ].join('\n');
  assert.deepEqual(findViolations(code), []);
});

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildInfoProblem,
  findUnusedOrtRuntimes,
  needsProductionScan,
} from './check-dist-no-external-urls.mjs';

test('build info: missing or inconsistent is a problem; the scan is skipped only for a test build', () => {
  assert.match(buildInfoProblem(null), /missing or unreadable/);
  assert.match(buildInfoProblem({ env: 'production' }), /inconsistent/);
  assert.match(buildInfoProblem({ env: 'production', testMode: true }), /inconsistent/);
  assert.match(buildInfoProblem({ env: 'staging', testMode: 'true' }), /inconsistent/);
  assert.equal(buildInfoProblem({ env: 'production', testMode: false }), null);
  assert.equal(buildInfoProblem({ env: 'preview', testMode: true }), null);

  assert.equal(needsProductionScan(null), true);
  assert.equal(needsProductionScan({ env: 'production', testMode: false }), true);
  assert.equal(needsProductionScan({ env: 'production', testMode: true }), true);
  assert.equal(needsProductionScan({ env: 'staging', testMode: true }), false);
});

/** Runs the real script on a folder made by the test. */
function runOn(files) {
  const dir = mkdtempSync(join(tmpdir(), 'check-dist-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const script = fileURLToPath(new URL('./check-dist-no-external-urls.mjs', import.meta.url));
    const r = spawnSync(process.execPath, [script, '--dir', dir], { encoding: 'utf8', env: {} });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const PROD = JSON.stringify({ env: 'production', testMode: false });
const PREVIEW = JSON.stringify({ env: 'preview', testMode: true });
const LEAK = `render("${PRODUCTION_FORBIDDEN[0][0]}")`;

test('the plain run (CI, installer) fails a build with no dawa-build.json and still scans it', () => {
  const r = runOn({ 'index.js': LEAK });
  assert.equal(r.status, 1);
  assert.match(r.out, /dawa-build\.json is missing or unreadable/);
  assert.match(r.out, /a PRODUCTION build contains/);
  // Even with nothing to find, no build info is a failure.
  assert.equal(runOn({ 'index.js': 'render()' }).status, 1);
});

test('the plain run: a clean production build passes, a leaking one fails, a test build is not scanned', () => {
  assert.equal(runOn({ 'index.js': 'render()', 'dawa-build.json': PROD }).status, 0);
  const leak = runOn({ 'index.js': LEAK, 'dawa-build.json': PROD });
  assert.equal(leak.status, 1);
  assert.match(leak.out, /test-mode code/);
  assert.equal(runOn({ 'index.js': LEAK, 'dawa-build.json': PREVIEW }).status, 0);
  const wrong = runOn({
    'index.js': LEAK,
    'dawa-build.json': '{"env":"production","testMode":true}',
  });
  assert.equal(wrong.status, 1);
  assert.match(wrong.out, /inconsistent/);
  assert.match(wrong.out, /a PRODUCTION build contains/);
});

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

test('a shipped script that builds code from strings fails (the CSP blocks it)', () => {
  const found = findStringEvaluation([
    { path: 'assets/a.js', text: 'var f=new Function("a","return a")' },
    { path: 'assets/b.js', text: 'invoker=Xe(Function,args).apply(null,x)' },
    { path: 'assets/c.mjs', text: 'const v = eval(src);' },
    { path: 'assets/ok.js', text: 'cv.eval(x); retrieval(y); new FunctionHandle(); evaluate(z)' },
    { path: 'index.html', text: '<script>new Function("x")</script>' },
    { path: 'assets/worker-entry-AbC123.js', text: 'new Function("never started")' },
  ]);
  assert.deepEqual(
    found.map((f) => f.path),
    ['assets/a.js', 'assets/b.js', 'assets/c.mjs'],
  );
});

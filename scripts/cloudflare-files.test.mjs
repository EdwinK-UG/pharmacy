import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/** Parses a Cloudflare `_headers` file into [{ pattern, headers: [[name, value]] }]. */
export function parseHeaders(text) {
  const rules = [];
  let current = null;
  for (const raw of text.split('\n')) {
    if (raw.trim() === '' || raw.trim().startsWith('#')) continue;
    if (!/^\s/.test(raw)) {
      current = { pattern: raw.trim(), headers: [] };
      rules.push(current);
    } else if (current) {
      const i = raw.indexOf(':');
      current.headers.push([raw.slice(0, i).trim().toLowerCase(), raw.slice(i + 1).trim()]);
    }
  }
  return rules;
}

/** A Pages splat (`*`) matches any characters; a pattern without one must match exactly. */
function matches(pattern, path) {
  const re = new RegExp(
    `^${pattern
      .split('*')
      .map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );
  return re.test(path);
}

function headersFor(rules, path) {
  return rules.filter((r) => matches(r.pattern, path)).flatMap((r) => r.headers);
}

const rules = parseHeaders(
  readFileSync(new URL('../apps/web/public/_headers', import.meta.url), 'utf8'),
);
const cache = (path) => headersFor(rules, path).filter(([n]) => n === 'cache-control');

test('_headers stays inside the Pages limits', () => {
  assert.ok(rules.length <= 100);
});

test('every file gets exactly ONE Cache-Control (Pages joins repeated headers with a comma)', () => {
  for (const path of [
    '/',
    '/index.html',
    '/sw.js',
    '/manifest.webmanifest',
    '/dawa-build.json',
    '/404.html',
    '/assets/index-abc123.js',
    '/assets/sqlite3-opfs-async-proxy-xyz.js',
    '/workbox-1a2b3c4d.js',
    '/ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar',
    '/ort/ort-wasm-simd-threaded.wasm',
    '/zxing/reader/zxing_reader.wasm',
  ]) {
    assert.equal(cache(path).length, 1, `${path}: ${JSON.stringify(cache(path))}`);
  }
});

test('the page, the service worker and the manifest are never long-cached', () => {
  for (const path of ['/', '/index.html', '/sw.js', '/manifest.webmanifest', '/dawa-build.json']) {
    assert.equal(cache(path)[0][1], 'no-cache', path);
  }
});

test('hashed assets are cached for a year and immutable; pinned fixed names for a day', () => {
  assert.match(cache('/assets/index-abc123.js')[0][1], /max-age=31536000, immutable/);
  assert.match(cache('/workbox-1a2b3c4d.js')[0][1], /max-age=31536000, immutable/);
  for (const p of ['/ocr-models/x.tar', '/ort/x.wasm', '/zxing/reader/x.wasm']) {
    assert.equal(cache(p)[0][1], 'public, max-age=86400', p);
  }
});

test('security headers apply everywhere, and Content-Type / COOP / COEP are not set', () => {
  const all = headersFor(rules, '/assets/a.js').map(([n]) => n);
  for (const h of ['x-content-type-options', 'referrer-policy', 'x-frame-options']) {
    assert.ok(all.includes(h), h);
  }
  const everything = rules.flatMap((r) => r.headers.map(([n]) => n));
  for (const forbidden of [
    'content-type',
    'cross-origin-opener-policy',
    'cross-origin-embedder-policy',
  ]) {
    assert.ok(!everything.includes(forbidden), forbidden);
  }
});

test("the web app has the desktop app's content security policy (same bundle)", () => {
  const csp = headersFor(rules, '/').filter(([n]) => n === 'content-security-policy');
  assert.equal(csp.length, 1);
  const web = Object.fromEntries(
    csp[0][1].split(';').map((d) => {
      const [name, ...values] = d.trim().split(/\s+/);
      return [name, values];
    }),
  );
  const conf = JSON.parse(
    readFileSync(new URL('../apps/desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
  );
  const desktop = Object.fromEntries(
    conf.app.security.csp.split(';').map((d) => {
      const [name, ...values] = d.trim().split(/\s+/);
      return [name, values];
    }),
  );
  for (const [name, values] of Object.entries(desktop)) {
    const expected = values.filter((v) => !v.startsWith('ipc:') && !v.includes('ipc.localhost'));
    assert.deepEqual(
      web[name]?.filter((v) => !v.includes('reader-staging')),
      expected,
      name,
    );
  }
  assert.ok(!web['script-src'].includes("'unsafe-inline'"));
  assert.ok(!web['script-src'].includes("'unsafe-eval'"));
  assert.deepEqual(web['frame-ancestors'], ["'none'"]);
});

test('there is no catch-all redirect, and a top-level 404.html turns the automatic SPA fallback off', () => {
  const redirects = readFileSync(new URL('../apps/web/public/_redirects', import.meta.url), 'utf8');
  const live = redirects.split('\n').filter((l) => l.trim() && !l.trim().startsWith('#'));
  assert.deepEqual(live, []);
  assert.ok(
    readFileSync(new URL('../apps/web/public/404.html', import.meta.url), 'utf8').includes(
      'Page not found',
    ),
  );
});

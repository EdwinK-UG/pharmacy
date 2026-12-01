#!/usr/bin/env node
/**
 * Checks a DEPLOYED site against what apps/web/public/_headers promises (docs/hosting/CLOUDFLARE.md):
 *
 *   node scripts/verify-deployed-headers.mjs https://dawatill.pages.dev [--expect production|staging|preview]
 *
 * Things that cannot be proven before Cloudflare serves the files: that the service worker and
 * index.html are never long-cached, that hashed assets are immutable, that .wasm and .mjs files
 * have the right MIME type (and no duplicated Content-Type), that a missing file is a real 404, and
 * which environment the site is (dawa-build.json). Run it once after the first deploy of each
 * environment, and again whenever _headers changes.
 */
const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:\/\//.test(a)) ?? '').replace(/\/$/, '');
const expectIdx = args.indexOf('--expect');
const expectEnv = expectIdx >= 0 ? args[expectIdx + 1] : null;
if (!base) {
  console.error(
    'usage: node scripts/verify-deployed-headers.mjs <https://site> [--expect production|staging|preview]',
  );
  process.exit(2);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};
const get = (path, init) => fetch(`${base}${path}`, { redirect: 'manual', ...init });
const header = (r, name) => r.headers.get(name) ?? '';

const home = await get('/');
const html = await home.text();
check('/ is served (200)', home.status === 200, String(home.status));
check(
  '/ is never long-cached',
  header(home, 'cache-control') === 'no-cache',
  header(home, 'cache-control'),
);
check(
  'security headers on /',
  header(home, 'x-content-type-options') === 'nosniff' &&
    header(home, 'x-frame-options') === 'DENY',
);

const sw = await get('/sw.js');
check(
  '/sw.js is never long-cached',
  sw.status === 200 && header(sw, 'cache-control') === 'no-cache',
  header(sw, 'cache-control'),
);
check(
  '/sw.js is JavaScript',
  /javascript/.test(header(sw, 'content-type')),
  header(sw, 'content-type'),
);

const info = await (await get('/dawa-build.json')).json().catch(() => null);
check('/dawa-build.json is readable', info !== null);
if (info && expectEnv)
  check(`environment is ${expectEnv}`, info.env === expectEnv, String(info.env));
if (info)
  console.log(
    `      this site is: ${info.env}${info.label ? ` (${info.label})` : ''}, testMode ${String(info.testMode)}`,
  );

const assetPath = /["'(](\/assets\/[^"')\s]+\.js)/.exec(html)?.[1];
if (assetPath) {
  const a = await get(assetPath);
  check(
    'a hashed asset is immutable',
    /max-age=31536000/.test(header(a, 'cache-control')) &&
      /immutable/.test(header(a, 'cache-control')),
    header(a, 'cache-control'),
  );
} else {
  check('index.html references a hashed /assets/ script', false);
}

for (const path of ['/ort/ort-wasm-simd-threaded.wasm', '/zxing/reader/zxing_reader.wasm']) {
  const r = await get(path);
  const type = header(r, 'content-type');
  check(
    `${path} is application/wasm (exactly once)`,
    r.status === 200 && type === 'application/wasm',
    type,
  );
}
const mjs = await get('/ort/ort-wasm-simd-threaded.mjs');
const mjsType = header(mjs, 'content-type');
check(
  '/ort/*.mjs is JavaScript (exactly once)',
  mjs.status === 200 && /^(text|application)\/javascript(;|$)/.test(mjsType),
  mjsType,
);

const model = await get('/ocr-models/PP-OCRv6_tiny_det_onnx_infer.tar', { method: 'HEAD' });
check('an OCR model is served from the app', model.status === 200, String(model.status));
const missing = await get('/ocr-models/does-not-exist.tar', { method: 'HEAD' });
check(
  'a missing file is a real 404 (not index.html with 200)',
  missing.status === 404,
  String(missing.status),
);

process.exit(results.every(Boolean) ? 0 : 1);

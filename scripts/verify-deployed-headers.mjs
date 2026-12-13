#!/usr/bin/env node
/**
 * Checks a DEPLOYED site against what its _headers file promises (docs/hosting/CLOUDFLARE.md). Two kinds:
 *
 *   THE APP (apps/web/public/_headers), for example https://app.dawatill.app (or the pages.dev address
 *   of the "pharmacy" project):
 *     node scripts/verify-deployed-headers.mjs https://app.dawatill.app [--expect production|staging|preview|demo]
 *
 *   THE MARKETING SITE (apps/site, generated _headers), for example https://dawatill.app:
 *     node scripts/verify-deployed-headers.mjs https://dawatill.app --site
 *
 * Things that cannot be proven before Cloudflare serves the files: that the service worker and
 * index.html are never long-cached, that hashed assets are immutable, that .wasm and .mjs files
 * have the right MIME type (and no duplicated Content-Type), that a missing file is a real 404, and
 * which environment the site is (dawa-build.json). Run it once after the first deploy of each
 * environment, and again whenever _headers changes.
 */
const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:\/\//.test(a)) ?? '').replace(/\/$/, '');
const siteMode = args.includes('--site');
const expectIdx = args.indexOf('--expect');
const expectEnv = expectIdx >= 0 ? args[expectIdx + 1] : null;
if (!base) {
  console.error(
    'usage: node scripts/verify-deployed-headers.mjs <https://host> [--expect production|staging|preview|demo | --site]',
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

if (siteMode) {
  await checkMarketingSite();
  process.exit(results.every(Boolean) ? 0 : 1);
}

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
    header(home, 'x-frame-options') === 'DENY' &&
    /script-src 'self' 'wasm-unsafe-eval';/.test(header(home, 'content-security-policy')),
  header(home, 'content-security-policy'),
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
if (info === null) {
  console.log(
    '      hint: if this host is dawatill.app, it now serves the MARKETING site (use --site); the app lives at app.dawatill.app.',
  );
}
check(
  'the app is not indexed by search engines (X-Robots-Tag: noindex)',
  /noindex/.test(header(home, 'x-robots-tag')),
  header(home, 'x-robots-tag'),
);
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

/** The marketing site: pages, security headers, caching, real 404, and the form endpoint's behaviour. */
async function checkMarketingSite() {
  const home = await get('/');
  const html = await home.text();
  check('/ is served (200)', home.status === 200, String(home.status));
  check(
    '/ is the marketing site, not the app',
    /DawaTill/.test(html) &&
      !/dawa-build/.test(html) &&
      (await get('/dawa-build.json')).status === 404,
  );
  check(
    '/ is revalidated, not long-cached',
    /max-age=0/.test(header(home, 'cache-control')) || header(home, 'cache-control') === 'no-cache',
    header(home, 'cache-control'),
  );
  check(
    'security headers on /',
    header(home, 'x-content-type-options') === 'nosniff' &&
      header(home, 'x-frame-options') === 'DENY' &&
      /frame-ancestors 'none'/.test(header(home, 'content-security-policy')),
  );
  check(
    'the marketing site IS indexable (no noindex)',
    !/noindex/.test(header(home, 'x-robots-tag')),
    header(home, 'x-robots-tag'),
  );
  for (const path of ['/activate/', '/download/', '/privacy/']) {
    const r = await get(path);
    check(`${path} is served (200)`, r.status === 200, String(r.status));
  }
  const asset = /["'(](\/assets\/[^"')\s]+\.css)/.exec(html)?.[1];
  if (asset) {
    const a = await get(asset);
    check(
      'a hashed asset is immutable',
      /max-age=31536000/.test(header(a, 'cache-control')) &&
        /immutable/.test(header(a, 'cache-control')),
      header(a, 'cache-control'),
    );
  } else {
    check('the page references a hashed /assets/ stylesheet', false);
  }
  const missing = await get('/definitely-not-a-page');
  check('a missing page is a real 404', missing.status === 404, String(missing.status));
  const api = await get('/api/activation-request');
  check(
    'GET /api/activation-request is refused (405) and never cached',
    api.status === 405 && /no-store/.test(header(api, 'cache-control')),
    `${String(api.status)} ${header(api, 'cache-control')}`,
  );
  const bad = await get('/api/activation-request', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  check(
    'POST with an empty form is refused (422), not stored',
    bad.status === 422,
    String(bad.status),
  );
}

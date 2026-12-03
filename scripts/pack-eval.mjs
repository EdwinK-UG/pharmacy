#!/usr/bin/env node
/* global window */
// pnpm pack:eval --truth <dir> --images-root <dir> [--shop-catalogue <json>] [--json-out <file>]
//                [--limit N] [--rebuild] [--chromium <path>]
//
// Runs the on-device pack reader (the same PaddleOCR models and extraction the app uses) over photos
// in a headless browser and prints AGGREGATE numbers only: no file name, batch number or product name
// is ever printed or written. Nothing leaves the machine: any request to another host is blocked and
// counted. The truth files and photos are private; this script never copies them anywhere.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  aggregate,
  batchExact,
  batchLenient,
  expiryMonthMatch,
  formatReport,
  loadTruth,
  monthOfRaw,
  productMatches,
} from './pack-eval-lib.mjs';

const repo = resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
const web = join(repo, 'apps/web');
const dist = join(web, 'dist-eval');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.tar': 'application/x-tar',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith('--')) continue;
    const key = k.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) a[key] = true;
    else {
      a[key] = next;
      i++;
    }
  }
  return a;
}

function build() {
  const r = spawnSync('pnpm', ['exec', 'vite', 'build', '-c', 'vite.pack-eval.config.mjs'], {
    cwd: web,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (r.status !== 0) throw new Error('Could not build the evaluation page.');
}

function serve() {
  return new Promise((ok) => {
    const server = createServer((req, res) => {
      const path = decodeURIComponent((req.url ?? '/').split('?')[0]);
      const file = join(dist, path === '/' ? 'pack-eval.html' : path);
      if (!file.startsWith(dist) || !existsSync(file)) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-embedder-policy': 'require-corp',
      });
      res.end(readFileSync(file));
    });
    server.listen(0, '127.0.0.1', () => ok(server));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.truth !== 'string' || typeof args['images-root'] !== 'string') {
    console.error(
      'usage: pnpm pack:eval --truth <dir> --images-root <dir> [--shop-catalogue <json>] [--json-out <file>] [--limit N] [--rebuild]',
    );
    process.exit(2);
  }
  let truth = loadTruth(resolve(args.truth));
  if (args.limit) truth = truth.slice(0, Number(args.limit));
  if (truth.length === 0) {
    console.error('No truth entries found.');
    process.exit(2);
  }
  const imagesRoot = resolve(args['images-root']);
  const shop =
    typeof args['shop-catalogue'] === 'string'
      ? JSON.parse(readFileSync(args['shop-catalogue'], 'utf8'))
      : [];

  if (args.rebuild || !existsSync(join(dist, 'pack-eval.html'))) build();
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const exe = typeof args.chromium === 'string' ? args.chromium : process.env.DAWA_CHROMIUM_PATH;
  const browser = await chromium.launch(exe ? { executablePath: exe } : {});
  const page = await browser.newPage();
  let external = 0;
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (/^(http:\/\/127\.0\.0\.1(:\d+)?\/|data:|blob:)/.test(u)) return route.continue();
    external++;
    return route.abort();
  });
  await page.goto(`${base}/pack-eval.html`);
  await page.waitForFunction(() => window.__DAWA_PACK_EVAL_READY__ === true, null, {
    timeout: 60_000,
  });

  const read = async (file) => {
    const ext = extname(file).toLowerCase();
    const mime = IMAGE_MIME[ext];
    if (!mime) return null;
    const path = resolve(imagesRoot, file);
    if (!path.startsWith(imagesRoot) || !existsSync(path)) return null;
    const b64 = readFileSync(path).toString('base64');
    try {
      return await page.evaluate(([d, m]) => window.__DAWA_PACK_EVAL__.read(d, m), [b64, mime]);
    } catch {
      return null;
    }
  };

  const results = [];
  const photoMs = [];
  let unreadable = 0;
  for (const t of truth) {
    const imgs = t.images ?? [];
    const bySide = (side) => imgs.filter((i) => i.side === side);
    let batchImgs = bySide('batch_expiry');
    if (batchImgs.length === 0)
      batchImgs = imgs.filter((i) => i.side !== 'front' && i.side !== 'barcode');
    if (batchImgs.length === 0) batchImgs = imgs;
    let frontImgs = bySide('front');
    if (frontImgs.length === 0) frontImgs = imgs;

    const cache = new Map();
    const get = async (img) => {
      if (cache.has(img.file)) return cache.get(img.file);
      const t0 = Date.now();
      const r = await read(img.file);
      if (r) photoMs.push(r.ms ?? Date.now() - t0);
      else unreadable++;
      cache.set(img.file, r);
      return r;
    };

    let batchSug = null;
    let expirySug = null;
    for (const img of batchImgs) {
      const r = await get(img);
      if (!r) continue;
      const b = r.fields.batch[0];
      const e = r.fields.expiry[0];
      if (b && (!batchSug || b.confidence > batchSug.confidence)) batchSug = b;
      if (e && (!expirySug || e.confidence > expirySug.confidence)) expirySug = e;
    }

    const lines = [];
    for (const img of frontImgs) {
      const r = await get(img);
      if (r) lines.push(...r.lines);
    }
    let prods = [];
    if (lines.length > 0) {
      prods = await page
        .evaluate(([l, s]) => window.__DAWA_PACK_EVAL__.products(l, s), [lines, shop])
        .catch(() => []);
    }

    const truthMfg = monthOfRaw(t.mfg_raw);
    results.push({
      hasBatchTruth: !!t.batch,
      hasExpiryTruth: !!t.expiry,
      hasProductTruth: !!t.product,
      batchSuggested: !!batchSug,
      batchExact: batchExact(t.batch, batchSug?.value),
      batchLenient: batchLenient(t.batch, batchSug?.value),
      expirySuggested: !!expirySug,
      expiryMonth: expiryMonthMatch(t.expiry, expirySug?.month),
      mfgAsExpiry:
        !!truthMfg &&
        !!expirySug &&
        expirySug.month === truthMfg &&
        truthMfg !== String(t.expiry ?? '').slice(0, 7),
      productTop1: prods[0]
        ? productMatches(t.product, prods[0].brand, prods[0].strengthText)
        : false,
      productTop3: prods
        .slice(0, 3)
        .some((p) => productMatches(t.product, p.brand, p.strengthText)),
      printMethod: t.print_method,
      legibility: t.legibility,
    });
  }
  await browser.close();
  server.close();

  const agg = aggregate(results, photoMs, { unreadable, externalRequests: external });
  console.log(formatReport(agg));
  if (typeof args['json-out'] === 'string')
    writeFileSync(args['json-out'], `${JSON.stringify(agg, null, 2)}\n`);
  process.exit(external > 0 ? 3 : 0);
}

main().catch((e) => {
  console.error(`pack:eval failed: ${e instanceof Error ? e.message : 'unknown error'}`);
  process.exit(1);
});

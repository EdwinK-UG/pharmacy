#!/usr/bin/env node
/**
 * Checks the BUILT site (apps/site/dist) before it is deployed:
 *  - every page loads under the budget (html + css + js, images and video excluded): 200 KB raw
 *  - _headers, robots.txt, sitemap.xml and every page exist; a 404 page exists
 *  - no inline style attributes or inline scripts (the Content-Security-Policy forbids them)
 *  - the only third-party hosts in the pages are the ones the CSP allows: wa.me and (optional) Turnstile
 *  - every local file a page refers to exists
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const BUDGET = 200 * 1024;
const PAGES = [
  'index.html',
  'activate/index.html',
  'activate/received/index.html',
  'download/index.html',
  'privacy/index.html',
  '404.html',
];
const problems = [];
const fail = (m) => problems.push(m);

for (const f of ['_headers', 'robots.txt', 'sitemap.xml', 'favicon.svg', 'theme.js']) {
  if (!existsSync(join(dist, f))) fail(`missing ${f}`);
}

const ALLOWED_HOSTS = new Set([
  'wa.me',
  'challenges.cloudflare.com',
  'www.w3.org',
  'www.sitemaps.org',
]);
const size = (rel) => statSync(join(dist, rel.replace(/^\//, ''))).size;

for (const page of PAGES) {
  const file = join(dist, page);
  if (!existsSync(file)) {
    fail(`missing page ${page}`);
    continue;
  }
  const html = readFileSync(file, 'utf8');
  if (/\sstyle\s*=/.test(html)) fail(`${page}: inline style attribute (blocked by the CSP)`);
  if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(html))
    fail(`${page}: inline script (blocked by the CSP)`);
  if (/\{\{|<!--(?:if|ifnot|include):/.test(html)) fail(`${page}: unfilled template marker`);
  for (const m of html.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)) {
    const host = m[1].toLowerCase();
    if (host === 'dawatill.app' || host.endsWith('.dawatill.app')) continue;
    if (host.endsWith('.example.com') || host === 'placeholder.invalid')
      fail(`${page}: placeholder host ${host}`);
    else if (!ALLOWED_HOSTS.has(host) && !loadedByConfig(host))
      fail(`${page}: unexpected host ${host}`);
  }
  // First-load weight: the page, its stylesheets and scripts.
  let total = Buffer.byteLength(html);
  for (const m of html.matchAll(/(?:href|src)="(\/[^"#?]+\.(?:css|js))"/g)) {
    if (!existsSync(join(dist, m[1]))) fail(`${page}: missing ${m[1]}`);
    else total += size(m[1]);
  }
  // src, srcset (and the preload's imagesrcset): each candidate is "<url> <descriptor>".
  for (const m of html.matchAll(
    /(?:href|src|srcset|imagesrcset)="([^"]*\/(?:img|video)\/[^"]*)"/g,
  )) {
    for (const candidate of m[1].split(',')) {
      const url = candidate.trim().split(/\s+/)[0];
      if (url && !existsSync(join(dist, url))) fail(`${page}: missing ${url}`);
    }
  }
  console.log(`${page.padEnd(32)} ${(total / 1024).toFixed(1)} KB (html+css+js)`);
  if (total > BUDGET)
    fail(
      `${page}: first load ${(total / 1024).toFixed(0)} KB is over the ${String(BUDGET / 1024)} KB budget`,
    );
}

function loadedByConfig(host) {
  // A video or download host the owner configured (https only; the build already filtered it).
  const cfg = readFileSync(join(dist, '_headers'), 'utf8');
  return cfg.includes(host);
}

const headers = existsSync(join(dist, '_headers'))
  ? readFileSync(join(dist, '_headers'), 'utf8')
  : '';
for (const need of [
  'X-Content-Type-Options: nosniff',
  'Content-Security-Policy:',
  "frame-ancestors 'none'",
]) {
  if (!headers.includes(need)) fail(`_headers lacks ${need}`);
}
const files = [];
(function walk(dir) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(p);
  }
})(dist);
const biggest = files.map((p) => [statSync(p).size, p]).sort((a, b) => b[0] - a[0])[0];
if (biggest && biggest[0] > 25 * 1024 * 1024)
  fail(`a file is over the Pages 25 MiB limit: ${biggest[1]}`);

if (problems.length > 0) {
  console.error(`\n[site:check] FAILED:\n - ${problems.join('\n - ')}`);
  process.exit(1);
}
console.log('\n[site:check] OK');

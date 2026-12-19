import { existsSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { extname, join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_HOSTS,
  checkDeployment,
  findProductionLeaks,
  findStringEvaluation,
  findUnusedOrtRuntimes,
  findViolations,
  listFiles,
  needsProductionScan,
  PAGES_MAX_FILE_BYTES,
  PAGES_MAX_FILES,
} from '../../../scripts/check-dist-no-external-urls.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, '../dist');

if (!existsSync(distDir)) {
  console.error(`dist directory not found: ${distDir}`);
  process.exit(1);
}

const allowed = new Map(ALLOWED_HOSTS);
allowed.set(
  'invoice.dawatill.app',
  'placeholder origin for standalone Invoice Reader (ADR-036, src/config.ts)',
);
allowed.set(
  'invoice-staging.dawatill.app',
  'test address of the standalone Invoice Reader (src/config.ts stagingOrigin)',
);

/**
 * `--deploy --expect <env>`: the Cloudflare Pages build (`pnpm cf:build:reader`) also checks the
 * folder is deployable and is the environment it asked for, with the shared checks apps/web uses.
 */
const args = process.argv.slice(2);
const deploy = args.includes('--deploy');
const expectIdx = args.indexOf('--expect');
const expectEnv = expectIdx >= 0 ? (args[expectIdx + 1] ?? null) : null;

const TEXT_EXTS = new Set(['.js', '.mjs', '.html', '.css', '.json', '.webmanifest']);
const files = listFiles(distDir);
const textFiles = [];
const urlViolations = [];

// The free cloud reader's server part (scripts/build-pages-worker.mjs) runs on Cloudflare, never in
// the browser. It alone may name Google's and DeepSeek's model services, and no file may hold a key.
const WORKER = '_worker.js';
const workerAllowed = new Map(allowed);
workerAllowed.set(
  'generativelanguage.googleapis.com',
  'Gemini API, free cloud reader server part only (apps/cloud-reader/src/gemini-provider.ts)',
);
workerAllowed.set(
  'api.deepseek.com',
  'DeepSeek API, free cloud reader server part only (apps/cloud-reader/src/deepseek-provider.ts)',
);
const keyLike = [];

for (const { path } of files) {
  if (!TEXT_EXTS.has(extname(path).toLowerCase())) continue;
  const text = readFileSync(join(distDir, path), 'utf8');
  textFiles.push({ path, text });
  for (const v of findViolations(text, path === WORKER ? workerAllowed : allowed)) {
    urlViolations.push({ path, ...v });
  }
  if (/AIza[0-9A-Za-z_-]{20,}/.test(text) || /\bsk-[0-9A-Za-z]{24,}/.test(text)) keyLike.push(path);
}

const unusedOrt = findUnusedOrtRuntimes(files.map((f) => f.path));
const evalHits = findStringEvaluation(textFiles);
const oversized = files.filter((f) => f.size > PAGES_MAX_FILE_BYTES);

let failed = false;
if (keyLike.length > 0) {
  failed = true;
  console.error('Text shaped like a Google API key found in apps/invoice-reader/dist:');
  for (const p of keyLike) console.error(`  ${p}`);
}
if (urlViolations.length > 0) {
  failed = true;
  console.error('Disallowed external URLs found in apps/invoice-reader/dist:');
  for (const v of urlViolations) console.error(`  ${v.path}: ${v.url} (${v.reason})`);
}
if (unusedOrt.length > 0) {
  failed = true;
  console.error('Unused ONNX Runtime files found in apps/invoice-reader/dist:');
  for (const p of unusedOrt) console.error(`  ${p}`);
}
if (evalHits.length > 0) {
  failed = true;
  console.error('String evaluation (blocked by CSP) found in apps/invoice-reader/dist:');
  for (const h of evalHits) console.error(`  ${h.path}: ${h.hits.join(', ')}`);
}
if (files.length > PAGES_MAX_FILES) {
  failed = true;
  console.error(`File count ${files.length} exceeds Cloudflare Pages limit (${PAGES_MAX_FILES})`);
}
if (oversized.length > 0) {
  failed = true;
  console.error('Files exceeding Cloudflare Pages 25 MiB limit:');
  for (const f of oversized) console.error(`  ${f.path} (${f.size} bytes)`);
}

if (deploy) {
  let info = null;
  try {
    info = JSON.parse(readFileSync(join(distDir, 'dawa-build.json'), 'utf8'));
  } catch {
    info = null;
  }
  const problems = checkDeployment({ files, info, expectEnv });
  for (const required of [WORKER, '_routes.json']) {
    if (!files.some((f) => f.path === required)) {
      problems.push(`missing ${required} (the free cloud reader's server part)`);
    }
  }
  try {
    const routes = JSON.parse(readFileSync(join(distDir, '_routes.json'), 'utf8'));
    if (JSON.stringify(routes.include) !== JSON.stringify(['/api/cloud-read/*'])) {
      problems.push('_routes.json must send only /api/cloud-read/* to the server part');
    }
  } catch {
    // Reported as missing above.
  }
  if (info?.env === 'production') {
    problems.push(
      'this is a production build, and the Invoice Reader has no live site yet: only its test address is deployed',
    );
  }
  if (needsProductionScan(info)) {
    for (const { path, text } of textFiles) {
      for (const leak of findProductionLeaks(text)) {
        problems.push(`${path}: a production build contains "${leak.needle}" (${leak.what})`);
      }
    }
  }
  if (problems.length > 0) {
    failed = true;
    console.error('The Invoice Reader build output is not deployable:');
    for (const p of problems) console.error(`  ${p}`);
  }
}

if (failed) process.exit(1);

// How much a first visit downloads. Mirrors the service worker set-up in vite.config.ts: the app
// files are kept on the first visit; the photo-reading files (models, ONNX Runtime, OCR workers)
// are kept the first time an invoice is read on this device. "Compressed" is a gzip estimate of
// what travels over the network (Cloudflare compresses text files; models and WASM barely shrink).
const OCR_PATTERNS = [
  /^ocr-models\//,
  /^ort\//,
  /^assets\/ocr-extractor/,
  /^assets\/ocr\.worker/,
  /^assets\/ocr-opencv-/,
  /^assets\/worker-entry-/,
  /^assets\/ort/,
];
const SERVER_ONLY = new Set(['_headers', '_redirects', '_routes.json', WORKER, 'dawa-build.json']);
const sum = { app: { raw: 0, gz: 0 }, ocr: { raw: 0, gz: 0 } };
for (const { path, size } of files) {
  if (SERVER_ONLY.has(path)) continue;
  const group = OCR_PATTERNS.some((re) => re.test(path)) ? sum.ocr : sum.app;
  group.raw += size;
  group.gz += gzipSync(readFileSync(join(distDir, path)), { level: 9 }).length;
}
const mb = (n) => `${(n / (1024 * 1024)).toFixed(1)} MB`;
console.log(
  `First visit (app, kept for offline use): ${mb(sum.app.raw)} (about ${mb(sum.app.gz)} compressed)`,
);
console.log(
  `First invoice read on this device (photo-reading files, kept for offline use): ${mb(sum.ocr.raw)} (about ${mb(sum.ocr.gz)} compressed)`,
);
console.log(
  `check:dist OK — scanned ${textFiles.length} text assets (${files.length} total files) in apps/invoice-reader/dist`,
);

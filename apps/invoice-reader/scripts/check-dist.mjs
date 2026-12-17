import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_HOSTS,
  findStringEvaluation,
  findUnusedOrtRuntimes,
  findViolations,
  listFiles,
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

const TEXT_EXTS = new Set(['.js', '.mjs', '.html', '.css', '.json', '.webmanifest']);
const files = listFiles(distDir);
const textFiles = [];
const urlViolations = [];

for (const { path } of files) {
  if (!TEXT_EXTS.has(extname(path).toLowerCase())) continue;
  const text = readFileSync(join(distDir, path), 'utf8');
  textFiles.push({ path, text });
  for (const v of findViolations(text, allowed)) {
    urlViolations.push({ path, ...v });
  }
}

const unusedOrt = findUnusedOrtRuntimes(files.map((f) => f.path));
const evalHits = findStringEvaluation(textFiles);
const oversized = files.filter((f) => f.size > PAGES_MAX_FILE_BYTES);

let failed = false;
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

if (failed) process.exit(1);
console.log(
  `check:dist OK — scanned ${textFiles.length} text assets (${files.length} total files) in apps/invoice-reader/dist`,
);

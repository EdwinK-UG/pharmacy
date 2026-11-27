import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
const distDir = resolve(__dirname, '../apps/web/dist');

const TEXT_EXTS = new Set(['.js', '.mjs', '.html', '.css', '.json', '.webmanifest']);
const FORBIDDEN_PATTERNS = [
  /https?:\/\/paddle-model-ecology\.bj\.bcebos\.com[^\s"'`)]*/gi,
  /https?:\/\/cdn\.jsdelivr\.net[^\s"'`)]*/gi,
  /https?:\/\/unpkg\.com[^\s"'`)]*/gi,
  /https?:\/\/huggingface\.co[^\s"'`)]*/gi,
  /https?:\/\/[^\s"'`)]+\.(?:tar|onnx|wasm)(?:\?[^\s"'`)]*)?/gi,
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      walk(full, out);
    } else if (TEXT_EXTS.has(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

const files = walk(distDir);
const violations = [];

for (const file of files) {
  const content = readFileSync(file, 'utf8');
  for (const re of FORBIDDEN_PATTERNS) {
    const matches = content.match(re);
    if (matches) {
      for (const m of new Set(matches)) {
        violations.push({ file, url: m });
      }
    }
  }
}

if (violations.length > 0) {
  console.error('ERROR: Found forbidden external model/WASM/CDN URLs in apps/web/dist:');
  for (const v of violations) {
    console.error(`  - ${v.file}: ${v.url}`);
  }
  process.exit(1);
}

console.log(
  `[check-dist-no-external-urls] OK — scanned ${files.length} text assets in apps/web/dist, 0 external model/WASM URLs found.`,
);

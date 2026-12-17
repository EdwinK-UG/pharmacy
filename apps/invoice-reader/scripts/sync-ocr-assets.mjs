import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(__dirname, '..');
const repoRoot = resolve(appRoot, '../..');

// Ensure the shared pinned models and ORT CPU runtime are fetched/verified.
execFileSync(process.execPath, [resolve(repoRoot, 'scripts/prepare-ocr-assets.mjs')], {
  stdio: 'inherit',
  cwd: repoRoot,
});

for (const dir of ['ocr-models', 'ort']) {
  const src = resolve(repoRoot, 'apps/web/public', dir);
  const dst = resolve(appRoot, 'public', dir);
  if (!existsSync(src)) {
    throw new Error(`Expected OCR asset directory at ${src}`);
  }
  mkdirSync(dst, { recursive: true });
  cpSync(src, dst, { recursive: true, force: true });
}

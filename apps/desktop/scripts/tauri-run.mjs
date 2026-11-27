import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandPath = resolve(__dirname, '../../../brand', `${brandName}.json`);
const brand = JSON.parse(readFileSync(brandPath, 'utf8'));

const tempDir = mkdtempSync(join(tmpdir(), 'dawa-tauri-brand-'));
const overlayPath = join(tempDir, 'brand.tauri.conf.json');

writeFileSync(
  overlayPath,
  JSON.stringify(
    {
      productName: brand.appName,
      app: {
        windows: [
          {
            title: brand.appName,
          },
        ],
      },
    },
    null,
    2,
  ),
);

const args = process.argv.slice(2);
try {
  const result = spawnSync('pnpm', ['exec', 'tauri', ...args, '--config', overlayPath], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      DAWA_BRAND: brandName,
    },
  });

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

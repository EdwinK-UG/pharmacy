import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandPath = resolve(__dirname, '../../../brand', `${brandName}.json`);
const brand = JSON.parse(readFileSync(brandPath, 'utf8'));

const tauriConfigOverlay = JSON.stringify({
  productName: brand.appName,
  app: {
    windows: [
      {
        title: brand.appName,
      },
    ],
  },
});

const args = process.argv.slice(2);
const result = spawnSync('pnpm', ['exec', 'tauri', ...args, '--config', tauriConfigOverlay], {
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

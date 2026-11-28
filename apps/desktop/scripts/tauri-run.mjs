import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBrandPack } from '../../../packages/licensing/dist/index.js';

/**
 * Runs the Tauri CLI with a brand overlay (PLAN §14.2 "branded builds"): the installer and window
 * take the pack's app name, and `brand/<name>/icon.ico|icon.png` (if present) replace the default
 * icons. The pack is validated first: it must not carry identity fields (those come only from the
 * signed licence).
 *
 * Environment (set by .github/workflows/desktop-windows.yml):
 *   DAWA_BRAND               pack name under brand/<name>.json (default "default")
 *   VITE_LICENCE_PUBKEYS     trusted licence PUBLIC keys for the web bundle (hex, comma separated)
 *   DAWA_LICENCE_PUBKEYS     the same keys, compiled into the Rust binary (the desktop trust root)
 *   DAWA_LICENCE_ID          the client's licence id, embedded in the build for traceability
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandRoot = resolve(__dirname, '../../../brand');
const brandPath = resolve(brandRoot, `${brandName}.json`);
if (!existsSync(brandPath)) {
  console.error(`Brand pack not found: brand/${brandName}.json`);
  process.exit(1);
}
const brand = parseBrandPack(JSON.parse(readFileSync(brandPath, 'utf8')));

const assetDir = resolve(brandRoot, brandName);
const icons = ['icon.ico', 'icon.png'].map((f) => join(assetDir, f)).filter((f) => existsSync(f));

const tempDir = mkdtempSync(join(tmpdir(), 'dawa-tauri-brand-'));
const overlayPath = join(tempDir, 'brand.tauri.conf.json');

writeFileSync(
  overlayPath,
  JSON.stringify(
    {
      productName: brand.appName,
      app: { windows: [{ title: brand.appName }] },
      ...(icons.length > 0 ? { bundle: { icon: icons } } : {}),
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
    env: { ...process.env, DAWA_BRAND: brandName },
  });

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * The desktop app's version lives in four places (the installer, the Rust crate, its lock entry
 * and the workspace package). Windows only upgrades an installed copy when the installer's version
 * is HIGHER, and the "newer than this app" data guard compares schema versions, so a release that
 * forgets to bump the number installs as a no-op or confuses support. `pnpm test:scripts` fails
 * when the four disagree; bump all of them together for each release (RUNBOOK §1.3).
 */
const root = resolve(fileURLToPath(import.meta.url), '../..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

export function readVersions() {
  const cargoToml = read('apps/desktop/src-tauri/Cargo.toml').match(
    /^version\s*=\s*"([^"]+)"/m,
  )?.[1];
  const lock = read('apps/desktop/src-tauri/Cargo.lock').match(
    /name = "dawa-desktop"\s*\nversion = "([^"]+)"/,
  )?.[1];
  return {
    'apps/desktop/package.json': JSON.parse(read('apps/desktop/package.json')).version,
    'apps/desktop/src-tauri/tauri.conf.json': JSON.parse(
      read('apps/desktop/src-tauri/tauri.conf.json'),
    ).version,
    'apps/desktop/src-tauri/Cargo.toml': cargoToml,
    'apps/desktop/src-tauri/Cargo.lock': lock,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const v = readVersions();
  console.log(v);
  process.exit(new Set(Object.values(v)).size === 1 ? 0 : 1);
}

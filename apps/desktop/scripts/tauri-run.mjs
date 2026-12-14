import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBrandPack, windowsSigningConfig } from '../../../packages/licensing/dist/index.js';
import { applyIdentity, resolveBrandIdentity } from '../../../scripts/brand-identity.mjs';
import { buildBrandOverlay } from './brand-overlay.mjs';
import { updaterPluginConfig } from './update-config.mjs';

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
 *   DAWA_SMOKE_DEBUG_PORT    SMOKE BUILD ONLY. Opens WebView2's debug port for the CI smoke test.
 *   DAWA_UPDATE_PUBKEY       OPTIONAL. The PUBLIC update-signing key (the .pub file text). Default: the text
 *                            of apps/desktop/updater/pubkey.txt. With neither, the build has no
 *                            in-app updater (it says so on the Updates screen). Never a private key.
 *   DAWA_UPDATE_BASE_URL     OPTIONAL. Where the update feeds live (default https://downloads.dawatill.app).
 *                            http is accepted only for a local test feed (127.0.0.1 / localhost).
 *   DAWA_LICENCE_ID          the client's licence id, embedded in the build for traceability
 *   DAWA_UPDATE_CHANNEL, DAWA_APP_NAME, DAWA_SHORT_NAME, DAWA_RELEASE_BUILD
 *                            a brand whose real update channel and app name are kept outside the
 *                            repository (scripts/brand-identity.mjs, docs/pilot/BRAND_OVERRIDE.md).
 *                            A release build of that brand without them FAILS (never the neutral one).
 *   DAWA_WINDOWS_CERT_THUMBPRINT  OPTIONAL. Thumbprint of a code-signing certificate already in
 *                            the Windows certificate store: the installer is then signed (M14, Q12).
 *                            Unset: the installer is built unsigned.
 *   DAWA_WINDOWS_TIMESTAMP_URL    OPTIONAL. RFC 3161 timestamp server used only while signing.
 */
const __dirname = dirname(fileURLToPath(import.meta.url));
const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
const brandRoot = resolve(__dirname, '../../../brand');
const brandPath = resolve(brandRoot, `${brandName}.json`);
if (!existsSync(brandPath)) {
  console.error(`Brand pack not found: brand/${brandName}.json`);
  process.exit(1);
}
const pack = parseBrandPack(JSON.parse(readFileSync(brandPath, 'utf8')));
let identity;
try {
  identity = resolveBrandIdentity({ brandName, pack, env: process.env });
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
// The app name, update channel and short name this build carries (the pack's, unless overridden).
const brand = applyIdentity(pack, identity);
console.log(
  identity.overridden
    ? `Brand "${brandName}": its own app name and update channel (from the build settings)`
    : `Brand "${brandName}": the pack's app name and update channel`,
);

const baseConfig = JSON.parse(
  readFileSync(resolve(__dirname, '../src-tauri/tauri.conf.json'), 'utf8'),
);

const assetDir = resolve(brandRoot, brandName);
const icons = ['icon.ico', 'icon.png'].map((f) => join(assetDir, f)).filter((f) => existsSync(f));

const signing = windowsSigningConfig(process.env);
console.log(
  signing
    ? 'Windows code signing: ON (certificate from the store)'
    : 'Windows code signing: OFF (no DAWA_WINDOWS_CERT_THUMBPRINT): unsigned installer',
);

// SMOKE BUILD ONLY: opens WebView2's debug port so the CI smoke test can drive the app. Set by the
// workflow for the throw-away-key build; never for a real-key (shipping) build.
const smokeDebugPort = process.env['DAWA_SMOKE_DEBUG_PORT']?.trim() ?? '';
if (smokeDebugPort) {
  console.warn(
    `SMOKE BUILD: WebView2 remote debugging is ON (port ${smokeDebugPort}). Do not ship this installer.`,
  );
}

// In-app updates: this brand's own feed and the PUBLIC key the app will trust for update files.
const pubkeyFile = resolve(__dirname, '../updater/pubkey.txt');
const updater = updaterPluginConfig({
  channel: identity.channel,
  pubkey:
    process.env['DAWA_UPDATE_PUBKEY']?.trim() ||
    (existsSync(pubkeyFile) ? readFileSync(pubkeyFile, 'utf8') : ''),
  baseUrl: process.env['DAWA_UPDATE_BASE_URL']?.trim() || undefined,
});
console.log(
  updater
    ? `In-app updates: ON (feed ${updater.endpoints[0]})`
    : 'In-app updates: OFF (no update public key yet): this build cannot update itself',
);

const tempDir = mkdtempSync(join(tmpdir(), 'dawa-tauri-brand-'));
const overlayPath = join(tempDir, 'brand.tauri.conf.json');

writeFileSync(
  overlayPath,
  JSON.stringify(
    buildBrandOverlay({
      brand,
      baseConfig,
      icons,
      signingBundle: signing ? signing.bundle : null,
      smokeDebugPort: smokeDebugPort || null,
      updater,
    }),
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

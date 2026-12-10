import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertChannel } from '../apps/desktop/scripts/update-config.mjs';

/**
 * A brand's identity at build time: its in-app update channel and the app name the installer,
 * window and app show (docs/pilot/BRAND_OVERRIDE.md).
 *
 * The repository is neutral (neutral brand naming): the pilot's pack is `brand/pilot.json` with a
 * neutral app name. Its REAL update channel and app name are kept outside the repository, in GitHub
 * Actions secrets that the desktop and publish workflows pass to the build:
 *
 *   DAWA_UPDATE_CHANNEL   the real update channel (feed updates/<channel>/latest.json): the one the
 *                         pilot's installed tills already poll, compiled into the build
 *   DAWA_APP_NAME         the real app name (installer, Windows shortcut, window title, app)
 *   DAWA_SHORT_NAME       OPTIONAL. The short name (the app's side bar); default: the pack's
 *   DAWA_RELEASE_BUILD    "1" for a build that ships (push and manual runs, the publish workflow)
 *
 * FAIL CLOSED: a release build of a brand in PRIVATE_IDENTITY_BRANDS without its overrides is an
 * error. It must never fall back to the neutral channel: the pilot's tills poll the real one and
 * would never be offered that build. A pull request check builds with the neutral values.
 */

/** Brand packs whose real app name and update channel are kept outside the repository. */
export const PRIVATE_IDENTITY_BRANDS = new Set(['pilot']);

const BAD_NAME_CHARS = /[<>:"/\\|?*\p{Cc}]/u;

/** An app name becomes the Windows product name: the installer file and folder are named after it. */
export function assertAppName(name, what = 'app name') {
  if (typeof name !== 'string' || name.trim() !== name || name.length < 1 || name.length > 64) {
    throw new Error(`The ${what} must be 1 to 64 characters with no leading or trailing space.`);
  }
  if (BAD_NAME_CHARS.test(name) || /[.]$/.test(name)) {
    throw new Error(`The ${what} cannot contain < > : " / \\ | ? * or end with a dot.`);
  }
  return name;
}

/**
 * The identity to build `brandName` (its parsed pack `pack`) with, from the environment.
 * Returns { channel, appName, shortName, overridden }.
 */
export function resolveBrandIdentity({ brandName, pack, env = process.env }) {
  const channel = env['DAWA_UPDATE_CHANNEL']?.trim() ?? '';
  const appName = env['DAWA_APP_NAME']?.trim() ?? '';
  const shortName = env['DAWA_SHORT_NAME']?.trim() ?? '';
  const release = env['DAWA_RELEASE_BUILD']?.trim() === '1';
  const neutral = {
    channel: assertChannel(brandName),
    appName: pack.appName,
    shortName: pack.shortName,
    overridden: false,
  };

  if (!PRIVATE_IDENTITY_BRANDS.has(brandName)) {
    if (channel || appName || shortName) {
      throw new Error(
        `DAWA_UPDATE_CHANNEL / DAWA_APP_NAME / DAWA_SHORT_NAME are only for the ${[...PRIVATE_IDENTITY_BRANDS].join(', ')} brand, not "${brandName}". Nothing was built.`,
      );
    }
    return neutral;
  }
  if (!channel && !appName && !shortName) {
    if (release) {
      throw new Error(
        `A release build of the "${brandName}" brand needs its real update channel and app name ` +
          '(GitHub Actions secrets PILOT_UPDATE_CHANNEL and PILOT_APP_NAME, see ' +
          'docs/pilot/BRAND_OVERRIDE.md). Without them the installed tills would never be offered ' +
          'this build. Nothing was built.',
      );
    }
    return neutral;
  }
  if (!channel || !appName) {
    throw new Error(
      `The "${brandName}" brand needs BOTH its real update channel and its real app name ` +
        '(PILOT_UPDATE_CHANNEL and PILOT_APP_NAME): one of them is empty. Nothing was built.',
    );
  }
  assertChannel(channel);
  if (channel === brandName) {
    throw new Error(
      `The real update channel cannot be the neutral id "${brandName}": the installed tills poll ` +
        'their own channel. Nothing was built.',
    );
  }
  assertAppName(appName);
  if (shortName) assertAppName(shortName, 'short name');
  return { channel, appName, shortName: shortName || pack.shortName, overridden: true };
}

/** The pack with the identity applied (what the build bundles). */
export function applyIdentity(pack, identity) {
  return { ...pack, appName: identity.appName, shortName: identity.shortName };
}

/**
 *   node scripts/brand-identity.mjs channel|app-name   prints the value for DAWA_BRAND (default
 *       "default") under the current environment; fails as the build would (workflow checks).
 */
function main(args) {
  const field = args[0];
  if (field !== 'channel' && field !== 'app-name') {
    throw new Error('usage: brand-identity.mjs channel|app-name');
  }
  const brandName = process.env['DAWA_BRAND']?.trim() || 'default';
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const pack = JSON.parse(readFileSync(resolve(root, 'brand', `${brandName}.json`), 'utf8'));
  const id = resolveBrandIdentity({ brandName, pack, env: process.env });
  console.log(field === 'channel' ? id.channel : id.appName);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`[brand-identity] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

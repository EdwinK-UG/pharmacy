/**
 * Which environment is this web build for? (ADR-016, docs/hosting/CLOUDFLARE.md)
 *
 *   production  the default branch. Trusts ONLY the real vendor key(s) in LICENCE_PUBLIC_KEYS.
 *               This is also what every build outside Cloudflare is, so `pnpm build`, CI and the
 *               desktop installer behave exactly as before.
 *   staging     the dev/phase-1 branch.   } TEST builds: the built-in test licence, a "TEST BUILD"
 *   preview     any other branch or PR.   } banner, and a TEST stamp on every document.
 *
 * Selection, in order:
 *   1. `DAWA_ENV` (production | staging | preview), when set explicitly.
 *   2. On Cloudflare Pages (`CF_PAGES=1`), from `CF_PAGES_BRANCH`: DAWA_PRODUCTION_BRANCH is
 *      production, DAWA_STAGING_BRANCH is staging, anything else is preview.
 *   3. Everywhere else: production.
 *
 * Guard rails (they throw, so the build fails rather than ships a wrong build):
 *   - on Cloudflare, the production branch can only be built as production, and no other branch
 *     can be built as production (a mistyped DAWA_ENV cannot put a TEST build on the live URL,
 *     or a real-key build on a preview);
 *   - a production build refuses the TEST public key in its key list.
 */
import { TEST_PUBLIC_KEY_HEX } from '../packages/licensing/dist/index.js';

export const DEFAULT_PRODUCTION_BRANCH = 'claude/nice-rubin-dz8yqk';
export const DEFAULT_STAGING_BRANCH = 'dev/phase-1';
export const ENV_NAMES = ['production', 'staging', 'preview'];

const HEX64 = /^[0-9a-f]{64}$/;

/** Parses a comma / whitespace separated list of 64-hex public keys; invalid entries throw. */
export function parseKeyList(text) {
  const out = [];
  for (const raw of (text ?? '').split(/[\s,]+/)) {
    const k = raw.trim().toLowerCase();
    if (!k) continue;
    if (!HEX64.test(k)) {
      throw new Error(
        `A licence public key must be 64 lowercase hex characters (got "${raw.slice(0, 12)}…")`,
      );
    }
    if (!out.includes(k)) out.push(k);
  }
  return out;
}

/**
 * Is this a build for Cloudflare Pages? (Its limits differ from the desktop installer: no file
 * over 25 MiB.) True on Cloudflare itself, or when `DAWA_PAGES_BUILD=1` (`pnpm cf:build` locally).
 */
export function isPagesBuild(env) {
  return env['CF_PAGES'] === '1' || env['DAWA_PAGES_BUILD'] === '1';
}

/**
 * @param {Record<string, string | undefined>} env  process.env
 * @returns {{ name: 'production'|'staging'|'preview', testMode: boolean, onCloudflare: boolean,
 *   branch: string|null, commit: string|null, licenceKeys: string[], label: string|null,
 *   warnings: string[] }}
 */
export function resolveBuildEnv(env) {
  const onCloudflare = env['CF_PAGES'] === '1';
  const branch = onCloudflare ? (env['CF_PAGES_BRANCH']?.trim() ?? '') : null;
  if (onCloudflare && !branch) {
    throw new Error(
      'CF_PAGES=1 but CF_PAGES_BRANCH is empty: cannot tell which environment this is',
    );
  }
  const productionBranch = env['DAWA_PRODUCTION_BRANCH']?.trim() || DEFAULT_PRODUCTION_BRANCH;
  const stagingBranch = env['DAWA_STAGING_BRANCH']?.trim() || DEFAULT_STAGING_BRANCH;

  const explicit = env['DAWA_ENV']?.trim().toLowerCase() || null;
  if (explicit && !ENV_NAMES.includes(explicit)) {
    throw new Error(`DAWA_ENV must be one of ${ENV_NAMES.join(', ')} (got "${explicit}")`);
  }

  let name;
  if (onCloudflare) {
    const derived =
      branch === productionBranch ? 'production' : branch === stagingBranch ? 'staging' : 'preview';
    if (explicit && explicit !== derived) {
      if (derived === 'production' || explicit === 'production') {
        throw new Error(
          `DAWA_ENV=${explicit} contradicts the branch "${branch}" (that is a ${derived} branch). ` +
            `Remove DAWA_ENV, or fix DAWA_PRODUCTION_BRANCH (now "${productionBranch}").`,
        );
      }
    }
    name = explicit ?? derived;
  } else {
    name = explicit ?? 'production';
  }

  const testMode = name !== 'production';
  const warnings = [];
  let licenceKeys = [];
  if (testMode) {
    // A test build trusts the built-in test key only: the real keys are never mixed with it.
    licenceKeys = [TEST_PUBLIC_KEY_HEX];
  } else {
    licenceKeys = parseKeyList(env['LICENCE_PUBLIC_KEYS'] || env['VITE_LICENCE_PUBKEYS']);
    if (licenceKeys.includes(TEST_PUBLIC_KEY_HEX)) {
      throw new Error(
        'The licence public key list of a PRODUCTION build contains the TEST key. Remove it.',
      );
    }
    if (licenceKeys.length === 0) {
      warnings.push(
        'No LICENCE_PUBLIC_KEYS: this production build trusts no licence, so it cannot sell. ' +
          'Set LICENCE_PUBLIC_KEYS to the vendor public key (hex) in the Pages project.',
      );
    }
  }
  const commit = env['CF_PAGES_COMMIT_SHA']?.slice(0, 7) || null;
  const label = testMode
    ? [name, branch, commit].filter((p) => p !== null && p !== '').join(' · ')
    : null;
  return { name, testMode, onCloudflare, branch, commit, licenceKeys, label, warnings };
}

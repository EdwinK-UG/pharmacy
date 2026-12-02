/**
 * Which environment is this web build for? (ADR-016, docs/hosting/CLOUDFLARE.md)
 *
 *   demo        the public demo (demo.dawatill.app). Only ever chosen by an explicit DAWA_ENV=demo: never
 *               derived from a branch. It reuses the built-in test licence path but is marked DEMO
 *               (banner, "DEMO, NOT A REAL RECEIPT" on every document) and holds NO real key.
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
 *   - FAIL CLOSED: on Cloudflare a build that resolves to staging or preview REFUSES to build if
 *     LICENCE_PUBLIC_KEYS (or VITE_LICENCE_PUBKEYS) is set. Those keys exist only in the Pages
 *     project's Production variables, so seeing them means this is meant to be production: a
 *     renamed production branch with no DAWA_PRODUCTION_BRANCH can never ship a TEST build to the
 *     live URL (the build fails, and Pages keeps the last good site). The owner guide also sets
 *     DAWA_ENV=production in the Production variables only, so production never depends on the
 *     branch-name match alone: if the branch and DAWA_ENV disagree the build fails.
 *   - a production build refuses the TEST public key in its key list.
 *   - a DEMO build refuses to build if ANY real licence key is set (LICENCE_PUBLIC_KEYS or
 *     VITE_LICENCE_PUBKEYS), anywhere, and on Cloudflare also if DAWA_PRODUCTION_BRANCH is set (that
 *     marks the real app project, never the demo project). The demo project holds neither.
 *     The built page adds a second, run-time guard: it refuses to run on dawatill.app or
 *     app.dawatill.app, and a non-demo build refuses to run on demo.dawatill.app (host-guard.ts).
 */
import { TEST_PUBLIC_KEY_HEX } from '../packages/licensing/dist/index.js';

export const DEFAULT_PRODUCTION_BRANCH = 'claude/nice-rubin-dz8yqk';
export const DEFAULT_STAGING_BRANCH = 'dev/phase-1';
export const ENV_NAMES = ['production', 'staging', 'preview'];
/** Chosen only by an explicit DAWA_ENV=demo (never derived from a branch). */
export const DEMO_ENV = 'demo';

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
  if (productionBranch === stagingBranch) {
    throw new Error(
      `DAWA_PRODUCTION_BRANCH and DAWA_STAGING_BRANCH are both "${productionBranch}": a branch ` +
        'cannot be both. The staging project must not set DAWA_PRODUCTION_BRANCH at all.',
    );
  }
  /** The advice for the staging branch differs: its own Pages project calls it "production". */
  const stagingNote = (b) =>
    `"${b}" is the STAGING branch. If this is the separate staging project ` +
    '(docs/hosting/CLOUDFLARE.md step 9), delete DAWA_ENV, LICENCE_PUBLIC_KEYS and ' +
    'DAWA_PRODUCTION_BRANCH from its variables (even from its "Production" list): staging never ' +
    'holds the real key. Do NOT set DAWA_PRODUCTION_BRANCH to this branch.';

  const explicit = env['DAWA_ENV']?.trim().toLowerCase() || null;
  if (explicit && !ENV_NAMES.includes(explicit) && explicit !== DEMO_ENV) {
    throw new Error(
      `DAWA_ENV must be one of ${[...ENV_NAMES, DEMO_ENV].join(', ')} (got "${explicit}")`,
    );
  }

  if (explicit === DEMO_ENV) {
    const realKeys = (env['LICENCE_PUBLIC_KEYS'] || env['VITE_LICENCE_PUBKEYS'] || '').trim();
    if (realKeys !== '') {
      throw new Error(
        'A DEMO build must never hold real licence keys, but LICENCE_PUBLIC_KEYS (or ' +
          'VITE_LICENCE_PUBKEYS) is set. Real keys belong to the PRODUCTION project only. If this is ' +
          'the real app project, remove DAWA_ENV=demo from it; if it is the demo project, delete the keys.',
      );
    }
    if (onCloudflare && env['DAWA_PRODUCTION_BRANCH']?.trim()) {
      throw new Error(
        'DAWA_ENV=demo but DAWA_PRODUCTION_BRANCH is set: that variable marks the real app project. ' +
          'The demo project sets only NODE_VERSION, PNPM_VERSION and DAWA_ENV=demo ' +
          '(docs/hosting/CLOUDFLARE.md, "Demo site"). Refusing to build.',
      );
    }
    const commit = env['CF_PAGES_COMMIT_SHA']?.slice(0, 7) || null;
    return {
      name: 'demo',
      testMode: true,
      demo: true,
      onCloudflare,
      branch,
      commit,
      // The built-in test key only: the demo can never accept a real licence.
      licenceKeys: [TEST_PUBLIC_KEY_HEX],
      label: ['demo', branch, commit].filter((p) => p !== null && p !== '').join(' · '),
      warnings: [],
    };
  }

  let name;
  if (onCloudflare) {
    const derived =
      branch === productionBranch ? 'production' : branch === stagingBranch ? 'staging' : 'preview';
    if (explicit && explicit !== derived) {
      if (derived === 'production' || explicit === 'production') {
        if (branch === stagingBranch) {
          throw new Error(`DAWA_ENV=${explicit} contradicts the branch. ${stagingNote(branch)}`);
        }
        throw new Error(
          `DAWA_ENV=${explicit} contradicts the branch "${branch}" (that is a ${derived} branch: ` +
            `DAWA_PRODUCTION_BRANCH is "${productionBranch}", DAWA_STAGING_BRANCH is "${stagingBranch}"). ` +
            `If "${branch}" really is the production branch, set DAWA_PRODUCTION_BRANCH=${branch} ` +
            `in the Pages project; otherwise remove DAWA_ENV from this environment's variables.`,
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
    const realKeys = (env['LICENCE_PUBLIC_KEYS'] || env['VITE_LICENCE_PUBKEYS'] || '').trim();
    if (onCloudflare && realKeys !== '') {
      if (branch === stagingBranch) {
        throw new Error(`Real licence keys (LICENCE_PUBLIC_KEYS) are set. ${stagingNote(branch)}`);
      }
      throw new Error(
        `This build resolved to "${name}" (branch "${branch}") but real licence keys ` +
          '(LICENCE_PUBLIC_KEYS) are set, and they belong to PRODUCTION only. If this branch is ' +
          `the production branch, set DAWA_PRODUCTION_BRANCH=${branch} in the Pages project; ` +
          'otherwise delete LICENCE_PUBLIC_KEYS from the Preview variables. Refusing to build ' +
          'so a TEST build cannot reach the live address.',
      );
    }
    // A test build trusts the built-in test key only: the real keys are never mixed with it.
    licenceKeys = [TEST_PUBLIC_KEY_HEX];
  } else {
    licenceKeys = parseKeyList(env['LICENCE_PUBLIC_KEYS'] || env['VITE_LICENCE_PUBKEYS']);
    if (licenceKeys.includes(TEST_PUBLIC_KEY_HEX)) {
      throw new Error(
        'The licence public key list of a PRODUCTION build contains the TEST key. Remove it.',
      );
    }
    if (onCloudflare && explicit !== 'production') {
      warnings.push(
        'DAWA_ENV is not set to "production" in the Production variables: set it, so production ' +
          'never depends on the branch name alone (docs/hosting/CLOUDFLARE.md step 3).',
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
  return {
    name,
    testMode,
    demo: false,
    onCloudflare,
    branch,
    commit,
    licenceKeys,
    label,
    warnings,
  };
}

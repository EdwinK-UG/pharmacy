import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TEST_PUBLIC_KEY_HEX } from '../packages/licensing/dist/index.js';
import { resolveBuildEnv } from './build-env.mjs';

const REAL = 'ab'.repeat(32);
const cf = (branch, extra = {}) => ({ CF_PAGES: '1', CF_PAGES_BRANCH: branch, ...extra });

test('outside Cloudflare a build is production and trusts only the supplied keys (unchanged behaviour)', () => {
  const e = resolveBuildEnv({ VITE_LICENCE_PUBKEYS: REAL });
  assert.equal(e.name, 'production');
  assert.equal(e.testMode, false);
  assert.deepEqual(e.licenceKeys, [REAL]);
  assert.equal(e.label, null);
});

test('production on Cloudflare: the default branch, real key from LICENCE_PUBLIC_KEYS', () => {
  const e = resolveBuildEnv(
    cf('claude/nice-rubin-dz8yqk', {
      DAWA_ENV: 'production',
      LICENCE_PUBLIC_KEYS: `${REAL}, ${REAL}`,
    }),
  );
  assert.equal(e.name, 'production');
  assert.equal(e.testMode, false);
  assert.deepEqual(e.licenceKeys, [REAL]);
  assert.deepEqual(e.warnings, []);
});

test('production without a key warns (it cannot sell) but builds', () => {
  const e = resolveBuildEnv(cf('claude/nice-rubin-dz8yqk', { DAWA_ENV: 'production' }));
  assert.equal(e.licenceKeys.length, 0);
  assert.match(e.warnings[0], /cannot sell/);
});

test('production on Cloudflare without DAWA_ENV=production still builds, with a warning', () => {
  const e = resolveBuildEnv(cf('claude/nice-rubin-dz8yqk', { LICENCE_PUBLIC_KEYS: REAL }));
  assert.equal(e.name, 'production');
  assert.match(e.warnings.join('\n'), /DAWA_ENV is not set to "production"/);
});

test('FAIL CLOSED: a renamed production branch with no DAWA_PRODUCTION_BRANCH cannot ship a TEST build', () => {
  // The owner renamed the Pages production branch to "main" and forgot DAWA_PRODUCTION_BRANCH.
  // The Production variables carry the real key, so a test-mode resolution must refuse to build.
  assert.throws(
    () => resolveBuildEnv(cf('main', { LICENCE_PUBLIC_KEYS: REAL })),
    /belong to PRODUCTION only[\s\S]*DAWA_PRODUCTION_BRANCH=main/,
  );
  assert.throws(
    () => resolveBuildEnv(cf('main', { VITE_LICENCE_PUBKEYS: REAL })),
    /PRODUCTION only/,
  );
  // With DAWA_ENV=production set in the Production variables the build fails the other way round.
  assert.throws(
    () => resolveBuildEnv(cf('main', { DAWA_ENV: 'production', LICENCE_PUBLIC_KEYS: REAL })),
    /contradicts the branch "main"[\s\S]*set DAWA_PRODUCTION_BRANCH=main/,
  );
  // Fixed properly, it is production.
  const ok = resolveBuildEnv(
    cf('main', {
      DAWA_ENV: 'production',
      DAWA_PRODUCTION_BRANCH: 'main',
      LICENCE_PUBLIC_KEYS: REAL,
    }),
  );
  assert.equal(ok.name, 'production');
  assert.deepEqual(ok.warnings, []);
});

test('real keys on a staging or preview build on Cloudflare always fail the build', () => {
  assert.throws(
    () => resolveBuildEnv(cf('feature/x', { LICENCE_PUBLIC_KEYS: REAL })),
    /PRODUCTION only/,
  );
  assert.throws(
    () => resolveBuildEnv(cf('dev/phase-1', { LICENCE_PUBLIC_KEYS: REAL })),
    /STAGING branch/,
  );
  // Blank values (an empty variable) are not "set".
  assert.equal(resolveBuildEnv(cf('feature/x', { LICENCE_PUBLIC_KEYS: '  ' })).name, 'preview');
  // Outside Cloudflare (a local test build) the keys are simply ignored, as before.
  assert.equal(resolveBuildEnv({ DAWA_ENV: 'preview', VITE_LICENCE_PUBKEYS: REAL }).testMode, true);
});

test('staging is dev/phase-1, preview is anything else; both are test builds with ONLY the test key', () => {
  const s = resolveBuildEnv(cf('dev/phase-1', { CF_PAGES_COMMIT_SHA: 'abcdef0123' }));
  assert.equal(s.name, 'staging');
  assert.equal(s.testMode, true);
  assert.deepEqual(s.licenceKeys, [TEST_PUBLIC_KEY_HEX]);
  assert.equal(s.label, 'staging · dev/phase-1 · abcdef0');
  for (const b of ['dev/h1-cloudflare-hosting', 'feature/x', 'main', 'pull/12']) {
    const p = resolveBuildEnv(cf(b));
    assert.equal(p.name, 'preview');
    assert.equal(p.testMode, true);
    assert.deepEqual(p.licenceKeys, [TEST_PUBLIC_KEY_HEX]);
  }
});

test('the branch names are configurable', () => {
  const e = resolveBuildEnv(
    cf('main', { DAWA_PRODUCTION_BRANCH: 'main', DAWA_STAGING_BRANCH: 'develop' }),
  );
  assert.equal(e.name, 'production');
  assert.equal(
    resolveBuildEnv(
      cf('develop', { DAWA_PRODUCTION_BRANCH: 'main', DAWA_STAGING_BRANCH: 'develop' }),
    ).name,
    'staging',
  );
});

test('a mistyped DAWA_ENV can never put a TEST build on production, or a production build on a preview', () => {
  assert.throws(
    () => resolveBuildEnv(cf('claude/nice-rubin-dz8yqk', { DAWA_ENV: 'staging' })),
    /contradicts/,
  );
  assert.throws(() => resolveBuildEnv(cf('feature/x', { DAWA_ENV: 'production' })), /contradicts/);
  assert.throws(
    () => resolveBuildEnv(cf('dev/phase-1', { DAWA_ENV: 'production' })),
    /contradicts/,
  );
  // staging <-> preview is harmless and allowed
  assert.equal(resolveBuildEnv(cf('feature/x', { DAWA_ENV: 'staging' })).name, 'staging');
  assert.throws(() => resolveBuildEnv({ DAWA_ENV: 'prod' }), /DAWA_ENV must be one of/);
});

test('a production build refuses the TEST key in its key list', () => {
  assert.throws(
    () => resolveBuildEnv({ LICENCE_PUBLIC_KEYS: `${REAL},${TEST_PUBLIC_KEY_HEX}` }),
    /contains the TEST key/,
  );
  assert.throws(() => resolveBuildEnv({ VITE_LICENCE_PUBKEYS: TEST_PUBLIC_KEY_HEX }), /TEST key/);
});

test('malformed keys fail the build instead of being silently dropped', () => {
  assert.throws(() => resolveBuildEnv({ LICENCE_PUBLIC_KEYS: 'not-a-key' }), /64 lowercase hex/);
});

test('Cloudflare without a branch name cannot be classified', () => {
  assert.throws(() => resolveBuildEnv({ CF_PAGES: '1' }), /CF_PAGES_BRANCH/);
});

test('the separate staging project (its Pages "production branch" is dev/phase-1) never turns into a real-key build', () => {
  // An owner who copies the production variables into the staging project is stopped, and the
  // message says to DELETE them, never to set DAWA_PRODUCTION_BRANCH=dev/phase-1.
  for (const vars of [
    { DAWA_ENV: 'production' },
    { LICENCE_PUBLIC_KEYS: REAL },
    { DAWA_ENV: 'production', LICENCE_PUBLIC_KEYS: REAL },
  ]) {
    assert.throws(
      () => resolveBuildEnv(cf('dev/phase-1', vars)),
      (e) =>
        /STAGING branch/.test(e.message) &&
        /delete DAWA_ENV, LICENCE_PUBLIC_KEYS and DAWA_PRODUCTION_BRANCH/.test(e.message) &&
        !/set DAWA_PRODUCTION_BRANCH=dev\/phase-1/.test(e.message),
      JSON.stringify(vars),
    );
  }
  // Making the staging branch the production branch is refused outright.
  assert.throws(
    () =>
      resolveBuildEnv(
        cf('dev/phase-1', { DAWA_PRODUCTION_BRANCH: 'dev/phase-1', DAWA_ENV: 'production' }),
      ),
    /cannot be both/,
  );
  // The staging project with no real variables builds as staging.
  const ok = resolveBuildEnv(cf('dev/phase-1'));
  assert.equal(ok.name, 'staging');
  assert.deepEqual(ok.licenceKeys, [TEST_PUBLIC_KEY_HEX]);
});

// ---- DEMO build (S2) -------------------------------------------------------------------------

test('DAWA_ENV=demo is a test-licence build marked demo, from any branch, trusting only the test key', () => {
  for (const env of [
    { DAWA_ENV: 'demo' },
    cf('claude/nice-rubin-dz8yqk', { DAWA_ENV: 'demo' }),
    cf('dev/phase-1', { DAWA_ENV: 'demo' }),
    cf('some/feature', { DAWA_ENV: 'demo', CF_PAGES_COMMIT_SHA: 'abcdef1234' }),
  ]) {
    const e = resolveBuildEnv(env);
    assert.equal(e.name, 'demo');
    assert.equal(e.demo, true);
    assert.equal(e.testMode, true);
    assert.deepEqual(e.licenceKeys, [TEST_PUBLIC_KEY_HEX]);
    assert.match(e.label, /^demo/);
  }
});

test('a demo is never derived: no other environment is demo, and none is flagged demo', () => {
  for (const env of [
    {},
    cf('claude/nice-rubin-dz8yqk', { DAWA_ENV: 'production' }),
    cf('dev/phase-1'),
    cf('feature/x'),
  ]) {
    const e = resolveBuildEnv(env);
    assert.notEqual(e.name, 'demo');
    assert.equal(e.demo, false);
  }
});

test('a DEMO build refuses to build with ANY real licence key, on Cloudflare or not', () => {
  for (const keys of [{ LICENCE_PUBLIC_KEYS: REAL }, { VITE_LICENCE_PUBKEYS: REAL }]) {
    assert.throws(
      () => resolveBuildEnv({ DAWA_ENV: 'demo', ...keys }),
      /DEMO build must never hold real licence keys/,
    );
    assert.throws(
      () => resolveBuildEnv(cf('claude/nice-rubin-dz8yqk', { DAWA_ENV: 'demo', ...keys })),
      /DEMO build must never hold real licence keys/,
    );
  }
});

test('a DEMO build refuses to build in a project that marks itself as the real app (DAWA_PRODUCTION_BRANCH)', () => {
  assert.throws(
    () =>
      resolveBuildEnv(
        cf('claude/nice-rubin-dz8yqk', {
          DAWA_ENV: 'demo',
          DAWA_PRODUCTION_BRANCH: 'claude/nice-rubin-dz8yqk',
        }),
      ),
    /marks the real app project/,
  );
});

test('the real app project cannot be turned into a demo by a mistyped DAWA_ENV: its keys stop the build', () => {
  // The production project always holds LICENCE_PUBLIC_KEYS in its Production variables.
  assert.throws(
    () =>
      resolveBuildEnv(
        cf('claude/nice-rubin-dz8yqk', {
          DAWA_ENV: 'demo',
          LICENCE_PUBLIC_KEYS: REAL,
          DAWA_PRODUCTION_BRANCH: 'claude/nice-rubin-dz8yqk',
        }),
      ),
    /DEMO build/,
  );
});

test('an unknown DAWA_ENV still fails and names demo as valid', () => {
  assert.throws(() => resolveBuildEnv({ DAWA_ENV: 'qa' }), /production, staging, preview, demo/);
});

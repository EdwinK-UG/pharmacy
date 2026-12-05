import { removeDevice } from './activation.js';
import { DEFAULT_FEATURES } from './issue.js';
import { keyIdOf, publicKeyFromSecret, sha256Hex } from './keys.js';
import {
  LICENCE_FORMAT_VERSION,
  signLicence,
  type Licence,
  type LicenceBody,
  type LicenceDevice,
} from './licence.js';
import {
  DEMO_STAMP,
  TEST_LICENCE_FEATURE,
  TEST_LICENCE_ID,
  TEST_PHARMACY,
  TEST_PUBLIC_KEY_HEX,
} from './test-markers.js';

/**
 * The TEST licence issuer (ADR-016). Imported ONLY by code that runs when the build flag
 * `__DAWA_TEST_MODE__` is true, behind a dynamic `import()` that the production bundle drops.
 * `scripts/check-dist-no-external-urls.mjs` (every run, and `--deploy --expect production`) fails the build if the seed phrase below
 * ever appears in a production `dist`.
 *
 * THE TEST PRIVATE KEY IS NOT SECRET. It is derived from the public phrase below, and anyone who
 * reads this repository can sign a test licence. That is safe only because every production
 * build REJECTS the test key and every test-marked licence (`verifyLicence` without
 * `allowTestLicence`), and no real licence is ever signed with it. Never reuse this phrase, or a
 * key derived from it, for anything real.
 */
export const TEST_SIGNING_SEED_PHRASE =
  'DawaTill TEST BUILD signing key v1. This phrase is public. A key derived from it is worthless outside test builds.';

/** The test secret key (hex). Public by construction: it is the SHA-256 of the phrase above. */
export function testSecretKeyHex(): string {
  return sha256Hex(TEST_SIGNING_SEED_PHRASE);
}

/** Cheap self-check used by tests and by the app before it trusts what it just derived. */
export function testKeyMatchesPinnedPublicKey(): boolean {
  return publicKeyFromSecret(testSecretKeyHex()) === TEST_PUBLIC_KEY_HEX;
}

/**
 * The pharmacy the public DEMO build's built-in licence names (S2). Same test key, same test
 * markers (so production still rejects it); only the name on screens and documents differs.
 */
export const DEMO_PHARMACY = {
  legalName: 'Demo Pharmacy, Kampala',
  tradingName: 'Demo Pharmacy, Kampala',
  premisesLicenceNo: DEMO_STAMP,
  address: 'Demo build, Kampala, Uganda',
  tin: null,
} as const;

/** Test builds: a licence for a handful of devices, so several browsers can try the same data. */
export const TEST_LICENCE_SEATS = 20;

/**
 * Issues (or re-issues) the built-in test licence with `device` listed, so a test build can sell
 * at once with no activation step. `previous` is the test licence already installed, if any: the
 * revision then grows and its other devices stay listed (the oldest drops out when seats run out).
 */
export function issueTestLicenceForDevice(
  device: { deviceId: string; pubKey: string; fingerprintHash: string },
  nowMs: number,
  previous: Licence | null = null,
  tenant: typeof TEST_PHARMACY | typeof DEMO_PHARMACY = TEST_PHARMACY,
): Licence {
  const secret = testSecretKeyHex();
  const others = (previous?.devices ?? []).filter((d) => d.deviceId !== device.deviceId);
  const listed: LicenceDevice = {
    deviceId: device.deviceId,
    pubKey: device.pubKey,
    fingerprintHash: device.fingerprintHash,
    activatedAt: new Date(nowMs).toISOString(),
  };
  const devices = [...others, listed].slice(-TEST_LICENCE_SEATS);
  const body: LicenceBody = {
    v: LICENCE_FORMAT_VERSION,
    licenceId: TEST_LICENCE_ID,
    type: 'perpetual',
    tenant: { ...tenant },
    licenceProfile: 'wholesale_and_retail',
    branches: 1,
    seats: TEST_LICENCE_SEATS,
    features: [...DEFAULT_FEATURES, TEST_LICENCE_FEATURE],
    maintenanceUntil: null,
    validUntil: null,
    brandPackHash: null,
    showAttribution: true,
    devices,
    // Removal bounds stay (ADR-026), except a bound on the key added again here.
    ...(previous?.removed
      ? {
          removed: previous.removed.filter(
            (r) => !(r.deviceId === device.deviceId && r.pubKey === device.pubKey),
          ),
        }
      : {}),
    issuedAt: new Date(nowMs).toISOString(),
    revision: (previous?.revision ?? 0) + 1,
    kid: keyIdOf(publicKeyFromSecret(secret)),
  };
  return signLicence(body, secret);
}

/**
 * The test licence without `deviceId`, with its removal bound (ADR-026): what the PC signs on a
 * TEST build after the owner removed a device in the app, in place of the vendor.
 */
export function issueTestLicenceWithoutDevice(
  previous: Licence,
  deviceId: string,
  bound: { lastSeq: number; lastHash: string },
  nowMs: number,
): Licence {
  return removeDevice(previous, deviceId, testSecretKeyHex(), nowMs, bound);
}

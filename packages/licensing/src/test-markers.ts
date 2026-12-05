/**
 * TEST BUILD MARKERS (ADR-016). Everything here is PUBLIC on purpose and safe to ship in every
 * build, production included: it is what lets a production build RECOGNISE and REFUSE the test
 * licence. The test signing key itself (which is not a secret either) lives in
 * `test-issuer.ts`, a separate module that no production bundle imports.
 *
 * The rule: a build trusts the test key only when it was built with the test-mode flag
 * (`verifyLicence(..., { allowTestLicence: true })`, set from the `DAWA_ENV` build variable).
 * Every other build rejects the test key and any licence that carries a test marker.
 */

/** What every document, export and screen of a test build says. */
export const TEST_STAMP = 'TEST — NOT FOR SALE';

/** What every document, export and screen of the public DEMO build says (S2). */
export const DEMO_STAMP = 'DEMO, NOT A REAL RECEIPT';

/** The one licence id a test licence ever carries. */
export const TEST_LICENCE_ID = 'lic_TESTBUILD0001';

/** A feature flag that marks a licence as a test licence (a second marker besides id and key). */
export const TEST_LICENCE_FEATURE = 'test-build';

/** The pharmacy the built-in test licence belongs to. */
export const TEST_PHARMACY = {
  legalName: 'DawaTill Test Pharmacy',
  tradingName: 'DawaTill Test Pharmacy',
  premisesLicenceNo: TEST_STAMP,
  address: 'Test build, Kampala, Uganda',
  tin: null,
} as const;

/**
 * Ed25519 public key of the test signing key. The key is derived from a public phrase in
 * `test-issuer.ts` (no secret sits in the repository); a unit test checks the two agree.
 */
export const TEST_PUBLIC_KEY_HEX =
  '9a0b6abf5f427687c60dff8357e776e02387ec3b716f689a7754998bc6647271';

/** `keyIdOf(TEST_PUBLIC_KEY_HEX)`, the `kid` of every test licence. */
export const TEST_KEY_ID = '9991b0c8';

export function isTestPublicKey(publicKeyHex: string): boolean {
  return publicKeyHex.toLowerCase() === TEST_PUBLIC_KEY_HEX;
}

/**
 * Does this (unverified) licence body CLAIM to be a test licence? Any one marker is enough. A real
 * licence that happens to carry a marker is harmless: outside a test build a claim is refused
 * outright, and a test build trusts only the test key, so such a licence could neither verify nor
 * be re-signed there.
 */
export function claimsTestLicence(l: {
  licenceId: string;
  kid: string;
  features: readonly string[];
}): boolean {
  return (
    l.kid === TEST_KEY_ID ||
    l.licenceId === TEST_LICENCE_ID ||
    l.features.includes(TEST_LICENCE_FEATURE)
  );
}

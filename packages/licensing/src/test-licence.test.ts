import { describe, expect, it } from 'vitest';
import { activateDevice } from './activation.js';
import { generateKeyPair, keyIdOf, publicKeyFromSecret } from './keys.js';
import { LICENCE_FORMAT_VERSION, signLicence, verifyLicence } from './licence.js';
import { evaluateLicence } from './status.js';
import { ephemeralIssuer } from './testing.js';
import {
  claimsTestLicence,
  DEMO_STAMP,
  isTestPublicKey,
  TEST_KEY_ID,
  TEST_LICENCE_FEATURE,
  TEST_LICENCE_ID,
  TEST_PHARMACY,
  TEST_PUBLIC_KEY_HEX,
} from './test-markers.js';
import {
  DEMO_PHARMACY,
  issueTestLicenceForDevice,
  TEST_LICENCE_SEATS,
  testKeyMatchesPinnedPublicKey,
  testSecretKeyHex,
} from './test-issuer.js';

const DEVICE = {
  deviceId: 'dev-test-1',
  pubKey: 'a'.repeat(64),
  fingerprintHash: 'b'.repeat(64),
};
const NOW = Date.UTC(2026, 11, 1, 9, 0, 0);

describe('the built-in test licence (ADR-016)', () => {
  it('pins the public key and id that the derived test key really has', () => {
    expect(testKeyMatchesPinnedPublicKey()).toBe(true);
    expect(keyIdOf(TEST_PUBLIC_KEY_HEX)).toBe(TEST_KEY_ID);
    expect(publicKeyFromSecret(testSecretKeyHex())).toBe(TEST_PUBLIC_KEY_HEX);
  });

  it('is accepted by a test build and lets this device sell at once, as the test pharmacy', () => {
    const lic = issueTestLicenceForDevice(DEVICE, NOW);
    const v = verifyLicence(lic, [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true });
    expect(v.ok).toBe(true);
    const status = evaluateLicence({
      verification: v,
      nowMs: NOW,
      deviceId: DEVICE.deviceId,
      devicePublicKey: DEVICE.pubKey,
    });
    expect(status.state).toBe('active');
    expect(status.canSell).toBe(true);
    expect(status.identity?.legalName).toBe('DawaTill Test Pharmacy');
    expect(status.identity?.premisesLicenceNo).toBe(TEST_PHARMACY.premisesLicenceNo);
    expect(lic.licenceId).toBe(TEST_LICENCE_ID);
    expect(lic.features).toContain(TEST_LICENCE_FEATURE);
  });

  it('is REJECTED by a production build: the default, with the test key trusted', () => {
    const lic = issueTestLicenceForDevice(DEVICE, NOW);
    for (const opts of [undefined, {}, { allowTestLicence: false }]) {
      const v = verifyLicence(lic, [TEST_PUBLIC_KEY_HEX], opts);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reason).toBe('test_licence_not_allowed');
    }
    const status = evaluateLicence({
      verification: verifyLicence(lic, [TEST_PUBLIC_KEY_HEX]),
      nowMs: NOW,
      deviceId: DEVICE.deviceId,
    });
    expect(status.canSell).toBe(false);
    expect(status.state).toBe('invalid');
  });

  it('is REJECTED by a production build that trusts only the real key', () => {
    const real = generateKeyPair();
    const v = verifyLicence(issueTestLicenceForDevice(DEVICE, NOW), [real.publicKeyHex]);
    expect(v.ok).toBe(false);
  });

  it('cannot be passed off as real: a test-key signature never verifies against a real kid', () => {
    const real = ephemeralIssuer();
    const test = issueTestLicenceForDevice(DEVICE, NOW);
    // Re-label the test licence as a real one (real key id, no test markers): the test-key
    // signature does not match the real key.
    const { sig, ...body } = test;
    const forged = {
      ...body,
      licenceId: 'lic_FORGED000001',
      features: body.features.filter((f) => f !== TEST_LICENCE_FEATURE),
      kid: keyIdOf(real.publicKeyHex),
      sig,
    };
    for (const allowTestLicence of [false, true]) {
      const v = verifyLicence(forged, [real.publicKeyHex], { allowTestLicence });
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.reason).toBe('bad_signature');
    }
    // With the markers left on, a production build refuses it even earlier.
    const marked = verifyLicence({ ...forged, licenceId: TEST_LICENCE_ID }, [real.publicKeyHex]);
    expect(marked.ok).toBe(false);
  });

  it('a test marker alone is refused in production, whoever signed it', () => {
    const real = ephemeralIssuer();
    const marked = real.issue('perpetual');
    const { sig: _sig, ...body } = marked;
    void _sig;
    const withFeature = signLicence(
      { ...body, features: [...body.features, TEST_LICENCE_FEATURE] },
      real.secretKeyHex,
    );
    const v = verifyLicence(withFeature, [real.publicKeyHex]);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.reason).toBe('test_licence_not_allowed');
    const withId = signLicence({ ...body, licenceId: TEST_LICENCE_ID }, real.secretKeyHex);
    expect(verifyLicence(withId, [real.publicKeyHex]).ok).toBe(false);
  });

  it('never trusts the test key in production even if it is added to the key list', () => {
    const real = ephemeralIssuer();
    // A real licence still verifies when the (wrongly added) test key sits beside the real one.
    expect(
      verifyLicence(real.issue('perpetual'), [TEST_PUBLIC_KEY_HEX, real.publicKeyHex]).ok,
    ).toBe(true);
    expect(isTestPublicKey(TEST_PUBLIC_KEY_HEX)).toBe(true);
    expect(isTestPublicKey(real.publicKeyHex)).toBe(false);
  });

  it('does not change how real licences verify in either mode', () => {
    const real = ephemeralIssuer();
    const lic = real.issue('subscription', { validUntil: '2027-01-01' });
    expect(verifyLicence(lic, [real.publicKeyHex]).ok).toBe(true);
    expect(verifyLicence(lic, [real.publicKeyHex], { allowTestLicence: true }).ok).toBe(true);
    expect(claimsTestLicence(lic)).toBe(false);
  });

  it('re-issues with the next revision, keeps the other devices, and caps the seats', () => {
    const first = issueTestLicenceForDevice(DEVICE, NOW);
    const second = issueTestLicenceForDevice({ ...DEVICE, deviceId: 'dev-test-2' }, NOW + 1, first);
    expect(second.revision).toBe(first.revision + 1);
    expect(second.devices.map((d) => d.deviceId)).toEqual(['dev-test-1', 'dev-test-2']);
    expect(verifyLicence(second, [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true }).ok).toBe(true);
    let lic = second;
    for (let i = 0; i < TEST_LICENCE_SEATS + 3; i++) {
      lic = issueTestLicenceForDevice({ ...DEVICE, deviceId: `dev-extra-${String(i)}` }, NOW, lic);
    }
    expect(lic.devices).toHaveLength(TEST_LICENCE_SEATS);
    expect(verifyLicence(lic, [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true }).ok).toBe(true);
  });

  it('the vendor activation flow refuses to extend a test licence', () => {
    const test = issueTestLicenceForDevice(DEVICE, NOW);
    expect(() =>
      activateDevice(
        test,
        {
          v: 1,
          deviceId: 'dev-x',
          pubKey: 'c'.repeat(64),
          fingerprintHash: 'd'.repeat(64),
          licenceId: null,
          requestedAt: new Date(NOW).toISOString(),
          nonce: 'abcd',
        } as never,
        testSecretKeyHex(),
        { nowMs: NOW, signerPublicKeyHex: TEST_PUBLIC_KEY_HEX },
      ),
    ).toThrow();
  });

  it('a hand-built licence body matches the format the verifier expects', () => {
    expect(LICENCE_FORMAT_VERSION).toBe(1);
    expect(issueTestLicenceForDevice(DEVICE, NOW).tenant.legalName).toBe('DawaTill Test Pharmacy');
  });
});

describe('demo licence identity (S2)', () => {
  it('names "Demo Pharmacy, Kampala", still carries every test marker, and is still refused by production', () => {
    const l = issueTestLicenceForDevice(
      { deviceId: 'd1', pubKey: 'ab'.repeat(32), fingerprintHash: 'cd'.repeat(32) },
      Date.UTC(2026, 11, 2),
      null,
      DEMO_PHARMACY,
    );
    expect(l.tenant.legalName).toBe('Demo Pharmacy, Kampala');
    expect(l.tenant.premisesLicenceNo).toBe(DEMO_STAMP);
    expect(claimsTestLicence(l)).toBe(true);
    // Accepted only by a build that allows the test licence; a production build refuses it.
    expect(verifyLicence(l, [TEST_PUBLIC_KEY_HEX], { allowTestLicence: true }).ok).toBe(true);
    expect(verifyLicence(l, [TEST_PUBLIC_KEY_HEX]).ok).toBe(false);
  });
});

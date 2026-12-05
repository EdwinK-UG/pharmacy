/**
 * TEST BUILDS ONLY (ADR-016, staging): the built-in test licence is signed with a public key, so the
 * PC that showed the pairing code re-signs it with the device that claimed the code, in place of the
 * vendor. The joining device then fetches it like a real one ("Get my licence"). Imported only
 * behind `__DAWA_TEST_MODE__`.
 */
import type { Licence } from '@dawa/licensing';

/** Placeholder fingerprint for a device added this way (the app does not check fingerprints). */
const JOINED_FINGERPRINT = '0'.repeat(64);

/**
 * The test licence with `device` (the claimant of the PC's code) listed, or null when it already
 * is, or when `current` is not the test licence (a real licence is never touched).
 */
export async function testLicenceWithJoinedDevice(
  current: Licence,
  device: { deviceId: string; pubKey: string },
  nowMs: number,
): Promise<Licence | null> {
  const { claimsTestLicence } = await import('@dawa/licensing');
  if (!claimsTestLicence(current)) return null;
  if (current.devices.some((d) => d.deviceId === device.deviceId && d.pubKey === device.pubKey)) {
    return null;
  }
  const { issueTestLicenceForDevice } = await import('@dawa/licensing/test-issuer');
  return issueTestLicenceForDevice(
    { ...device, fingerprintHash: JOINED_FINGERPRINT },
    nowMs,
    current,
  );
}

/**
 * What the PC does once a device claimed its code, on a TEST build: re-sign the test licence with
 * it (if not listed yet), install that here, and hand the licence that lists it to the relay. The
 * hand-over is repeated whenever this runs, even when the licence here already lists the device:
 * an install that succeeded with a hand-over that failed (offline, a 5xx) must still reach the
 * relay on the next try, or the device would wait for a licence that never comes. Handing the same
 * licence over again is a no-op at the relay.
 */
export async function joinTestDevice(input: {
  current: Licence;
  device: { deviceId: string; pubKey: string };
  nowMs: number;
  install: (licenceJson: string) => Promise<void>;
  post: (licenceJson: string) => Promise<void>;
}): Promise<'added' | 'posted-again' | 'not-test'> {
  const { claimsTestLicence } = await import('@dawa/licensing');
  if (!claimsTestLicence(input.current)) return 'not-test';
  const next = await testLicenceWithJoinedDevice(input.current, input.device, input.nowMs);
  if (next) {
    const json = JSON.stringify(next);
    await input.install(json);
    await input.post(json);
    return 'added';
  }
  await input.post(JSON.stringify(input.current));
  return 'posted-again';
}

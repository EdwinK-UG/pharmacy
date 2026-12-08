import { describe, expect, it } from 'vitest';
import { generateDeviceKeyPair } from './activation.js';
import { REMOVAL_NOTICE_SKEW_MS } from './removal-notice.js';
import { signPharmacyHistoryReset, verifiedHistoryReset } from './pharmacy-reset.js';

const now = Date.UTC(2026, 11, 7, 9);
const old = generateDeviceKeyPair();
const newer = generateDeviceKeyPair();
const licence = {
  licenceId: 'lic-fixture',
  devices: [
    {
      deviceId: 'till-first',
      pubKey: old.publicKeyHex,
      fingerprintHash: '1'.repeat(64),
      activatedAt: new Date(now - 120_000).toISOString(),
    },
    {
      deviceId: 'till-later',
      pubKey: newer.publicKeyHex,
      fingerprintHash: '2'.repeat(64),
      activatedAt: new Date(now - 60_000).toISOString(),
    },
  ],
};
const kid = '1'.repeat(16);
const body = { id: crypto.randomUUID(), licenceId: licence.licenceId, oldKid: '2'.repeat(16) };

describe('signed pharmacy history reset', () => {
  it('accepts a signer that can remove the other devices and refuses a later-added signer', () => {
    const at = new Date(now).toISOString();
    const valid = signPharmacyHistoryReset({ ...body, by: 'till-first', at }, old.secretKeyHex);
    expect(verifiedHistoryReset(valid, licence, kid, now)).toEqual(valid);
    const refused = signPharmacyHistoryReset({ ...body, by: 'till-later', at }, newer.secretKeyHex);
    expect(verifiedHistoryReset(refused, licence, kid, now)).toBeNull();
  });

  it('allows a small clock lead but refuses a reset further in the future', () => {
    const signed = (ahead: number) =>
      signPharmacyHistoryReset(
        {
          ...body,
          by: 'till-first',
          at: new Date(now + ahead).toISOString(),
        },
        old.secretKeyHex,
      );
    expect(verifiedHistoryReset(signed(REMOVAL_NOTICE_SKEW_MS), licence, kid, now)).not.toBeNull();
    expect(verifiedHistoryReset(signed(REMOVAL_NOTICE_SKEW_MS + 1), licence, kid, now)).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { createDeviceProof, verifyDeviceProof } from './device-proof.js';
import { generateDeviceKeyPair } from './activation.js';

const NOW = Date.UTC(2026, 11, 4, 9);
const dev = generateDeviceKeyPair();
const licence = {
  licenceId: 'lic_ABCDEF123456',
  devices: [
    {
      deviceId: 'dev-1',
      pubKey: dev.publicKeyHex,
      fingerprintHash: 'f'.repeat(64),
      activatedAt: '2026-12-01T00:00:00Z',
    },
  ],
};
const make = (over: Partial<Parameters<typeof createDeviceProof>[0]> = {}) =>
  createDeviceProof({
    deviceId: 'dev-1',
    secretKeyHex: dev.secretKeyHex,
    licenceId: licence.licenceId,
    purpose: 'cloud-read',
    nowMs: NOW,
    ...over,
  });

describe('device proof (ADR-022)', () => {
  it('accepts a proof from a listed device', () => {
    expect(verifyDeviceProof(make(), licence, 'cloud-read', NOW + 1000)).toEqual({
      ok: true,
      deviceId: 'dev-1',
    });
  });
  it('rejects another purpose, a stale time, an unlisted device and a wrong key', () => {
    expect(verifyDeviceProof(make(), licence, 'other', NOW)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifyDeviceProof(make(), licence, 'cloud-read', NOW + 11 * 60_000)).toMatchObject({
      ok: false,
      reason: 'stale',
    });
    expect(
      verifyDeviceProof(make({ deviceId: 'dev-2' }), licence, 'cloud-read', NOW),
    ).toMatchObject({ ok: false, reason: 'unknown_device' });
    const other = generateDeviceKeyPair();
    expect(
      verifyDeviceProof(make({ secretKeyHex: other.secretKeyHex }), licence, 'cloud-read', NOW),
    ).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(verifyDeviceProof('garbage', licence, 'cloud-read', NOW)).toMatchObject({
      ok: false,
      reason: 'malformed',
    });
  });
  it('is bound to the licence id', () => {
    expect(
      verifyDeviceProof(make(), { ...licence, licenceId: 'lic_OTHEROTHER12' }, 'cloud-read', NOW),
    ).toMatchObject({ ok: false });
  });
});

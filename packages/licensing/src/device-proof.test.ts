import { describe, expect, it } from 'vitest';
import { generateDeviceKeyPair } from './activation.js';
import { createDeviceProof, verifyDeviceProof } from './device-proof.js';

const NOW = Date.UTC(2026, 11, 4, 9);
const BIND = 'a'.repeat(64);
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
    bind: BIND,
    ...over,
  });

describe('device proof (ADR-022)', () => {
  it('accepts a proof from a listed device and returns its nonce', () => {
    const r = verifyDeviceProof(make(), licence, 'cloud-read', NOW + 1000, BIND);
    expect(r).toMatchObject({ ok: true, deviceId: 'dev-1' });
    expect(r.ok && r.nonce).toMatch(/^[0-9a-f]{24}$/);
  });
  it('every proof has its own nonce', () => {
    const a = verifyDeviceProof(make(), licence, 'cloud-read', NOW, BIND);
    const b = verifyDeviceProof(make(), licence, 'cloud-read', NOW, BIND);
    expect(a.ok && b.ok && a.nonce !== b.nonce).toBe(true);
  });
  it('is bound to the payload: other photos are refused', () => {
    expect(verifyDeviceProof(make(), licence, 'cloud-read', NOW, 'b'.repeat(64))).toMatchObject({
      ok: false,
      reason: 'payload_mismatch',
    });
  });
  it('rejects another purpose, a stale time, an unlisted device and a wrong key', () => {
    expect(verifyDeviceProof(make(), licence, 'other', NOW, BIND)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifyDeviceProof(make(), licence, 'cloud-read', NOW + 3 * 60_000, BIND)).toMatchObject({
      ok: false,
      reason: 'stale',
    });
    expect(
      verifyDeviceProof(make({ deviceId: 'dev-2' }), licence, 'cloud-read', NOW, BIND),
    ).toMatchObject({ ok: false, reason: 'unknown_device' });
    const other = generateDeviceKeyPair();
    expect(
      verifyDeviceProof(
        make({ secretKeyHex: other.secretKeyHex }),
        licence,
        'cloud-read',
        NOW,
        BIND,
      ),
    ).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(verifyDeviceProof('garbage', licence, 'cloud-read', NOW, BIND)).toMatchObject({
      ok: false,
      reason: 'malformed',
    });
  });
  it('is bound to the licence id', () => {
    expect(
      verifyDeviceProof(
        make(),
        { ...licence, licenceId: 'lic_OTHEROTHER12' },
        'cloud-read',
        NOW,
        BIND,
      ),
    ).toMatchObject({ ok: false });
  });
});

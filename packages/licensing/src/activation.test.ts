import { describe, expect, it } from 'vitest';
import {
  activateDevice,
  ActivationError,
  computeFingerprintHash,
  createActivationRequestCode,
  decodeLicenceInput,
  encodeLicenceCode,
  evaluateLicence,
  generateDeviceKeyPair,
  parseActivationRequestCode,
  publicKeyFromSecret,
  removeDevice,
  reissue,
  verifyLicence,
} from './index.js';
import { ephemeralIssuer } from './testing.js';

const NOW = Date.UTC(2026, 1, 1, 9);
const issuer = ephemeralIssuer();

function makeDevice(deviceId: string) {
  const key = generateDeviceKeyPair();
  return {
    deviceId,
    secretKeyHex: key.secretKeyHex,
    fingerprintHash: computeFingerprintHash(['win10', deviceId, '4 cores']),
  };
}

function requestFor(d: ReturnType<typeof makeDevice>, licenceId: string | null = null) {
  return parseActivationRequestCode(
    createActivationRequestCode(d, { licenceId, nowMs: NOW, nonceHex: '0123456789abcdef' }),
  );
}

describe('offline device activation', () => {
  it('round-trips: request code -> signed licence -> device is activated', () => {
    const licence = issuer.issue('perpetual', { seats: 2 });
    const dev = makeDevice('dev-a');
    const code = createActivationRequestCode(dev, {
      licenceId: licence.licenceId,
      nowMs: NOW,
      nonceHex: 'aaaaaaaaaaaaaaaa',
    });
    expect(code.startsWith('DAWA-REQ-')).toBe(true);
    const req = parseActivationRequestCode(code);
    expect(req.pubKey).toBe(publicKeyFromSecret(dev.secretKeyHex));

    const next = activateDevice(licence, req, issuer.secretKeyHex, {
      nowMs: NOW,
      signerPublicKeyHex: issuer.publicKeyHex,
    });
    expect(next.revision).toBe(licence.revision + 1);
    expect(next.devices).toHaveLength(1);

    // The pharmacy installs the code the vendor sends back.
    const v = verifyLicence(decodeLicenceInput(encodeLicenceCode(next)), [issuer.publicKeyHex]);
    expect(v.ok).toBe(true);
    const status = evaluateLicence({
      verification: v,
      nowMs: NOW,
      deviceId: 'dev-a',
      devicePublicKey: req.pubKey,
    });
    expect(status).toMatchObject({ state: 'active', canSell: true });
  });

  it('a listed device id with a different key is NOT activated (cloned install)', () => {
    const licence = issuer.issue('perpetual');
    const dev = makeDevice('dev-a');
    const next = activateDevice(licence, requestFor(dev), issuer.secretKeyHex, {
      nowMs: NOW,
      signerPublicKeyHex: issuer.publicKeyHex,
    });
    const other = generateDeviceKeyPair();
    const status = evaluateLicence({
      verification: verifyLicence(next, [issuer.publicKeyHex]),
      nowMs: NOW,
      deviceId: 'dev-a',
      devicePublicKey: publicKeyFromSecret(other.secretKeyHex),
    });
    expect(status.state).toBe('unactivated');
  });

  it('enforces the seat limit and frees a seat when a device is removed', () => {
    let licence = issuer.issue('perpetual', { seats: 2 });
    const opts = { nowMs: NOW, signerPublicKeyHex: issuer.publicKeyHex };
    licence = activateDevice(licence, requestFor(makeDevice('d1')), issuer.secretKeyHex, opts);
    licence = activateDevice(licence, requestFor(makeDevice('d2')), issuer.secretKeyHex, opts);
    expect(() =>
      activateDevice(licence, requestFor(makeDevice('d3')), issuer.secretKeyHex, opts),
    ).toThrowError(expect.objectContaining({ code: 'seat_limit' }));

    licence = removeDevice(licence, 'd1', issuer.secretKeyHex, NOW);
    licence = activateDevice(licence, requestFor(makeDevice('d3')), issuer.secretKeyHex, opts);
    expect(licence.devices.map((d) => d.deviceId).sort()).toEqual(['d2', 'd3']);
  });

  it('a removal bound is recorded with the key, and dropped when that same key is added back', () => {
    let licence = issuer.issue('perpetual', { seats: 3 });
    const opts = { nowMs: NOW, signerPublicKeyHex: issuer.publicKeyHex };
    const d1 = makeDevice('d1');
    licence = activateDevice(licence, requestFor(d1), issuer.secretKeyHex, opts);
    licence = activateDevice(licence, requestFor(makeDevice('d2')), issuer.secretKeyHex, opts);
    const key1 = publicKeyFromSecret(d1.secretKeyHex);
    licence = removeDevice(licence, 'd1', issuer.secretKeyHex, NOW, {
      lastSeq: 3,
      lastHash: 'ab'.repeat(32),
    });
    expect(licence.removed).toMatchObject([{ deviceId: 'd1', pubKey: key1, lastSeq: 3 }]);
    expect(verifyLicence(licence, [issuer.publicKeyHex]).ok).toBe(true);
    // Added back with the same key: its old bound no longer applies.
    licence = activateDevice(licence, requestFor(d1), issuer.secretKeyHex, opts);
    expect(licence.removed).toEqual([]);
    // Removed again later: a new bound, from the relay's head then.
    licence = removeDevice(licence, 'd1', issuer.secretKeyHex, NOW, {
      lastSeq: 5,
      lastHash: 'cd'.repeat(32),
    });
    expect(licence.removed).toMatchObject([{ deviceId: 'd1', lastSeq: 5 }]);
    // Re-activated with ANOTHER key: the old key keeps its bound.
    licence = activateDevice(licence, requestFor(makeDevice('d1')), issuer.secretKeyHex, opts);
    expect(licence.removed).toMatchObject([{ deviceId: 'd1', pubKey: key1, lastSeq: 5 }]);
  });

  it('re-activating the same device id replaces its key without using another seat', () => {
    let licence = issuer.issue('perpetual', { seats: 1 });
    const opts = { nowMs: NOW, signerPublicKeyHex: issuer.publicKeyHex };
    licence = activateDevice(licence, requestFor(makeDevice('d1')), issuer.secretKeyHex, opts);
    const first = licence.devices[0] as (typeof licence.devices)[number];
    const fresh = makeDevice('d1');
    licence = activateDevice(licence, requestFor(fresh), issuer.secretKeyHex, {
      ...opts,
      nowMs: NOW + 1000,
    });
    expect(licence.devices).toHaveLength(1);
    expect(licence.devices[0]?.pubKey).toBe(publicKeyFromSecret(fresh.secretKeyHex));
    expect(licence.devices[0]?.activatedAt).toBe(first.activatedAt);
  });

  it('refuses a tampered request code (the device signature is checked)', () => {
    const code = createActivationRequestCode(makeDevice('d1'), {
      nowMs: NOW,
      nonceHex: '0123456789abcdef',
    });
    const body = code.slice('DAWA-REQ-'.length);
    const json = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
      r: Record<string, unknown>;
    };
    json.r.deviceId = 'dev-other';
    const forged = `DAWA-REQ-${Buffer.from(JSON.stringify(json)).toString('base64url')}`;
    expect(() => parseActivationRequestCode(forged)).toThrow(ActivationError);
    expect(() => parseActivationRequestCode('DAWA-REQ-garbage!!')).toThrow(ActivationError);
    expect(() => parseActivationRequestCode('hello')).toThrow(ActivationError);
  });

  it('refuses a request meant for a different licence, and a tampered base licence', () => {
    const licence = issuer.issue('perpetual');
    const opts = { nowMs: NOW, signerPublicKeyHex: issuer.publicKeyHex };
    expect(() =>
      activateDevice(
        licence,
        requestFor(makeDevice('d1'), 'lic_aaaaaaaaaaaaaaaa'),
        issuer.secretKeyHex,
        opts,
      ),
    ).toThrowError(expect.objectContaining({ code: 'licence_mismatch' }));
    const edited = { ...licence, seats: 99 };
    expect(() =>
      activateDevice(edited, requestFor(makeDevice('d1')), issuer.secretKeyHex, opts),
    ).toThrowError(expect.objectContaining({ code: 'bad_licence' }));
  });

  it('tolerates whitespace and line breaks when a code is pasted', () => {
    const licence = issuer.issue('perpetual');
    const code = encodeLicenceCode(licence);
    const wrapped = code.replace(/(.{40})/g, '$1\n  ');
    expect(JSON.parse(decodeLicenceInput(wrapped))).toEqual(licence);
    expect(() => decodeLicenceInput('nonsense')).toThrow(ActivationError);
  });

  it('renewal bumps the revision and keeps the identity and devices', () => {
    const licence = issuer.issue('subscription', { validUntil: '2026-06-30' });
    const next = reissue(licence, { validUntil: '2027-06-30' }, issuer.secretKeyHex, NOW);
    expect(next.revision).toBe(2);
    expect(next.validUntil).toBe('2027-06-30');
    expect(next.tenant).toEqual(licence.tenant);
    expect(verifyLicence(next, [issuer.publicKeyHex]).ok).toBe(true);
  });

  it('fingerprint hash is stable and case/space-insensitive', () => {
    expect(computeFingerprintHash(['A ', 'b'])).toBe(computeFingerprintHash(['a', 'B']));
    expect(computeFingerprintHash(['a'])).not.toBe(computeFingerprintHash(['b']));
  });
});

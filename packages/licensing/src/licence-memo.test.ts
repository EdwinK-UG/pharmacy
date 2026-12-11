import { describe, expect, it } from 'vitest';
import { generateKeyPair, memoizeVerifyLicence, verifyLicence } from './index.js';
import { ephemeralIssuer } from './testing.js';

describe('memoizeVerifyLicence (R2-S4)', () => {
  const issuer = ephemeralIssuer();
  const good = JSON.stringify(issuer.issue('perpetual', { maintenanceUntil: '2027-12-01' }));
  const other = generateKeyPair().publicKeyHex;
  const counted = () => {
    const calls: string[] = [];
    const verify = memoizeVerifyLicence(2, (raw, keys, options) => {
      calls.push(String(raw));
      return verifyLicence(raw, keys, options);
    });
    return { calls, verify };
  };

  it('answers exactly as verifyLicence does, good or bad', () => {
    const { verify } = counted();
    const tampered = good.replace('"seats":', '"seats":9');
    for (const [raw, keys] of [
      [good, [issuer.publicKeyHex]],
      [good, [other]],
      [tampered, [issuer.publicKeyHex]],
      ['not json', [issuer.publicKeyHex]],
    ] as const) {
      expect(verify(raw, keys)).toEqual(verifyLicence(raw, keys));
      expect(verify(raw, keys)).toEqual(verifyLicence(raw, keys));
    }
  });

  it('checks a licence once per keys and test setting', () => {
    const { calls, verify } = counted();
    expect(verify(good, [issuer.publicKeyHex]).ok).toBe(true);
    expect(verify(good, [issuer.publicKeyHex]).ok).toBe(true);
    expect(calls).toHaveLength(1);
    // Other trusted keys, or the test setting, are another question.
    expect(verify(good, [other]).ok).toBe(false);
    expect(verify(good, [issuer.publicKeyHex], { allowTestLicence: true }).ok).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it('keys on the list of trusted keys, not on their text joined (review #159)', () => {
    const { calls, verify } = counted();
    verify(good, ['a,b']);
    verify(good, ['a', 'b']);
    expect(calls).toHaveLength(2);
  });

  it('keeps at most `max` answers, dropping the least recently used', () => {
    const { calls, verify } = counted();
    const a = good;
    const b = `${good} `;
    const c = ` ${good}`;
    verify(a, [issuer.publicKeyHex]);
    verify(b, [issuer.publicKeyHex]);
    verify(a, [issuer.publicKeyHex]); // a is now the most recent
    verify(c, [issuer.publicKeyHex]); // drops b
    expect(calls).toEqual([a, b, c]);
    verify(a, [issuer.publicKeyHex]);
    verify(b, [issuer.publicKeyHex]);
    expect(calls).toEqual([a, b, c, b]);
  });

  it('hands each caller its own copy', () => {
    const { verify } = counted();
    const first = verify(good, [issuer.publicKeyHex]);
    if (!first.ok) throw new Error('expected ok');
    first.licence.devices.push({
      deviceId: 'dev-x',
      pubKey: '00'.repeat(32),
      fingerprintHash: '0'.repeat(64),
      activatedAt: '2026-01-01T00:00:00.000Z',
    });
    const second = verify(good, [issuer.publicKeyHex]);
    if (!second.ok) throw new Error('expected ok');
    expect(second.licence.devices.some((d) => d.deviceId === 'dev-x')).toBe(false);
  });
});

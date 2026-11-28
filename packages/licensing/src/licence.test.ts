import { describe, expect, it } from 'vitest';
import { generateKeyPair, hasRetailPos, hasWholesaleDesk, verifyLicence } from './index.js';
import { ephemeralIssuer } from './testing.js';

describe('profile helpers', () => {
  it('maps licence profiles to enabled counters', () => {
    expect(hasRetailPos('retail_pharmacy')).toBe(true);
    expect(hasWholesaleDesk('retail_pharmacy')).toBe(false);
    expect(hasRetailPos('drug_shop')).toBe(true);
    expect(hasWholesaleDesk('drug_shop')).toBe(false);
    expect(hasRetailPos('wholesale_pharmacy')).toBe(false);
    expect(hasWholesaleDesk('wholesale_pharmacy')).toBe(true);
    expect(hasRetailPos('wholesale_and_retail')).toBe(true);
    expect(hasWholesaleDesk('wholesale_and_retail')).toBe(true);
  });
});

type Mut = { tenant: Record<string, unknown>; features: string[] } & Record<string, unknown>;

describe('licence signing and verification (Ed25519)', () => {
  const issuer = ephemeralIssuer();
  const licence = issuer.issue('perpetual', { maintenanceUntil: '2027-12-01' });

  it('accepts an untouched licence, and allows a null TIN', () => {
    const v = verifyLicence(JSON.stringify(licence), [issuer.publicKeyHex]);
    expect(v.ok).toBe(true);
    expect(licence.tenant.tin).toBeNull();
  });

  it('accepts the licence when several keys are trusted (key rotation)', () => {
    const other = generateKeyPair();
    expect(verifyLicence(licence, [other.publicKeyHex, issuer.publicKeyHex]).ok).toBe(true);
  });

  it.each([
    ['legal name', (l: Mut) => (l.tenant.legalName = 'SOMEONE ELSE LIMITED')],
    ['premises licence number', (l: Mut) => (l.tenant.premisesLicenceNo = 'NDA/PRE/FAKE/9')],
    ['address', (l: Mut) => (l.tenant.address = 'Elsewhere')],
    ['TIN added', (l: Mut) => (l.tenant.tin = '1000000000')],
    ['seats', (l: Mut) => (l.seats = 50)],
    ['maintenance date', (l: Mut) => (l.maintenanceUntil = '2099-01-01')],
    ['type', (l: Mut) => (l.type = 'subscription')],
    ['profile', (l: Mut) => (l.licenceProfile = 'drug_shop')],
    ['features', (l: Mut) => l.features.push('cloud_sync')],
    ['attribution flag', (l: Mut) => (l.showAttribution = false)],
    ['revision', (l: Mut) => (l.revision = 99)],
    ['licence id', (l: Mut) => (l.licenceId = 'lic_ffffffffffffffff')],
  ])('detects an edited %s', (_name, edit) => {
    const copy = JSON.parse(JSON.stringify(licence));
    edit(copy);
    const v = verifyLicence(JSON.stringify(copy), [issuer.publicKeyHex]);
    expect(v.ok).toBe(false);
    if (!v.ok) expect(['bad_signature', 'malformed']).toContain(v.reason);
  });

  it('detects a device smuggled into the list', () => {
    const copy = JSON.parse(JSON.stringify(licence));
    copy.devices.push({
      deviceId: 'dev-evil',
      pubKey: 'a'.repeat(64),
      fingerprintHash: 'b'.repeat(64),
      activatedAt: '2026-01-01T00:00:00Z',
    });
    const v = verifyLicence(copy, [issuer.publicKeyHex]);
    expect(v).toMatchObject({ ok: false, reason: 'bad_signature' });
  });

  it('rejects a licence signed by a key the app does not trust', () => {
    const stranger = ephemeralIssuer().issue('perpetual');
    expect(verifyLicence(stranger, [issuer.publicKeyHex])).toMatchObject({
      ok: false,
      reason: 'unknown_key',
    });
    expect(verifyLicence(stranger, [])).toMatchObject({ ok: false, reason: 'unknown_key' });
  });

  it('rejects a swapped signature, truncated JSON, extra fields and wrong shapes', () => {
    const other = issuer.issue('perpetual');
    expect(verifyLicence({ ...licence, sig: other.sig }, [issuer.publicKeyHex])).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
    expect(verifyLicence('{"licenceId":', [issuer.publicKeyHex])).toMatchObject({
      reason: 'malformed',
    });
    expect(verifyLicence('[]', [issuer.publicKeyHex])).toMatchObject({ reason: 'malformed' });
    expect(verifyLicence({ ...licence, extra: 1 }, [issuer.publicKeyHex])).toMatchObject({
      reason: 'malformed',
    });
    expect(
      verifyLicence({ ...licence, sig: 'ed25519:short' }, [issuer.publicKeyHex]),
    ).toMatchObject({
      reason: 'malformed',
    });
    const noSig: Record<string, unknown> = { ...licence };
    delete noSig.sig;
    expect(verifyLicence(noSig, [issuer.publicKeyHex])).toMatchObject({ reason: 'malformed' });
  });

  it('refuses a perpetual licence that carries a subscription date', () => {
    const copy = JSON.parse(JSON.stringify(licence));
    copy.validUntil = '2030-01-01';
    expect(verifyLicence(copy, [issuer.publicKeyHex])).toMatchObject({ reason: 'malformed' });
  });
});

/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import { createDeviceProof, generateDeviceKeyPair, type LicenceDevice } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import {
  SyncCryptoError,
  deriveSyncKeys,
  deviceKeysFrom,
  newSyncKey,
  openBatch,
  openBlob,
  sealBatch,
  sealBlob,
  sealSegment,
  type DeviceProofSigner,
} from './crypto.js';
import {
  SYNC_LIMITS,
  encodeEnvelope,
  parseEnvelope,
  scrubbedOffsetsOf,
  validateHeader,
  type BatchHeader,
} from './protocol.js';
import { TEST_TENANT as TENANT, chain } from './testkit.js';

const NOW = Date.UTC(2026, 11, 4, 9, 0, 0);
const devA = generateDeviceKeyPair();
const devB = generateDeviceKeyPair();
const listed = (deviceId: string, pubKey: string): LicenceDevice => ({
  deviceId,
  pubKey,
  fingerprintHash: 'a'.repeat(64),
  activatedAt: '2026-12-01T08:00:00Z',
});
const DEVICES = [listed('till-A', devA.publicKeyHex), listed('till-B', devB.publicKeyHex)];

const signerFor =
  (deviceId: string, secretKeyHex: string, tenant = TENANT): DeviceProofSigner =>
  (purpose, bind) =>
    Promise.resolve(
      createDeviceProof({ deviceId, secretKeyHex, licenceId: tenant, purpose, nowMs: NOW, bind }),
    );

describe('sync key derivation', () => {
  it('is per tenant and gives a stable key id', async () => {
    const key = newSyncKey();
    const a1 = await deriveSyncKeys(key, TENANT);
    const a2 = await deriveSyncKeys(key, TENANT);
    const other = await deriveSyncKeys(key, 'lic_OTHERONE001');
    expect(a1.kid).toMatch(/^[0-9a-f]{16}$/);
    expect(a1.kid).toBe(a2.kid);
    expect(other.kid).not.toBe(a1.kid);
    expect((await deriveSyncKeys(newSyncKey(), TENANT)).kid).not.toBe(a1.kid);
    await expect(deriveSyncKeys(new Uint8Array(16), TENANT)).rejects.toThrow('32 bytes');
  });
});

describe('op batches', () => {
  it('round-trips, with a fresh nonce every time', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await chain('till-A', 1, 3);
    const s1 = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devA.secretKeyHex));
    const s2 = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devA.secretKeyHex));
    expect(parseEnvelope(s1)?.header.iv).not.toBe(parseEnvelope(s2)?.header.iv);
    const opened = await openBatch(keys, s1, deviceKeysFrom(DEVICES));
    expect(opened.ops).toEqual(ops);
    expect(opened.header).toMatchObject({ kind: 'ops', t: TENANT, d: 'till-A', f: 1, to: 3, n: 3 });
    // Nothing of the content is visible in the sealed bytes.
    expect(new TextDecoder().decode(s1)).not.toContain('Paracetamol');
  });

  it('refuses a header the server edited (the header is the additional data)', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await chain('till-A', 1, 2);
    const sealed = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devA.secretKeyHex));
    const env = parseEnvelope(sealed);
    if (!env) throw new Error('no envelope');
    for (const change of [{ d: 'till-B' }, { f: 2, to: 3, n: 2 }]) {
      const edited = new TextEncoder().encode(JSON.stringify({ ...env.header, ...change }));
      await expect(
        openBatch(keys, encodeEnvelope(edited, env.ciphertext), deviceKeysFrom(DEVICES)),
      ).rejects.toMatchObject({ code: 'corrupt' });
    }
  });

  it('reports a garbled ciphertext, a wrong key and a wrong tenant distinctly', async () => {
    const key = newSyncKey();
    const keys = await deriveSyncKeys(key, TENANT);
    const sealed = await sealBatch(
      keys,
      'till-A',
      await chain('till-A', 1, 1),
      signerFor('till-A', devA.secretKeyHex),
    );
    const garbled = sealed.slice();
    garbled[garbled.length - 5] = (garbled[garbled.length - 5] ?? 0) ^ 0x40;
    await expect(openBatch(keys, garbled, deviceKeysFrom(DEVICES))).rejects.toMatchObject({
      code: 'corrupt',
    });
    await expect(
      openBatch(await deriveSyncKeys(newSyncKey(), TENANT), sealed, deviceKeysFrom(DEVICES)),
    ).rejects.toMatchObject({ code: 'wrong_key' });
    await expect(
      openBatch(await deriveSyncKeys(key, 'lic_OTHERONE001'), sealed, deviceKeysFrom(DEVICES)),
    ).rejects.toMatchObject({ code: 'wrong_tenant' });
    await expect(
      openBatch(keys, new Uint8Array([1, 2, 3]), deviceKeysFrom(DEVICES)),
    ).rejects.toMatchObject({ code: 'malformed' });
  });

  it('needs the producing device signature: another till cannot pose as it', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await chain('till-A', 1, 2);
    // Till B holds the sync key too, but signs with its own device key.
    const forged = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devB.secretKeyHex));
    await expect(openBatch(keys, forged, deviceKeysFrom(DEVICES))).rejects.toMatchObject({
      code: 'bad_signature',
    });
    // A device the licence no longer lists, unless the app kept its key from an older revision.
    const good = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devA.secretKeyHex));
    const current = [listed('till-B', devB.publicKeyHex)];
    await expect(openBatch(keys, good, deviceKeysFrom(current))).rejects.toMatchObject({
      code: 'unknown_device',
    });
    const former = [listed('till-A', devA.publicKeyHex)];
    await expect(openBatch(keys, good, deviceKeysFrom(former, current))).resolves.toBeTruthy();
  });

  it('refuses batches that are not one device, contiguous and hash-linked', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const sign = signerFor('till-A', devA.secretKeyHex);
    const ops = await chain('till-A', 1, 3);
    await expect(sealBatch(keys, 'till-A', [ops[0]!, ops[2]!], sign)).rejects.toBeInstanceOf(
      SyncCryptoError,
    );
    await expect(
      sealBatch(keys, 'till-A', [ops[0]!, { ...ops[1]!, prevHash: 'f'.repeat(64) }], sign),
    ).rejects.toMatchObject({ code: 'bad_batch' });
    await expect(
      sealBatch(keys, 'till-A', [...ops, ...(await chain('till-B', 4, 1, ops[2]!.hash))], sign),
    ).rejects.toMatchObject({ code: 'bad_batch' });
    const mixed = await chain('till-A', 1, 2);
    await expect(
      sealBatch(keys, 'till-A', [mixed[0]!, { ...mixed[1]!, tenantId: 'ten-other' }], sign),
    ).rejects.toMatchObject({ code: 'bad_batch' });
  });

  it("carries the app's ledger tenant id ('ten-local'), which is not the licence id", async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await chain('till-A', 1, 3, undefined, 'ten-local');
    const sealed = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devA.secretKeyHex));
    expect(parseEnvelope(sealed)?.header.t).toBe(TENANT);
    const opened = await openBatch(keys, sealed, deviceKeysFrom(DEVICES));
    expect(opened.ops.every((o) => o.tenantId === 'ten-local')).toBe(true);
  });
});

describe('base segments (compaction)', () => {
  it('carry the original batch signatures; a scrubbed payload still verifies', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const sign = signerFor('till-A', devA.secretKeyHex);
    const ops = await chain('till-A', 1, 5);
    // Two original batches, 1-2 and 3-5, each signed by till A.
    const b1 = await openBatch(
      keys,
      await sealBatch(keys, 'till-A', ops.slice(0, 2), sign),
      deviceKeysFrom(DEVICES),
    );
    const b2 = await openBatch(
      keys,
      await sealBatch(keys, 'till-A', ops.slice(2), sign),
      deviceKeysFrom(DEVICES),
    );
    const scrubbed = ops.map((o) => (o.seq === 2 ? { ...o, payload: { erased: true } } : o));
    const seg = await sealSegment(keys, 'till-A', scrubbed, [...b1.atts, ...b2.atts]);
    const opened = await openBatch(keys, seg, deviceKeysFrom(DEVICES));
    expect(opened.ops).toEqual(scrubbed);
    expect(opened.atts).toHaveLength(2);
    // Its size without the attestations bounds its ops' JSON, and leaves the attestations out,
    // so a compaction that carries them on counts them once (review #159).
    const opsJson = JSON.stringify(scrubbed).length;
    const attsJson = JSON.stringify(opened.atts).length;
    expect(opened.opsBytes).toBeGreaterThanOrEqual(opsJson);
    expect(opened.opsBytes).toBeLessThan(opsJson + 64);
    expect(opened.opsBytes + attsJson).toBeLessThan(opsJson + attsJson + 64);
    // A batch: the same without its signature.
    expect(b1.opsBytes).toBeGreaterThanOrEqual(JSON.stringify(b1.ops).length);
    expect(b1.opsBytes).toBeLessThan(JSON.stringify(b1.ops).length + 64);
    // Attestations that leave a hole, or one made by another till, are refused.
    await expect(
      openBatch(
        keys,
        await sealSegment(keys, 'till-A', scrubbed, [...b2.atts]),
        deviceKeysFrom(DEVICES),
      ),
    ).rejects.toMatchObject({ code: 'bad_batch' });
    const byB = await openBatch(
      keys,
      await sealBatch(keys, 'till-A', ops.slice(0, 2), signerFor('till-A', devB.secretKeyHex)),
      deviceKeysFrom(DEVICES),
    ).catch((e: unknown) => e);
    expect(byB).toMatchObject({ code: 'bad_signature' });
    const forgedAtt = { ...b1.atts[0]!, sig: b2.atts[0]!.sig };
    await expect(
      openBatch(
        keys,
        await sealSegment(keys, 'till-A', scrubbed, [forgedAtt, ...b2.atts]),
        deviceKeysFrom(DEVICES),
      ),
    ).rejects.toMatchObject({ code: 'bad_signature' });
  });
});

describe('scrubbed ops in the header (sc)', () => {
  it('marks the scrubbed ops in a bitmap, and a validator refuses a malformed one', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await chain('till-A', 5, 4);
    const sealed = await sealBatch(
      keys,
      'till-A',
      ops,
      signerFor('till-A', devA.secretKeyHex),
      (op) => op.seq === 6 || op.seq === 8,
    );
    const header = parseEnvelope(sealed)!.header;
    expect(header).toMatchObject({ f: 5 });
    expect(scrubbedOffsetsOf(header as BatchHeader)).toEqual([1, 3]);
    // None scrubbed: no field at all (the header is as before).
    const plain = await sealBatch(keys, 'till-A', ops, signerFor('till-A', devA.secretKeyHex));
    expect('sc' in parseEnvelope(plain)!.header).toBe(false);
    // Malformed: wrong length, no bit set, a bit past the last op, bad lists.
    // ('AR' decodes to the same byte as 'AQ' but sets stray padding bits: not canonical.)
    expect(validateHeader({ ...header, sc: 'AQ' })).not.toBeNull();
    for (const sc of ['', 'AA', 'AAA', 'EA', 'Eg', 'AR', [], [4], [2, 1], [1, 1], [-1], ['1'], 3]) {
      expect(validateHeader({ ...header, sc })).toBeNull();
    }
    // The first form (a list of offsets) is still read.
    expect(scrubbedOffsetsOf(validateHeader({ ...header, sc: [0, 2] }) as BatchHeader)).toEqual([
      0, 2,
    ]);
    // A full batch with every op scrubbed fits the header (a bitmap: 63 bytes for 500 ops).
    const many = await chain('till-A', 1, SYNC_LIMITS.maxOpsPerBatch);
    const all = await sealBatch(
      keys,
      'till-A',
      many,
      signerFor('till-A', devA.secretKeyHex),
      () => true,
    );
    expect(scrubbedOffsetsOf(parseEnvelope(all)!.header as BatchHeader)).toHaveLength(
      SYNC_LIMITS.maxOpsPerBatch,
    );
  });

  it('a null attestation is a bad batch, not a crash', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await chain('till-A', 1, 2);
    const sealed = await sealSegment(keys, 'till-A', ops, [null as never]);
    await expect(openBatch(keys, sealed, deviceKeysFrom(DEVICES))).rejects.toMatchObject({
      code: 'bad_batch',
    });
  });
});

describe('blobs', () => {
  it('round-trip, signed by their writer, bound to their name and version', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const data = new TextEncoder().encode('made-up snapshot bytes');
    const sign = signerFor('till-A', devA.secretKeyHex);
    const sealed = await sealBlob(keys, 'till-A', 'snapshot/till-A', data, 7, sign);
    expect(await openBlob(keys, 'snapshot/till-A', sealed, deviceKeysFrom(DEVICES))).toEqual({
      data,
      deviceId: 'till-A',
      version: 7,
    });
    await expect(
      openBlob(keys, 'snapshot/till-B', sealed, deviceKeysFrom(DEVICES)),
    ).rejects.toMatchObject({ code: 'bad_batch' });
    // Till B holds the sync key but cannot write a blob as till A.
    const forged = await sealBlob(
      keys,
      'till-A',
      'snapshot/till-A',
      data,
      8,
      signerFor('till-A', devB.secretKeyHex),
    );
    await expect(
      openBlob(keys, 'snapshot/till-A', forged, deviceKeysFrom(DEVICES)),
    ).rejects.toMatchObject({ code: 'bad_signature' });
    // An unlisted writer.
    await expect(
      openBlob(
        keys,
        'snapshot/till-A',
        sealed,
        deviceKeysFrom([listed('till-B', devB.publicKeyHex)]),
      ),
    ).rejects.toMatchObject({ code: 'unknown_device' });
  });
});

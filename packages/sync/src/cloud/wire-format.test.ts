/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
/**
 * R2-P2 and R2-P4: compressed (version 2) op batches and the binary pull page. Made-up ops only.
 */
import { createDeviceProof, generateDeviceKeyPair, type LicenceDevice } from '@dawa/licensing';
import { describe, expect, it } from 'vitest';
import {
  deflateRaw,
  deriveSyncKeys,
  deviceKeysFrom,
  newSyncKey,
  openBatch,
  seal,
  sealBatch,
  sealSegment,
  type DeviceProofSigner,
} from './crypto.js';
import {
  SYNC_LIMITS,
  decodePullBody,
  encodeEnvelope,
  encodePullBody,
  parseEnvelope,
  validateHeader,
} from './protocol.js';
import { TEST_TENANT as TENANT, chain } from './testkit.js';

const NOW = Date.UTC(2026, 11, 4, 9, 0, 0);
const devA = generateDeviceKeyPair();
const listed = (deviceId: string, pubKey: string): LicenceDevice => ({
  deviceId,
  pubKey,
  fingerprintHash: 'a'.repeat(64),
  activatedAt: '2026-12-01T08:00:00Z',
});
const DEVICES = [listed('till-A', devA.publicKeyHex)];
const signer: DeviceProofSigner = (purpose, bind) =>
  Promise.resolve(
    createDeviceProof({
      deviceId: 'till-A',
      secretKeyHex: devA.secretKeyHex,
      licenceId: TENANT,
      purpose,
      nowMs: NOW,
      bind,
    }),
  );

/** Ops with a realistic, repetitive payload (what sales look like). */
async function salesOps(n: number) {
  const ops = await chain('till-A', 1, n);
  return ops.map((op, i) => ({
    ...op,
    type: 'sale.completed',
    payload: {
      saleId: `sale-${String(i)}`,
      lines: [{ productId: 'prd-0001', batchId: 'bat-0001', qty: 2, unitPriceUgx: 1500 }],
      payments: [{ method: 'cash', amountUgx: 3000 }],
    },
  }));
}

describe('compressed op batches (R2-P2)', () => {
  it('a version-2 batch says how it is compressed, is much smaller and opens to the same ops', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await salesOps(500);
    const plain = await sealBatch(keys, 'till-A', ops, signer);
    const packed = await sealBatch(keys, 'till-A', ops, signer, undefined, { compress: true });
    expect(parseEnvelope(plain)!.header).toMatchObject({ v: 1 });
    expect(parseEnvelope(plain)!.header).not.toHaveProperty('z');
    expect(parseEnvelope(packed)!.header).toMatchObject({ v: 2, z: 1 });
    expect(packed.length).toBeLessThan(plain.length / 4);
    const a = await openBatch(keys, plain, deviceKeysFrom(DEVICES));
    const b = await openBatch(keys, packed, deviceKeysFrom(DEVICES));
    expect(b.ops).toEqual(a.ops);
    // Each sealing signs afresh: the same range and chain ends, another signature.
    const ends = (x: typeof a.atts) => x.map(({ sig: _sig, ...range }) => range);
    expect(ends(b.atts)).toEqual(ends(a.atts));
    // The size a compaction plans with is the plaintext's, not the compressed size.
    expect(b.plainBytes).toBe(a.plainBytes);
  });

  it('a segment is compressed the same way', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const ops = await salesOps(20);
    const batch = await openBatch(
      keys,
      await sealBatch(keys, 'till-A', ops, signer),
      deviceKeysFrom(DEVICES),
    );
    const seg = await sealSegment(keys, 'till-A', ops, batch.atts, undefined, { compress: true });
    expect(parseEnvelope(seg)!.header).toMatchObject({ v: 2, z: 1 });
    expect((await openBatch(keys, seg, deviceKeysFrom(DEVICES))).ops).toEqual(ops);
  });

  it('the header is the additional data: dropping or changing the compression fails to open', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const packed = await sealBatch(keys, 'till-A', await salesOps(3), signer, undefined, {
      compress: true,
    });
    const env = parseEnvelope(packed)!;
    const { z: _z, ...noZ } = env.header as unknown as Record<string, unknown>;
    // Claiming version 1 (no compression) for the same ciphertext.
    const asPlain = encodeEnvelope(
      new TextEncoder().encode(JSON.stringify({ ...noZ, v: 1 })),
      env.ciphertext,
    );
    await expect(openBatch(keys, asPlain, deviceKeysFrom(DEVICES))).rejects.toMatchObject({
      code: 'corrupt',
    });
  });

  it('refuses to inflate a batch past the cap (it never grows that far)', async () => {
    const keys = await deriveSyncKeys(newSyncKey(), TENANT);
    const huge = new Uint8Array(SYNC_LIMITS.maxBatchPlainBytes + 1024);
    const ops = await chain('till-A', 1, 1);
    const header = {
      kind: 'ops' as const,
      d: 'till-A',
      f: 1,
      to: 1,
      n: 1,
      p: ops[0]!.prevHash,
      h: ops[0]!.hash,
    };
    // Sealed by hand: a version-2 envelope whose content inflates to more than the cap.
    const sealed = await seal(keys, header, huge, { compress: true });
    expect((await deflateRaw(huge)).length).toBeLessThan(10_000);
    await expect(openBatch(keys, sealed, deviceKeysFrom(DEVICES))).rejects.toMatchObject({
      code: 'bad_batch',
    });
  });

  it('header rules: version 2 is for op batches and always says how; version 1 never does', () => {
    const base = {
      kind: 'ops',
      t: TENANT,
      d: 'till-A',
      f: 1,
      to: 1,
      n: 1,
      p: '0'.repeat(64),
      h: '1'.repeat(64),
      dir: 'up',
      kid: '0123456789abcdef',
      iv: 'A'.repeat(16),
    };
    expect(validateHeader({ ...base, v: 1 })).not.toBeNull();
    expect(validateHeader({ ...base, v: 2, z: 1 })).not.toBeNull();
    expect(validateHeader({ ...base, v: 2 })).toBeNull();
    expect(validateHeader({ ...base, v: 2, z: 2 })).toBeNull();
    expect(validateHeader({ ...base, v: 1, z: 1 })).toBeNull();
    expect(validateHeader({ ...base, v: 3, z: 1 })).toBeNull();
    const blob = {
      kind: 'blob',
      t: TENANT,
      d: 'till-A',
      key: 'snapshot/till-A',
      ver: 1,
      dir: 'up',
      kid: '0123456789abcdef',
      iv: 'A'.repeat(16),
    };
    expect(validateHeader({ ...blob, v: 1 })).not.toBeNull();
    expect(validateHeader({ ...blob, v: 2, z: 1 })).toBeNull();
  });
});

describe('the binary pull page (R2-P4)', () => {
  const page = {
    next: 'abcdef0123456789:7',
    more: true,
    head: 'abcdef0123456789:9',
    removals: [{ any: 'notice' }],
  };
  const batches = [
    { cursor: 'abcdef0123456789:3', device: 'till-A', bytes: new Uint8Array([1, 2, 3]) },
    { cursor: 'abcdef0123456789:7', device: 'till-é', bytes: new Uint8Array(70_000).fill(9) },
  ];

  it('round-trips the page and its batches', () => {
    const body = encodePullBody(page, batches);
    const back = decodePullBody(body)!;
    expect(back.page).toEqual(page);
    expect(back.batches.map((b) => [b.cursor, b.device, b.bytes.length])).toEqual(
      batches.map((b) => [b.cursor, b.device, b.bytes.length]),
    );
    expect(Buffer.compare(back.batches[1]!.bytes, batches[1]!.bytes)).toBe(0);
    expect(decodePullBody(encodePullBody({ next: '0', more: false, head: '0' }, []))).toEqual({
      page: { next: '0', more: false, head: '0' },
      batches: [],
    });
  });

  it('refuses anything cut short, padded or not a page', () => {
    const body = encodePullBody(page, batches);
    for (const cut of [0, 4, 7, 20, body.length - 1, body.length - 70_000]) {
      expect(decodePullBody(body.subarray(0, cut)), String(cut)).toBeNull();
    }
    expect(decodePullBody(new Uint8Array([...body, 0]))).toBeNull();
    const wrong = body.slice();
    wrong[0] = 0x58;
    expect(decodePullBody(wrong)).toBeNull();
    expect(decodePullBody(new TextEncoder().encode('{"batches":[]}'))).toBeNull();
  });
});

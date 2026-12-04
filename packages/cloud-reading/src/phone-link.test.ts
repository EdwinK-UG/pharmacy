/* eslint-disable @typescript-eslint/no-non-null-assertion -- test fixtures index arrays they just filled */
import { describe, expect, it } from 'vitest';
import {
  deriveJoinSecret,
  fromB64u,
  joinHashFor,
  linkAddress,
  linkCreateBinding,
  looksLikeEnvelope,
  newItemId,
  newLinkKey,
  newSessionId,
  openEnvelope,
  openHello,
  openItem,
  parseLinkAddress,
  sealEnvelope,
  sealHello,
  sealItem,
  toB64u,
  unpackItem,
  packItem,
} from './phone-link.js';

const SID = newSessionId();

describe('base64url', () => {
  it('round-trips every byte value and rejects other characters', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(fromB64u(toB64u(all))).toEqual(all);
    expect(() => fromB64u('ab+/')).toThrow();
    expect(() => fromB64u('a b')).toThrow();
  });
});

describe('the address on the QR code', () => {
  it('keeps the key in the fragment and reads it back', () => {
    const key = newLinkKey();
    const url = new URL(linkAddress('https://app.example/', SID, key));
    expect(url.searchParams.get('link')).toBe(SID);
    expect(url.search).not.toContain(toB64u(key));
    expect(parseLinkAddress(url.search, url.hash)).toEqual({ sessionId: SID, key });
  });
  it('refuses a missing, short or odd link', () => {
    const key = toB64u(newLinkKey());
    expect(parseLinkAddress('', '')).toBeNull();
    expect(parseLinkAddress(`?link=${SID}`, '')).toBeNull();
    expect(parseLinkAddress(`?link=short`, `#${key}`)).toBeNull();
    expect(parseLinkAddress(`?link=${SID}`, `#${key.slice(1)}`)).toBeNull();
    expect(parseLinkAddress(`?link=${SID}`, `#${'!'.repeat(43)}`)).toBeNull();
  });
});

describe('the encrypted envelope', () => {
  it('round-trips and never shows the plaintext', async () => {
    const key = newLinkKey();
    const plain = new TextEncoder().encode('Batch No. SECRET-123');
    const env = await sealEnvelope(key, plain, SID, 'p');
    expect(looksLikeEnvelope(env)).toBe(true);
    expect(new TextDecoder().decode(env)).not.toContain('SECRET');
    expect(await openEnvelope(key, env, SID, 'p')).toEqual(plain);
  });
  it('uses a new nonce every time', async () => {
    const key = newLinkKey();
    const a = await sealEnvelope(key, new Uint8Array([1]), SID, 'p');
    const b = await sealEnvelope(key, new Uint8Array([1]), SID, 'p');
    expect(a).not.toEqual(b);
  });
  it('rejects a flipped bit, a wrong key, another session and the other direction', async () => {
    const key = newLinkKey();
    const env = await sealEnvelope(key, new Uint8Array([1, 2, 3]), SID, 'p');
    const flipped = env.slice();
    flipped[flipped.length - 1] = flipped[flipped.length - 1]! ^ 1;
    await expect(openEnvelope(key, flipped, SID, 'p')).rejects.toThrow();
    const nonce = env.slice();
    nonce[3] = nonce[3]! ^ 1;
    await expect(openEnvelope(key, nonce, SID, 'p')).rejects.toThrow();
    await expect(openEnvelope(newLinkKey(), env, SID, 'p')).rejects.toThrow();
    await expect(openEnvelope(key, env, newSessionId(), 'p')).rejects.toThrow();
    await expect(openEnvelope(key, env, SID, 'c')).rejects.toThrow();
    await expect(openEnvelope(key, env.slice(0, 20), SID, 'p')).rejects.toThrow();
    await expect(openEnvelope(key, new Uint8Array(0), SID, 'p')).rejects.toThrow();
  });
  it('the key must be 32 bytes', async () => {
    await expect(sealEnvelope(new Uint8Array(16), new Uint8Array(1), SID, 'p')).rejects.toThrow();
  });
});

describe('items', () => {
  it('a barcode and a photo round-trip', async () => {
    const key = newLinkKey();
    const code = await sealItem(key, SID, {
      id: newItemId(),
      kind: 'barcode',
      at: 5,
      text: '6001234567890',
    });
    expect((await openItem(key, SID, code)).header.text).toBe('6001234567890');
    const photo = new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]);
    const sealed = await sealItem(
      key,
      SID,
      { id: newItemId(), kind: 'invoice', at: 6, set: 's1', page: 2, mime: 'image/jpeg' },
      photo,
    );
    const opened = await openItem(key, SID, sealed);
    expect(opened.payload).toEqual(photo);
    expect(opened.header).toMatchObject({ kind: 'invoice', set: 's1', page: 2 });
  });
  it('refuses malformed items even when the encryption is fine', async () => {
    const id = newItemId();
    expect(() => unpackItem(new Uint8Array(2))).toThrow();
    expect(() => unpackItem(packItem({ id, kind: 'barcode', at: 1 }))).toThrow(/Barcode/);
    expect(() => unpackItem(packItem({ id, kind: 'pack', at: 1 }))).toThrow(/no photo/);
    expect(() =>
      unpackItem(packItem({ id: 'x', kind: 'pack', at: 1 }, new Uint8Array(1))),
    ).toThrow();
    const bad = packItem({ id, kind: 'pack', at: 1 }, new Uint8Array(1));
    new DataView(bad.buffer).setUint32(0, 99999);
    expect(() => unpackItem(bad)).toThrow();
  });
  it('the greeting only opens as a PC-to-phone message', async () => {
    const key = newLinkKey();
    const env = await sealHello(key, SID, { pharmacy: 'Pilot One' });
    expect(await openHello(key, SID, env)).toEqual({ pharmacy: 'Pilot One' });
    await expect(openItem(key, SID, env)).rejects.toThrow();
  });
});

describe('create binding', () => {
  it('differs for a different body', async () => {
    expect(await linkCreateBinding('a')).toMatch(/^[0-9a-f]{64}$/);
    expect(await linkCreateBinding('a')).not.toBe(await linkCreateBinding('b'));
  });
});

describe('the join secret', () => {
  it('is derived from the key and the session, and differs for any other key or session', async () => {
    const key = newLinkKey();
    const a = await deriveJoinSecret(key, SID);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await deriveJoinSecret(key, SID)).toBe(a);
    expect(await deriveJoinSecret(newLinkKey(), SID)).not.toBe(a);
    expect(await deriveJoinSecret(key, newSessionId())).not.toBe(a);
    expect(a).not.toContain(toB64u(key));
    expect(await joinHashFor(key, SID)).toMatch(/^[0-9a-f]{64}$/);
  });
});

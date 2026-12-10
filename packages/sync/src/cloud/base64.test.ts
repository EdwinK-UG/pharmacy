/**
 * R2-P1: the protocol's base64url (a copy of `@dawa/cloud-reading`'s, tested on all paths there)
 * gives exactly what the old code gave and refuses what it refused.
 */
import { describe, expect, it } from 'vitest';
import { fromB64u, toB64u } from './protocol.js';

function oldToB64u(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function random(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536));
  return out;
}

describe('protocol base64url (R2-P1)', () => {
  it('encodes as before, views included, and decodes back', () => {
    for (const n of [0, 1, 2, 3, 64, 65, 4097, 70_000, 4 * 1024 * 1024]) {
      const big = random(n + 9);
      const view = big.subarray(5, 5 + n);
      const text = toB64u(view);
      expect(text).toBe(oldToB64u(view));
      const back = fromB64u(text);
      expect(back.length).toBe(n);
      expect(Buffer.compare(back, view)).toBe(0);
    }
  });

  it('refuses padding, whitespace, the other alphabet and impossible lengths', () => {
    for (const bad of ['ab=', 'abc=', 'ab c', 'abcd\n', 'a+b/', 'a', 'abcde', 'é']) {
      expect(() => fromB64u(bad), bad).toThrow('Not base64url');
    }
  });
});

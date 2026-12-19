/**
 * R2-P1 (review #159): one test matrix for the fast base64, on every path a runtime may take:
 * native `toBase64`/`fromBase64` (browsers, the desktop webview), `Buffer` (Node, the Worker) and
 * `btoa`/`atob`. It runs against `@dawa/cloud-reading`'s base64 and against the copy in
 * `@dawa/sync`'s protocol. This file is copied byte for byte into both packages, and a test in
 * `@dawa/sync` checks the two copies are the same. Test code only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

export interface Base64Module {
  toB64u(bytes: Uint8Array): string;
  fromB64u(text: string): Uint8Array;
  toB64?(bytes: Uint8Array): string;
}

/** The old implementation: the reference. */
const old = {
  toB64u(bytes: Uint8Array): string {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  toB64(bytes: Uint8Array): string {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  },
  fromB64u(text: string): Uint8Array {
    if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error('not base64url');
    const padded =
      text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const bin = atob(padded);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  },
};

const NodeBuffer = Buffer;

/**
 * A stand-in for the native API (Node 22 has none), as lenient as the specification: skips ASCII
 * whitespace, takes `=` padding, refuses characters outside the alphabet.
 */
function installNativeStandIn(): void {
  Object.defineProperty(Uint8Array.prototype, 'toBase64', {
    configurable: true,
    value(this: Uint8Array, o?: { alphabet?: string; omitPadding?: boolean }) {
      const s = NodeBuffer.from(this.buffer, this.byteOffset, this.byteLength).toString(
        o?.alphabet === 'base64url' ? 'base64url' : 'base64',
      );
      return o?.alphabet === 'base64url' && !o.omitPadding
        ? s + '='.repeat((4 - (s.length % 4)) % 4)
        : s;
    },
  });
  Object.defineProperty(Uint8Array, 'fromBase64', {
    configurable: true,
    value(text: string, o?: { alphabet?: string }) {
      const t = text.replace(/[\t\n\f\r ]/g, '').replace(/=+$/, '');
      const re = o?.alphabet === 'base64url' ? /^[A-Za-z0-9_-]*$/ : /^[A-Za-z0-9+/]*$/;
      if (!re.test(t) || t.length % 4 === 1) throw new SyntaxError('bad base64');
      return new Uint8Array(
        NodeBuffer.from(t, o?.alphabet === 'base64url' ? 'base64url' : 'base64'),
      );
    },
  });
}

function removeNativeStandIn(): void {
  delete (Uint8Array.prototype as { toBase64?: unknown }).toBase64;
  delete (Uint8Array as { fromBase64?: unknown }).fromBase64;
}

function random(n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536));
  return out;
}

/** Everything the old code refused: padding, whitespace, the other alphabet, impossible lengths. */
export const REFUSED = [
  'ab=',
  'abc=',
  'AAAA====',
  'ab c',
  'abcd\n',
  ' abcd',
  'a+b/',
  'ab/c',
  'a',
  'abcde',
  'é',
  '====',
];

/**
 * The matrix. `importModule` must import the module under test afresh (a dynamic `import()`): the
 * module picks its path when it loads, so each path gets a fresh copy after `vi.resetModules()`.
 */
export function describeBase64Matrix(importModule: () => Promise<Base64Module>): void {
  async function load(path: 'native' | 'buffer' | 'btoa'): Promise<Base64Module> {
    vi.resetModules();
    if (path === 'native') installNativeStandIn();
    if (path === 'btoa') vi.stubGlobal('Buffer', undefined);
    return importModule();
  }

  afterEach(() => {
    removeNativeStandIn();
    vi.unstubAllGlobals();
  });

  describe.each(['native', 'buffer', 'btoa'] as const)('base64 via %s', (path) => {
    it('encodes as the old code did, views and all sizes', async () => {
      const m = await load(path);
      for (const n of [0, 1, 2, 3, 4, 5, 63, 64, 65, 255, 4096, 4097, 70_000]) {
        const b = random(n);
        expect(m.toB64u(b)).toBe(old.toB64u(b));
        if (m.toB64) expect(m.toB64(b)).toBe(old.toB64(b));
        // A view into a bigger buffer encodes only its own bytes.
        const big = random(n + 20);
        const view = big.subarray(7, 7 + n);
        expect(m.toB64u(view)).toBe(old.toB64u(view));
      }
      const four = random(4 * 1024 * 1024);
      expect(m.toB64u(four)).toBe(old.toB64u(four));
    });

    it('decodes what it encodes, to a fresh array', async () => {
      const m = await load(path);
      for (const n of [0, 1, 2, 3, 100, 4097]) {
        const b = random(n);
        const back = m.fromB64u(m.toB64u(b));
        expect(back).toEqual(b);
        expect(back.byteOffset).toBe(0);
        expect(back.buffer.byteLength).toBe(n);
      }
      // Leftover bits are ignored, as `atob` did.
      expect(m.fromB64u('AB')).toEqual(old.fromB64u('AB'));
    });

    it('refuses everything the old code refused', async () => {
      const m = await load(path);
      for (const bad of REFUSED) {
        expect(() => old.fromB64u(bad), bad).toThrow();
        expect(() => m.fromB64u(bad), bad).toThrow('Not base64url');
      }
    });
  });
}

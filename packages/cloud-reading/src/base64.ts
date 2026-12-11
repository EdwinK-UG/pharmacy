/**
 * Base64 for big byte arrays (R2-P1): pull pages, link items and invoice images run through these
 * on every relay request. `String.fromCharCode(...32k-element spread)` cost 155-263 ms of CPU per
 * 4 MB; these use what the runtime has, fastest first:
 *
 * 1. `Uint8Array.prototype.toBase64` / `Uint8Array.fromBase64` (current browsers, the desktop
 *    webview);
 * 2. `Buffer` (Node, and the Worker and Durable Object under `nodejs_compat`);
 * 3. `String.fromCharCode.apply` on 4 KiB chunks, joined once, and `btoa`/`atob`.
 *
 * Decoding is exactly as strict as before on every path: base64url only, no padding, no
 * whitespace, and a length that base64 can have; anything else throws "Not base64url".
 * (`@dawa/sync` carries the same code in its protocol: the two packages do not depend on each
 * other.)
 */

type Alphabet = 'base64' | 'base64url';

interface NativeEncode {
  toBase64?: (options?: { alphabet?: Alphabet; omitPadding?: boolean }) => string;
}
type NativeDecode = (
  text: string,
  options?: { alphabet?: Alphabet; lastChunkHandling?: 'loose' | 'strict' | 'stop-before-partial' },
) => Uint8Array;
interface BufferLike {
  from(
    data: ArrayBufferLike,
    byteOffset?: number,
    length?: number,
  ): { toString(enc: string): string };
  from(text: string, encoding: string): Uint8Array;
}

const nativeDecode = (Uint8Array as unknown as { fromBase64?: NativeDecode }).fromBase64;
const NodeBuffer = (globalThis as { Buffer?: BufferLike }).Buffer;

const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const CHUNK = 0x1000;

function viaBtoa(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(
      String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]),
    );
  }
  return btoa(parts.join(''));
}

/** Standard base64, with padding (what an image API takes). */
export function toB64(bytes: Uint8Array): string {
  const native = (bytes as NativeEncode).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  if (NodeBuffer) {
    return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  return viaBtoa(bytes);
}

/** Base64url without padding. */
export function toB64u(bytes: Uint8Array): string {
  const native = (bytes as NativeEncode).toBase64;
  if (typeof native === 'function') {
    return native.call(bytes, { alphabet: 'base64url', omitPadding: true });
  }
  if (NodeBuffer) {
    return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64url');
  }
  return viaBtoa(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function notB64u(): Error {
  return new Error('Not base64url');
}

/** Base64url without padding; throws "Not base64url" for anything else. */
export function fromB64u(text: string): Uint8Array {
  // A base64 text never leaves one character over (this is also what makes the length check
  // below exact).
  if (text.length % 4 === 1) throw notB64u();
  if (nativeDecode) {
    let out: Uint8Array;
    try {
      out = nativeDecode(text, { alphabet: 'base64url', lastChunkHandling: 'loose' });
    } catch {
      throw notB64u();
    }
    // The native decoder skips whitespace and takes `=` padding: either leaves fewer bytes than
    // the text's length gives, so this refuses both, as the other paths do.
    if (out.length !== Math.floor((text.length * 3) / 4)) throw notB64u();
    return out;
  }
  if (!B64URL_RE.test(text)) throw notB64u();
  if (NodeBuffer) return new Uint8Array(NodeBuffer.from(text, 'base64url'));
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  let bin: string;
  try {
    bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  } catch {
    throw notB64u();
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

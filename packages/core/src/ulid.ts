const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

let lastTime = -1;
const lastRandom = new Uint8Array(10); // 80 bits of randomness

function encodeTime(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 0xffffffffffff) {
    throw new RangeError(`Invalid ULID timestamp: ${String(ms)}`);
  }
  let v = ms;
  const chars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    chars[i] = CROCKFORD[v % 32] ?? '0';
    v = Math.floor(v / 32);
  }
  return chars.join('');
}

function encodeRandom80(bytes: Uint8Array): string {
  // Pack 10 bytes (80 bits) into 16 Crockford Base32 chars (5 bits each)
  let acc = 0;
  let bits = 0;
  let out = '';
  for (let i = 0; i < 10; i++) {
    acc = (acc << 8) | (bytes[i] ?? 0);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += CROCKFORD[(acc >>> bits) & 31] ?? '0';
    }
  }
  return out;
}

function incrementRandom80(bytes: Uint8Array): void {
  for (let i = 9; i >= 0; i--) {
    const next = (bytes[i] ?? 0) + 1;
    if (next <= 0xff) {
      bytes[i] = next;
      return;
    }
    bytes[i] = 0;
  }
  throw new Error('ULID 80-bit monotonic counter overflow within the same millisecond');
}

/**
 * Generates a monotonic, lexicographically sortable 26-character Crockford Base32 ULID.
 */
export function generateUlid(nowMs: number = Date.now()): string {
  if (nowMs === lastTime) {
    incrementRandom80(lastRandom);
  } else {
    lastTime = nowMs;
    globalThis.crypto.getRandomValues(lastRandom);
  }
  return encodeTime(nowMs) + encodeRandom80(lastRandom);
}

export function isValidUlid(value: string): boolean {
  return ULID_REGEX.test(value);
}

export function ulidTimestamp(ulid: string): number {
  if (!isValidUlid(ulid)) {
    throw new Error(`Invalid ULID: ${ulid}`);
  }
  let ms = 0;
  for (let i = 0; i < 10; i++) {
    const idx = CROCKFORD.indexOf(ulid[i] ?? '');
    ms = ms * 32 + idx;
  }
  return ms;
}

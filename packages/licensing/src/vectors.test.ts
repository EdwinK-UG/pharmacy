import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { canonicalJson, verifyLicence } from './index.js';

/**
 * `testdata/vectors.json` holds PUBLIC data only (a public key, a signed licence, an edited copy
 * and canonical-JSON cases); its signing key was thrown away when it was generated. The Rust
 * verifier (`apps/desktop/src-tauri/src/licence.rs`) runs the same file, so the two languages
 * cannot drift apart unnoticed.
 */
const vectors = JSON.parse(
  readFileSync(new URL('../testdata/vectors.json', import.meta.url), 'utf8'),
) as {
  publicKeyHex: string;
  valid: unknown;
  tampered: unknown;
  canonical: { value: unknown; expected: string }[];
};

describe('shared TypeScript / Rust test vectors', () => {
  it('canonical JSON matches the recorded output', () => {
    for (const c of vectors.canonical) expect(canonicalJson(c.value)).toBe(c.expected);
  });

  it('verifies the signed licence and rejects the edited copy', () => {
    expect(verifyLicence(vectors.valid, [vectors.publicKeyHex]).ok).toBe(true);
    expect(verifyLicence(vectors.tampered, [vectors.publicKeyHex])).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
  });
});

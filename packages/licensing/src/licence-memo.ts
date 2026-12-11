import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { verifyLicence, type LicenceVerification, type VerifyLicenceOptions } from './licence.js';

/**
 * `verifyLicence`, remembered (R2-S4). The answer depends only on the licence text, the trusted
 * keys and whether test licences are allowed (no clock), so a server process (a Worker isolate)
 * can check each licence once instead of on every request: about 1.6 ms of CPU each time warm,
 * 4 ms cold. Keyed by sha256 of the text, so a long licence is not kept twice. At most `max`
 * answers are kept (least recently used go first); each caller gets its own copy.
 * (`verify` is for tests.)
 */
export function memoizeVerifyLicence(
  max = 256,
  verify: typeof verifyLicence = verifyLicence,
): (
  raw: string,
  trustedPublicKeys: readonly string[],
  options?: VerifyLicenceOptions,
) => LicenceVerification {
  const seen = new Map<string, LicenceVerification>();
  const utf8 = new TextEncoder();
  return (raw, trustedPublicKeys, options = {}) => {
    const key = [
      options.allowTestLicence === true ? 'test' : 'prod',
      JSON.stringify(trustedPublicKeys),
      bytesToHex(sha256(utf8.encode(raw))),
    ].join('|');
    let answer = seen.get(key);
    if (answer) {
      seen.delete(key);
    } else {
      answer = verify(raw, trustedPublicKeys, options);
      if (seen.size >= max) {
        const oldest = seen.keys().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
    }
    seen.set(key, answer);
    return structuredClone(answer);
  };
}

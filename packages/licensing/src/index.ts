export * from './activation.js';
export * from './brand.js';
export * from './device-proof.js';
export { canonicalJson } from './canonical.js';
export * from './eula.js';
export * from './issue.js';
export {
  generateKeyPair,
  isHex32,
  keyIdOf,
  publicKeyFromSecret,
  sha256Hex,
  signBytes,
  verifyBytes,
  type KeyPair,
} from './keys.js';
export * from './licence.js';
export * from './licence-memo.js';
export * from './removal-notice.js';
export * from './pharmacy-reset.js';
export * from './status.js';
export * from './test-markers.js';
export * from './watermark.js';

import type { LicenceProfile } from './licence.js';

export function hasWholesaleDesk(profile: LicenceProfile): boolean {
  return profile === 'wholesale_pharmacy' || profile === 'wholesale_and_retail';
}

export function hasRetailPos(profile: LicenceProfile): boolean {
  return (
    profile === 'retail_pharmacy' || profile === 'drug_shop' || profile === 'wholesale_and_retail'
  );
}
export * from './windows-signing.js';
export * from './vendor-queue.js';
export * from './key-agreement.js';

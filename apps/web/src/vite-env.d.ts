import type { BrandPack } from '@dawa/licensing';

declare global {
  const __DAWA_BRAND__: BrandPack;
  /** sha256 of the pack's locked fields; compared with the licence's `brandPackHash` (info only). */
  const __DAWA_BRAND_HASH__: string;
  /** Licence public keys (hex) this build trusts. */
  const __DAWA_LICENCE_PUBKEYS__: readonly string[];
  /** The licence id a branded installer was built for, or null for a generic build. */
  const __DAWA_BUILD_LICENCE_ID__: string | null;
  const __DAWA_ENABLE_SPIKES__: boolean;
}

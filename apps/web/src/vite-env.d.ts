import type { BrandPack } from '@dawa/licensing';

declare global {
  const __WHISPER_RUNTIME__: string;
  const __DAWA_BRAND__: BrandPack;
  /** sha256 of the pack's locked fields; compared with the licence's `brandPackHash` (info only). */
  const __DAWA_BRAND_HASH__: string;
  /** Licence public keys (hex) this build trusts. */
  const __DAWA_LICENCE_PUBKEYS__: readonly string[];
  /** The licence id a branded installer was built for, or null for a generic build. */
  const __DAWA_BUILD_LICENCE_ID__: string | null;
  const __DAWA_ENABLE_SPIKES__: boolean;
  /** True only in staging and preview builds (the test licence and stamps, ADR-016). */
  const __DAWA_TEST_MODE__: boolean;
  /** True only in the public DEMO build (S2): a test-licence build marked DEMO, not TEST. */
  const __DAWA_DEMO__: boolean;
  const __DAWA_BUILD_ENV__: 'production' | 'staging' | 'preview' | 'demo';
  /** Test builds: "staging · dev/phase-1 · abc1234". Null in production. */
  const __DAWA_BUILD_LABEL__: string | null;
}
